// 聊天会话：发消息、调工具、压缩上下文、存本机。
import { create } from "zustand";
import { nanoid } from "nanoid";
import { api, ApiError, chatStream, type ChatMeta, type ToolCall } from "@/lib/api";
import { useStore } from "@/lib/store";
import { filesHint, listSkills, loadSkill } from "./skills";
import { pickModel, tokens, useModels } from "./models";
import { runTool, TOOL_NAME, TOOLS, type ToolOut } from "./tools";

export type Msg = {
  id: string; role: "user" | "assistant" | "tool"; content: string; at: number;
  think?: string; calls?: ToolCall[]; // 助手
  callId?: string; name?: string; brief?: string; node?: string; ok?: boolean; // 工具结果
  skills?: string[]; // 用户这条带的技能
  error?: string;
};
export type Session = { id: string; title: string; messages: Msg[]; summary?: string; cut?: number; skills: string[]; model?: string | null; updatedAt: number };
type Confirm = { title: string; items: string[]; yes: string; done: (ok: boolean) => void };
type Live = { text: string; think: string; tool: string | null };

type S = {
  list: ChatMeta[]; cur: Session | null; busy: boolean; live: Live | null; status: string | null; confirm: Confirm | null; noTools: boolean;
  loadList: () => Promise<void>;
  open: (id: string) => Promise<void>;
  fresh: () => void;
  remove: (id: string) => Promise<void>;
  rename: (title: string) => void;
  setModel: (id: string) => void;
  dropSkill: (name: string) => void;
  send: (text: string, skills: string[]) => Promise<void>;
  stop: () => void;
  compact: () => Promise<void>;
};

const SYSTEM = `你是「冲呀AI画布」里的 AI 助手，帮用户在画布上搭建和运行 AI 生成流程（图片、视频、配音），也能写文案、提示词、分镜。

画布上有三类节点：
- 工作流节点：运行实例上的 ComfyUI 工作流，产出图片、视频、音频或文字；有提示词、参数和输入口；
- 素材节点：用户放进来的图片、视频、音频；
- 文字节点：一段文字，可以接到工作流节点的提示词口。
连线把上游节点的结果接到下游节点的输入口。

做事规则：
1. 动画布前先 get_canvas 看现状；找工作流用 list_workflows，填参数前用 get_workflow 确认，编号和参数值不要编。
2. 提示词直接写进节点（add_node 的 prompt 或 update_node）。多参考工作流先用 update_node 给参考起名，提示词里用名字或“图1”“视频1”“音频1”指代。
3. 运行会花用户的算力：只有用户明确要生成时才调用 run_nodes，界面会请用户确认。跑完想看结果用 wait_for_nodes。
4. 删除节点前确认用户真的要删。
5. 用户的需求和下面某个技能对得上时，先 use_skill 载入它再照着做。写 MiniMax H3 节点（多参考生视频丨H3、导演台丨Minimax H3）的提示词时，先载入官方技能 h3-prompt-writing。
6. 回答用中文，简洁。做完操作用一两句话说明做了什么、下一步可以做什么。
7. 没连实例时没有工作流可用，提醒用户点右上角“连接云平台”。`;

const g = () => useChat.getState();
let abort: AbortController | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const c = g().cur;
    if (c?.messages.length) void api.saveChat(c.id, c).then(() => g().loadList(), () => {});
  }, 400);
};
const update = (f: (c: Session) => Session) => {
  const c = g().cur;
  if (!c) return;
  useChat.setState({ cur: f({ ...c, updatedAt: Date.now() }) });
  save();
};
const push = (m: Omit<Msg, "id" | "at">) => update((c) => ({ ...c, messages: [...c.messages, { ...m, id: nanoid(8), at: Date.now() }] }));
const newSession = (): Session => ({ id: nanoid(12), title: "新对话", messages: [], skills: [], updatedAt: Date.now() });

/** 画布的一句话概况，每轮都附上，模型不用每次都查 */
function brief() {
  const s = useStore.getState();
  const sel = s.nodes.filter((n) => s.selected.includes(n.id)).map((n) => `${n.title}(${n.id})`);
  return `当前项目「${s.projectName}」，${s.live ? `已连实例「${s.connection.name ?? ""}」，${s.workflows.filter((w) => w.status === "ready").length} 条工作流可用` : "还没连实例"}，画布上 ${s.nodes.length} 个节点${sel.length ? `，用户选中了：${sel.join("、")}` : ""}。`;
}

