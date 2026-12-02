// 聊天助手能调用的画布操作。都直接改画布的数据，和手动操作一样可以 Ctrl+Z 撤销。
import { nanoid } from "nanoid";
import type { MediaType, Workflow } from "@/lib/api";
import { upstream } from "@/lib/plan";
import { currentResult, findWorkflow, isBusy, nodeW, optionValue, outputType, ports, PROMPT, refGroups, refType, typeName, useStore, type NodeData, type Pt } from "@/lib/store";

export type ToolOut = { content: string; brief: string; node?: string; ok: boolean };
export type Ask = (title: string, detail: string[], yes: string) => Promise<boolean>;

const T = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
const str = (description: string) => ({ type: "string", description });
const ids = (description: string) => ({ type: "array", items: { type: "string" }, description });

export const TOOLS = [
  T("get_canvas", "查看当前画布：所有节点（编号、类型、标题、提示词、参数、输入口和连线、运行状态、结果）。操作画布前先调用。"),
  T("list_workflows", "列出当前实例里能用的工作流（编号、名称、分类、产出类型、需要的输入）。可按关键词或产出类型筛选。", { query: str("关键词，如 文生图、换脸、视频、配音；不填列出全部"), output: { type: "string", enum: ["image", "video", "audio", "text"], description: "只看某种产出" } }),
  T("get_workflow", "查看一条工作流的详细说明：输入口、参数及可选值、提示词要求。添加节点前用它确认参数。", { workflow_id: str("工作流编号") }, ["workflow_id"]),
  T("add_node", "在画布上添加一个工作流节点，可同时填提示词和参数。返回新节点编号。", { workflow_id: str("工作流编号，来自 list_workflows"), prompt: str("提示词"), options: { type: "object", description: "参数，键用参数 key 或名称，值用可选值之一", additionalProperties: { type: "string" } }, after: str("放在哪个节点右边（节点编号），不填自动找空位") }, ["workflow_id"]),
  T("add_text", "添加一个文字节点（可接到其他节点的提示词口）。", { text: str("文字内容"), after: str("放在哪个节点右边") }, ["text"]),
  T("update_node", "修改节点：提示词、参数、标题、参考名（多参考工作流里给每个参考起名字）。只传要改的。文字节点用 text 改内容。", { node_id: str("节点编号"), prompt: str("新的提示词（整段替换）"), text: str("文字节点的新内容"), options: { type: "object", additionalProperties: { type: "string" }, description: "要改的参数" }, title: str("新标题"), ref_names: { type: "object", additionalProperties: { type: "string" }, description: "参考口 key 或当前名称 → 新名字" } }, ["node_id"]),
  T("connect", "把一个节点的结果接到另一个节点的输入口。port 可填输入口 key 或名称；多参考工作流填 参考图/参考视频/参考音频 会新加一个参考口；不填就自动找类型匹配的空口。", { from: str("上游节点编号"), to: str("下游节点编号"), port: str("下游输入口") }, ["from", "to"]),
  T("disconnect", "断开一条连线。", { edge_id: str("连线编号，来自 get_canvas") }, ["edge_id"]),
  T("run_nodes", "运行节点生成结果。会花用户的算力，界面会先请用户确认。没跑过的上游节点会一起跑。只在用户要求生成时调用。", { node_ids: ids("要运行的节点编号") }, ["node_ids"]),
  T("wait_for_nodes", "等节点跑完，返回状态和结果（文字结果会给出内容）。", { node_ids: ids("节点编号"), timeout_seconds: { type: "number", description: "最多等几秒，默认 300，最多 900" } }, ["node_ids"]),
  T("focus_node", "在画布上选中并放大显示某个节点，方便用户看。", { node_id: str("节点编号") }, ["node_id"]),
  T("remove_nodes", "删除节点（界面会先请用户确认，可撤销）。", { node_ids: ids("节点编号") }, ["node_ids"]),
  T("tidy_canvas", "按上下游关系自动排列画布上的节点。"),
  T("use_skill", "载入一个技能的完整做法。用户的需求和某个技能的说明对得上时先调用它。", { name: str("技能名") }, ["name"]),
  T("read_skill_file", "读取技能附带的参考文件（格式说明、范例等）。技能说明里提到要读某个文件时调用。", { name: str("技能名"), path: str("文件路径，如 references/base-en.txt") }, ["name", "path"]),
];