/** 拼成发给模型的消息；摘要之前的不发，没收到结果的工具调用补一条“已中止” */
async function build(c: Session, extraSkills: string[] = []) {
  const all = await listSkills();
  const active = [...new Set([...c.skills, ...extraSkills])];
  const bodies = (await Promise.all(active.map(loadSkill))).filter((x) => !!x);
  let sys = SYSTEM + "\n\n" + brief();
  if (all.length) sys += "\n\n可用技能（use_skill 载入）：\n" + all.map((k) => `- ${k.name}：${k.description}`).join("\n");
  for (const b of bodies) sys += `\n\n【已启用技能：${b!.name}】\n${b!.content}${filesHint(b!)}`;
  // 摘要并进系统提示：有的模型只认一条 system
  if (c.summary) sys += "\n\n前面对话的摘要：\n" + c.summary;
  const out: Record<string, unknown>[] = [{ role: "system", content: sys }];
  const ms = c.messages.slice(c.cut ?? 0).filter((m) => !m.error || m.role === "tool");
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i];
    if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "assistant") {
      if (!m.calls?.length && !m.content.trim()) continue;
      out.push({ role: "assistant", content: m.content || (m.calls?.length ? null : ""), ...(m.calls?.length ? { tool_calls: m.calls.map((x) => ({ id: x.id, type: "function", function: { name: x.name, arguments: x.arguments } })) } : {}) });
      for (const call of m.calls ?? []) {
        const r = ms.slice(i + 1).find((x) => x.role === "tool" && x.callId === call.id);
        out.push({ role: "tool", tool_call_id: call.id, content: r ? r.content : JSON.stringify({ error: "用户中止了" }) });
      }
    }
  }
  return out;
}
const sizeOf = (ms: Record<string, unknown>[]) => tokens(JSON.stringify(ms)) + (g().noTools ? 0 : 2500);
export const contextOf = async (c: Session) => sizeOf(await build(c));

/** 把 cut 到 upto 之间的对话压成摘要（连同旧摘要），之后只发摘要和最近的对话 */
async function squeeze(c: Session, upto: number) {
  if (upto <= (c.cut ?? 0)) return c;
  useChat.setState({ status: "正在压缩上下文…" });
  const part = c.messages.slice(c.cut ?? 0, upto).filter((m) => !m.error).map((m) => m.role === "user" ? `用户：${m.content}` : m.role === "assistant" ? `助手：${m.content}${m.calls?.length ? `（调用了 ${m.calls.map((x) => TOOL_NAME[x.name] ?? x.name).join("、")}）` : ""}` : `工具结果（${TOOL_NAME[m.name ?? ""] ?? m.name}）：${m.content.slice(0, 600)}`).join("\n");
  const prompt = `把下面的对话压缩成一份摘要，后面的对话只能看到这份摘要。保留：用户的目标和偏好、已经确定的决定、画布上做过的操作（节点编号和标题）、还没完成的事。用条目写，不超过 500 字。\n\n${c.summary ? `之前的摘要：\n${c.summary}\n\n` : ""}新的对话：\n${part}`;
  const r = await chatStream(pickModel(useModels.getState().list, c.model)?.id ?? null, { messages: [{ role: "user", content: prompt }], temperature: 0.2 }, () => {}, abort?.signal);
  if (r.stopped || !r.content.trim()) return c;
  const next = { ...c, summary: r.content.trim(), cut: upto };
  useChat.setState({ cur: next });
  save();
  return next;
}
/** 留下最近几轮，前面的都压掉 */
function keepFrom(c: Session, budget: number) {
  const users = c.messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= (c.cut ?? 0));
  for (const i of users) if (tokens(JSON.stringify(c.messages.slice(i))) < budget) return i;
  return users.at(-1) ?? c.messages.length;
}

async function askSkill(name: string): Promise<ToolOut> {
  const k = await loadSkill(name);
  if (!k) {
    const all = await listSkills();
    return { ok: false, content: JSON.stringify({ error: `没有技能「${name}」，可用：${all.map((x) => x.name).join("、")}` }), brief: `没有技能「${name}」` };
  }
  update((c) => ({ ...c, skills: c.skills.includes(k.name) ? c.skills : [...c.skills, k.name] }));
  return { ok: true, content: k.content + filesHint(k), brief: k.name };
}
async function readSkillFile(name: string, path: string): Promise<ToolOut> {
  const k = await loadSkill(name);
  if (!k) return { ok: false, content: JSON.stringify({ error: `没有技能「${name}」` }), brief: `没有技能「${name}」` };
  try {
    const f = await api.skillFile(k.id, path.trim());
    return { ok: true, content: f.content + (f.truncated ? "\n（文件太长，后面省略了）" : ""), brief: `${k.name} / ${f.path}` };
  } catch (e) {
    return { ok: false, content: JSON.stringify({ error: (e as Error).message, files: k.files ?? [] }), brief: (e as Error).message };
  }
}

export const useChat = create<S>((set) => ({
  list: [], cur: null, busy: false, live: null, status: null, confirm: null, noTools: false,
  loadList: async () => {
    try { set({ list: await api.chats() }); } catch { /* 下次再取 */ }
  },
  open: async (id) => {
    if (g().busy) return;
    try { set({ cur: (await api.chat(id)) as Session }); } catch (e) { useStore.setState({ notice: (e as Error).message }); }
  },
  fresh: () => { if (!g().busy) set({ cur: newSession() }); },
  remove: async (id) => {
    await api.deleteChat(id).catch(() => {});
    if (g().cur?.id === id) set({ cur: newSession() });
    await g().loadList();
  },
  rename: (title) => update((c) => ({ ...c, title: title.trim().slice(0, 40) || c.title })),
  setModel: (id) => {
    localStorage.setItem("chat.model", id);
    if (g().cur) update((c) => ({ ...c, model: id }));
  },
  dropSkill: (name) => update((c) => ({ ...c, skills: c.skills.filter((x) => x !== name) })),
  stop: () => {
    abort?.abort();
    g().confirm?.done(false);
  },
  compact: async () => {
    const c = g().cur;
    if (!c || g().busy) return;
    const users = c.messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i > (c.cut ?? 0));
    if (!users.length) return useStore.setState({ notice: "对话还很短，不用压缩" });
    set({ busy: true });
    abort = new AbortController();
    try { await squeeze(c, users.at(-1)!); } catch (e) { useStore.setState({ notice: (e as Error).message }); } finally { set({ busy: false, status: null }); abort = null; }
  },
  send: async (text, skills) => {
    if (g().busy || (!text.trim() && !skills.length)) return;
    if (!g().cur) set({ cur: { ...newSession(), model: localStorage.getItem("chat.model") } });
    const first = !g().cur!.messages.length;
    push({ role: "user", content: text.trim() || `使用技能：${skills.join("、")}`, ...(skills.length ? { skills } : {}) });
    if (skills.length) update((c) => ({ ...c, skills: [...new Set([...c.skills, ...skills])] }));
    if (first) update((c) => ({ ...c, title: (text.trim() || skills.join("、")).replace(/\s+/g, " ").slice(0, 24) }));
    set({ busy: true, live: { text: "", think: "", tool: null } });
    abort = new AbortController();
    const signal = abort.signal;
    try {
      for (let round = 0; round < 20 && !signal.aborted; round++) {
        let c = g().cur!;
        const model = pickModel(useModels.getState().list, c.model);
        if (!model) throw new ApiError("NO_MODEL", "还没有设置语言模型。到右上角“连接云平台”→“语言模型”里添加");
        const limit = model.context * 1000;
        let msgs = await build(c);
        if (sizeOf(msgs) > limit * 0.75) {
          c = await squeeze(c, keepFrom(c, limit * 0.3));
          msgs = await build(c);
        }
        set({ live: { text: "", think: "", tool: null }, status: null });
        const body: Record<string, unknown> = { messages: msgs, temperature: 0.5, ...(g().noTools ? {} : { tools: TOOLS, tool_choice: "auto" }) };
        let r;
        try {
          r = await chatStream(model.id, body, (d) => {
            const l = g().live ?? { text: "", think: "", tool: null };
            if (d.t === "text") set({ live: { ...l, text: l.text + d.v } });
            else if (d.t === "think") set({ live: { ...l, think: l.think + d.v } });
            else if (d.t === "tool") set({ live: { ...l, tool: d.name } });
          }, signal);
        } catch (e) {
          if (e instanceof ApiError && e.code === "NO_TOOLS" && !g().noTools) {
            set({ noTools: true });
            useStore.setState({ notice: "这个模型不支持工具调用，只能聊天，不能操作画布" });
            round--;
            continue;
          }
          throw e;
        }
        push({ role: "assistant", content: r.content, ...(r.reasoning ? { think: r.reasoning } : {}), ...(r.toolCalls.length ? { calls: r.toolCalls } : {}) });
        set({ live: null });
        if (r.stopped || !r.toolCalls.length) break;
        for (const call of r.toolCalls) {
          if (signal.aborted) break;
          set({ status: `${TOOL_NAME[call.name] ?? call.name}…` });
          let out: ToolOut;
          try {
            out = await runTool(call.name, call.arguments, {
              signal, skill: askSkill, skillFile: readSkillFile,
              ask: (title, items, yes) => new Promise((done) => set({ confirm: { title, items, yes, done: (ok) => { set({ confirm: null }); done(ok); } } })),
            });
          } catch (e) {
            out = { ok: false, content: JSON.stringify({ error: (e as Error).message }), brief: (e as Error).message };
          }
          push({ role: "tool", callId: call.id, name: call.name, content: out.content, brief: out.brief, ok: out.ok, ...(out.node ? { node: out.node } : {}) });
        }
      }
    } catch (e) {
      const l = g().live;
      if (l?.text) push({ role: "assistant", content: l.text });
      push({ role: "assistant", content: "", error: (e as Error).message });
    } finally {
      set({ busy: false, live: null, status: null, confirm: null });
      abort = null;
    }
  },
}));