export const TOOL_NAME: Record<string, string> = { get_canvas: "查看画布", list_workflows: "查找工作流", get_workflow: "查看工作流", add_node: "添加节点", add_text: "添加文字", update_node: "修改节点", connect: "连线", disconnect: "断开连线", run_nodes: "运行", wait_for_nodes: "等待结果", focus_node: "定位节点", remove_nodes: "删除节点", tidy_canvas: "整理画布", use_skill: "使用技能", read_skill_file: "读技能资料" };

const g = () => useStore.getState();
const J = (o: unknown) => JSON.stringify(o);
const fail = (msg: string): ToolOut => ({ ok: false, content: J({ error: msg }), brief: msg });
const node = (id: unknown) => g().nodes.find((n) => n.id === id);
const short = (s: string, n = 300) => (s.length > n ? s.slice(0, n) + "…" : s);
const ready = () => g().workflows.filter((w) => w.status === "ready");
const name = (n: NodeData) => `「${n.title}」`;

function needs(w: Workflow) {
  const l = w.inputs.map((i) => `${typeName(i.type)}「${i.label}」${i.optional ? "(可选)" : ""}`);
  for (const r of refGroups(w)) l.push(`${r.label}×最多${r.max}`);
  if (w.hasPrompt) l.push(w.promptRequired || w.dynamic ? "提示词(必填)" : "提示词");
  return l.join("、");
}
const kindOf = (n: NodeData) => (n.kind === "workflow" ? "workflow" : n.kind === "pro" ? "pro" : currentResult(n)?.type === "text" ? "text" : "asset");

function canvas() {
  const s = g();
  const nodes = s.nodes.map((n) => {
    const w = findWorkflow(n, s.workflows), r = currentResult(n);
    const base: Record<string, unknown> = { id: n.id, type: kindOf(n), title: n.title };
    if (n.kind === "workflow" && w) {
      base.workflow_id = w.id;
      base.output = w.output;
      if (w.hasPrompt) base.prompt = n.prompt;
      if (w.options?.length) base.options = Object.fromEntries(w.options.filter((o) => !o.key.startsWith("shot.")).map((o) => [o.key, optionValue(n, o)]));
      base.ports = ports(n, w).map((p) => {
        const e = s.edges.find((x) => x.to === n.id && x.port === p.key);
        return { key: p.key, label: p.label, type: p.type, ...(e ? { from: e.from, edge: e.id } : {}) };
      });
      const more = refGroups(w).filter((gr) => n.refs.filter((k) => refType(w, k) === gr.type).length < gr.max);
      if (more.length && !w.director) base.can_add = more.map((x) => x.label);
      base.status = n.run.status;
      if (n.run.message) base.message = n.run.message;
      if (w.director) base.note = "导演台节点，镜头要用户在节点上编辑";
    } else if (n.kind === "asset") {
      base.output = r?.type;
      if (r?.type === "text") base.text = short(r.text ?? "", 600);
    }
    if (n.results.length) base.result = { count: n.results.length, type: r?.type, ...(r?.text && n.kind === "workflow" ? { text: short(r.text, 600) } : {}) };
    return base;
  });
  return { project: s.projectName, connected: s.live, selected: s.selected, nodes, edges: s.edges.map((e) => ({ id: e.id, from: e.from, to: e.to, port: e.port })) };
}

/** 找空位：在 after 右边，或者所有节点最右边；被占了往下挪 */
function spot(after?: string): Pt {
  const s = g(), base = node(after) ?? (s.nodes.length ? s.nodes.reduce((m, n) => (n.x + nodeW(n) > m.x + nodeW(m) ? n : m)) : null);
  if (!base) {
    const v = s.viewport;
    return { x: (80 - v.x) / v.k, y: (80 - v.y) / v.k };
  }
  const p = { x: base.x + nodeW(base) + 80, y: base.y };
  while (s.nodes.some((n) => Math.abs(n.x - p.x) < 330 && Math.abs(n.y - p.y) < 420)) p.y += 460;
  return p;
}
/** 新节点在视野外就把画布挪过去 */
function reveal(id: string) {
  const s = g(), n = node(id), m = document.querySelector("main")?.getBoundingClientRect();
  if (!n || !m) return;
  const v = s.viewport, l = n.x * v.k + v.x, t = n.y * v.k + v.y, r = (n.x + nodeW(n)) * v.k + v.x, b = (n.y + 420) * v.k + v.y;
  const dx = r > m.width - 20 ? m.width - 20 - r : l < 20 ? 20 - l : 0, dy = b > m.height - 20 ? Math.max(m.height - 20 - b, 20 - t) : t < 20 ? 20 - t : 0;
  if (dx || dy) s.set({ viewport: { ...v, x: v.x + dx, y: v.y + dy } });
}

function setOptions(n: NodeData, w: Workflow, opts: Record<string, unknown>): string | null {
  const next = { ...n.options };
  for (const [k, raw] of Object.entries(opts ?? {})) {
    const o = w.options?.find((x) => x.key === k || x.label === k);
    if (!o) return `没有参数「${k}」。可用：${(w.options ?? []).map((x) => `${x.key}(${x.label})`).join("、") || "无"}`;
    const v = String(raw);
    if (!o.kind) {
      const hit = o.values.find((x) => x === v) ?? o.values.find((x) => x.includes(v) || v.includes(x));
      if (!hit) return `「${o.label}」只能选：${o.values.slice(0, 30).join("、")}`;
      next[o.key] = hit;
    } else if (o.kind === "number" || o.kind === "pad") {
      const x = Number(v);
      if (!Number.isFinite(x)) return `「${o.label}」要填数字`;
      if ((o.min != null && x < o.min) || (o.max != null && x > o.max)) return `「${o.label}」范围是 ${o.min ?? "-∞"} 到 ${o.max ?? "∞"}`;
      next[o.key] = String(x);
    } else if (o.kind === "size") {
      const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(v.trim());
      if (!m) return `「${o.label}」写成 宽x高，例如 1080x1920`;
      next[o.key] = `${m[1]}x${m[2]}`;
    } else if (o.kind === "text") next[o.key] = v;
    else return `「${o.label}」要在节点上手动设置`;
  }
  g().patch(n.id, { options: next });
  return null;
}

function connect(from: NodeData, to: NodeData, port?: string): ToolOut {
  const s = g(), w = findWorkflow(to, s.workflows);
  if (!w || to.kind !== "workflow") return fail(`${name(to)}不是工作流节点，不能接输入`);
  const t = outputType(from, findWorkflow(from, s.workflows));
  const list = ports(to, w), free = (k: string) => !s.edges.some((e) => e.to === to.id && e.port === k);
  const groups = w.director ? [] : refGroups(w);
  const want = (port ?? "").trim();
  let key = list.find((p) => p.key === want)?.key ?? list.find((p) => want && p.label === want)?.key;
  if (!key) {
    const gr = want ? groups.find((x) => x.label === want || want === "*" + x.type || (want === "*" && x === groups[0]) || want.includes(typeName(x.type))) : undefined;
    const pick = (ty: MediaType) => list.find((p) => p.type === ty && free(p.key) && (p.key === PROMPT || !want))?.key;
    if (!want) key = pick(t);
    const grp = gr ?? (!key && !want ? groups.find((x) => x.type === t) : undefined);
    if (!key && grp) {
      const k = s.addRef(to.id, grp.type);
      if (!k) return fail(`${name(to)}的${grp.label}已经满了`);
      key = k;
    }
  }
  if (!key) return fail(`${name(to)}没有能接${typeName(t)}的口。输入口：${list.map((p) => `${p.key}(${p.label},${typeName(p.type)})`).join("、")}${groups.length ? `；还能加：${groups.map((x) => x.label).join("、")}` : ""}`);
  useStore.setState({ notice: null });
  if (!s.connect(from.id, to.id, key)) return fail(g().notice ?? "接不上");
  const p = ports(node(to.id)!, w).find((x) => x.key === key);
  return { ok: true, content: J({ ok: true, port: key, label: p?.label }), brief: `${name(from)} → ${name(to)}的「${p?.label ?? key}」`, node: to.id };
}

async function waitFor(list: string[], sec: number, signal: AbortSignal) {
  const end = Date.now() + Math.min(900, Math.max(5, sec || 300)) * 1000;
  while (Date.now() < end && !signal.aborted && list.some((id) => { const n = node(id); return n && isBusy(n); })) await new Promise((r) => setTimeout(r, 1000));
  return list.map((id) => {
    const n = node(id);
    if (!n) return { id, status: "deleted" };
    const r = currentResult(n);
    return { id, title: n.title, status: n.run.status, ...(n.run.message ? { message: n.run.message } : {}), ...(n.run.progress != null && isBusy(n) ? { progress: n.run.progress } : {}), ...(r ? { result: { type: r.type, ...(r.text ? { text: short(r.text, 2000) } : {}) } } : {}) };
  });
}

export async function runTool(nameOf: string, rawArgs: string, ctx: { ask: Ask; signal: AbortSignal; skill: (name: string) => Promise<ToolOut>; skillFile: (name: string, path: string) => Promise<ToolOut> }): Promise<ToolOut> {
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(rawArgs || "{}") ?? {};
  } catch {
    return fail("参数不是合法的 JSON");
  }
  const s = g();
  if (!s.projectId && nameOf !== "use_skill" && nameOf !== "read_skill_file") return fail("还没打开项目");
  switch (nameOf) {
    case "get_canvas":
      return { ok: true, content: J(canvas()), brief: `${s.nodes.length} 个节点` };
    case "list_workflows": {
      if (!s.live) return fail("还没连实例，没有可用的工作流。请用户点右上角“连接云平台”");
      const q = String(a.query ?? "").trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
      let l = ready().filter((w) => (!a.output || w.output === a.output) && words.every((x) => (w.name + w.category + w.id).toLowerCase().includes(x)));
      if (!l.length && words.length) l = ready().filter((w) => (!a.output || w.output === a.output) && words.some((x) => (w.name + w.category).toLowerCase().includes(x)));
      const out = l.slice(0, 80).map((w) => ({ id: w.id, name: w.name, category: w.category, output: w.output, needs: needs(w) }));
      return { ok: true, content: J({ total: l.length, workflows: out }), brief: `找到 ${l.length} 条` };
    }
    case "get_workflow": {
      const w = s.workflows.find((x) => x.id === a.workflow_id);
      if (!w) return fail("没有这条工作流，先用 list_workflows 查编号");
      return {
        ok: true, brief: w.name.split("丨")[0],
        content: J({
          id: w.id, name: w.name, category: w.category, output: w.output, status: w.status, needs: needs(w),
          inputs: w.inputs.map((i) => ({ key: i.key, label: i.label, type: i.type, optional: !!i.optional })),
          refs: refGroups(w).map((r) => ({ label: r.label, type: r.type, max: r.max })),
          prompt: w.hasPrompt ? { required: !!(w.promptRequired || w.dynamic), default: w.promptDefault ?? null } : null,
          options: (w.options ?? []).map((o) => ({ key: o.key, label: o.label, kind: o.kind ?? "select", default: o.values[0], ...(o.kind ? {} : { values: o.values.slice(0, 40) }), ...(o.min != null ? { min: o.min, max: o.max } : {}) })),
          help: w.help ?? null, ...(w.director ? { note: "导演台：镜头要用户在节点上编辑" } : {}),
        }),
      };
    }
    case "add_node": {
      const w = s.workflows.find((x) => x.id === a.workflow_id);
      if (!w) return fail("没有这条工作流，先用 list_workflows 查编号");
      if (w.status !== "ready") return fail(`「${w.name}」现在不能用（${w.status === "pro" ? "专业版" : "缺模型或节点"}）`);
      const id = s.addWorkflow(w, spot(a.after as string | undefined));
      const n = node(id)!;
      if (a.prompt != null && w.hasPrompt) g().patch(id, { prompt: String(a.prompt) });
      const why = a.options ? setOptions(node(id)!, w, a.options as Record<string, unknown>) : null;
      reveal(id);
      return { ok: true, content: J({ ok: true, node_id: id, ...(why ? { warning: why } : {}) }), brief: `${name(n)}`, node: id };
    }
    case "add_text": {
      const p = spot(a.after as string | undefined), id = nanoid(8), text = String(a.text ?? "");
      s.mark();
      useStore.setState((x) => ({ nodes: [...x.nodes, { id, kind: "asset", ...p, title: "文字", prompt: "", options: {}, refs: [], refNames: {}, results: [{ id: "text-" + id, type: "text", url: null, text, label: "文字" }], current: 0, run: { status: "idle" } }], selected: [id] }));
      reveal(id);
      return { ok: true, content: J({ ok: true, node_id: id }), brief: short(text, 16), node: id };
    }
    case "update_node": {
      const n = node(a.node_id);
      if (!n) return fail("没有这个节点，先用 get_canvas 看编号");
      if (isBusy(n)) return fail(`${name(n)}正在运行，等它跑完再改`);
      const w = findWorkflow(n, s.workflows);
      s.mark();
      const changed: string[] = [];
      if (a.title != null) { g().patch(n.id, { title: String(a.title).slice(0, 40) }); changed.push("标题"); }
      if (a.prompt != null) {
        if (!w?.hasPrompt) return fail(`${name(n)}没有提示词`);
        g().patch(n.id, { prompt: String(a.prompt) });
        changed.push("提示词");
      }
      if (a.text != null) {
        const r = currentResult(n);
        if (n.kind !== "asset" || r?.type !== "text") return fail(`${name(n)}不是文字节点`);
        g().patch(n.id, { results: n.results.map((x, i) => (i === n.current ? { ...x, text: String(a.text) } : x)) });
        changed.push("文字");
      }
      if (a.options && w) {
        const why = setOptions(node(n.id)!, w, a.options as Record<string, unknown>);
        if (why) return fail(why);
        changed.push("参数");
      }
      if (a.ref_names && w?.dynamic) {
        const cur = node(n.id)!, names = { ...cur.refNames }, list = ports(cur, w);
        for (const [k, v] of Object.entries(a.ref_names as Record<string, string>)) {
          const p = list.find((x) => x.key === k || x.label === k);
          if (!p || !cur.refs.includes(p.key)) return fail(`没有参考口「${k}」`);
          names[p.key] = String(v).slice(0, 20);
        }
        g().patch(n.id, { refNames: names });
        changed.push("参考名");
      }
      return { ok: true, content: J({ ok: true }), brief: `${name(node(n.id)!)}的${changed.join("、") || "内容"}`, node: n.id };
    }
    case "connect": {
      const f = node(a.from), t = node(a.to);
      if (!f || !t) return fail("节点编号不对，先用 get_canvas 看编号");
      return connect(f, t, a.port as string | undefined);
    }
    case "disconnect": {
      const e = s.edges.find((x) => x.id === a.edge_id);
      if (!e) return fail("没有这条连线");
      s.disconnect(e.id);
      return { ok: true, content: J({ ok: true }), brief: "已断开" };
    }
    case "run_nodes": {
      const list = [...new Set((a.node_ids as string[]) ?? [])].map(node).filter((n): n is NodeData => !!n && n.kind === "workflow");
      if (!list.length) return fail("没有可运行的工作流节点");
      if (!s.live) return fail("还没连实例，不能运行。请用户先连接云平台");
      // 连同上游一起算：没跑过、输入变了、失败过的都要跑；点名的这几个一定跑
      const scope = [...new Set(list.flatMap((n) => upstream(n.id, s.edges)))];
      const pl = s.plan(scope);
      const all = pl.all.filter((id) => (pl.need.includes(id) || list.some((n) => n.id === id)) && !isBusy(node(id)!));
      if (!all.length) return { ok: true, content: J({ ok: true, note: "都在运行中" }), brief: "都在运行中" };
      const ok = await ctx.ask("AI 想运行这些节点，会消耗算力", all.map((id) => node(id)!.title), "运行");
      if (!ok) return { ok: false, content: J({ error: "用户没有同意运行" }), brief: "你没有同意运行" };
      if (all.length > 1 && !g().batch) void g().runMany(all);
      else for (const id of all) void g().run(id);
      await new Promise((r) => setTimeout(r, 600));
      const failed = all.map(node).filter((n) => n?.run.status === "failed");
      return { ok: true, content: J({ ok: true, started: all, ...(failed.length ? { failed: failed.map((n) => ({ id: n!.id, message: n!.run.message })) } : {}) }), brief: failed.length ? `${failed.length} 个没能开始：${failed[0]!.run.message}` : `已开始 ${all.length} 个`, node: all[0] };
    }
    case "wait_for_nodes": {
      const list = ((a.node_ids as string[]) ?? []).filter((id) => node(id));
      if (!list.length) return fail("节点编号不对");
      const r = await waitFor(list, Number(a.timeout_seconds), ctx.signal);
      const done = r.filter((x) => x.status === "done").length;
      return { ok: true, content: J(r), brief: `${done}/${r.length} 个完成` };
    }
    case "focus_node": {
      const n = node(a.node_id);
      if (!n) return fail("没有这个节点");
      s.set({ selected: [n.id], focus: n.id });
      return { ok: true, content: J({ ok: true }), brief: name(n), node: n.id };
    }
    case "remove_nodes": {
      const list = ((a.node_ids as string[]) ?? []).map(node).filter((n): n is NodeData => !!n);
      if (!list.length) return fail("节点编号不对");
      if (list.some(isBusy)) return fail("有节点还在运行，先取消");
      if (!(await ctx.ask("AI 想删除这些节点（可以 Ctrl+Z 撤销）", list.map((n) => n.title), "删除"))) return { ok: false, content: J({ error: "用户没有同意删除" }), brief: "你没有同意删除" };
      s.remove(list.map((n) => n.id));
      return { ok: true, content: J({ ok: true }), brief: `删了 ${list.length} 个` };
    }
    case "tidy_canvas":
      s.tidy();
      return { ok: true, content: J({ ok: true }), brief: "已整理" };
    case "use_skill":
      return ctx.skill(String(a.name ?? ""));
    case "read_skill_file":
      return ctx.skillFile(String(a.name ?? ""), String(a.path ?? ""));
    default:
      return fail(`没有工具 ${nameOf}`);
  }
}
