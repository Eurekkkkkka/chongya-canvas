// 用语言模型优化节点里的提示词：左边原文，右边边写边出，满意了再替换，可撤销。
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { chatStream } from "@/lib/api";
import { currentResult, findWorkflow, ports, PROMPT, typeName, useStore, cleanText } from "@/lib/store";
import { modeOf, SHOT_MAX_CHARS, shotSeconds, shotText, SLOT_NAME, slotsOf } from "@/lib/shots";
import { openSettings, pickModel, useModels } from "@/chat/models";
import { cn } from "@/lib/utils";

/** shot 有值时改的是导演台某个镜头的内容，否则是节点的提示词 */
export const useOptimize = create<{ node: string | null; shot?: string | null }>(() => ({ node: null, shot: null }));

const MODES = [
  ["smart", "智能优化", "补全主体、场景、光线、构图、风格等关键信息，让画面更具体，保持原意"],
  ["detail", "扩写细节", "在原意基础上大幅扩写细节：材质、表情、动作、环境、氛围、镜头语言"],
  ["short", "精简", "去掉重复和空话，只留下最关键的描述，短而准"],
  ["en", "翻成英文", "翻译成地道的英文提示词，用逗号分隔的短语，专有名字和参考名保持原样"],
] as const;
type Mode = (typeof MODES)[number][0];

export function OptimizeButton({ node, shot }: { node: string; shot?: string }) {
  return (
    <button type="button" aria-label={shot ? "用 AI 优化这个镜头" : "用 AI 优化提示词"} title={shot ? "用 AI 优化这个镜头" : "用 AI 优化提示词"} data-canvas-no-zoom onPointerDown={(e) => e.stopPropagation()} onClick={() => useOptimize.setState({ node, shot: shot ?? null })}
      className="absolute right-1.5 bottom-1.5 z-10 grid size-6 place-items-center rounded-md text-muted-foreground opacity-60 transition hover:bg-accent hover:text-primary hover:opacity-100 focus-visible:opacity-100 group-focus-within/prompt:opacity-100">
      <Sparkles className="size-3.5" />
    </button>
  );
}

/** 导演台的一个镜头：模式、时长、这个镜头接了哪些素材，前后镜头和整片风格当参照 */
function shotContext(id: string, key: string) {
  const s = useStore.getState(), n = s.nodes.find((x) => x.id === id), w = findWorkflow(n, s.workflows);
  if (!n || !w?.director) return null;
  const d = w.director, m = modeOf(n, d), i = n.refs.indexOf(key);
  if (i < 0) return null;
  const count = { images: 0, videos: 0, audios: 0 };
  const got = slotsOf(m, key).flatMap((x) => {
    const e = s.edges.find((y) => y.to === id && y.port === x.port), src = s.nodes.find((y) => y.id === e?.from);
    const name = x.kind === "start" ? "首帧" : x.kind === "end" ? "尾帧" : `${SLOT_NAME[x.kind]}${++count[x.kind]}`;
    return src ? [`${name}（${src.title}）`] : [];
  });
  const near = [i - 1, i + 1].filter((j) => j >= 0 && j < n.refs.length).map((j) => `镜头 ${j + 1}：${shotText(n, n.refs[j]).slice(0, 200) || "（还没写）"}`);
  const info = [
    `工作流：${w.name}，导演台模式「${m.label}」${m.hint ? `（${m.hint}）` : ""}`,
    `现在只改镜头 ${i + 1}（共 ${n.refs.length} 个），时长 ${shotSeconds(n, key, d)} 秒，动作量要和时长相称`,
    got.length ? `这个镜头接了：${got.join("、")}，提示词里用这些名字指代` : "这个镜头还没接素材",
    n.prompt.trim() ? `整片的画风和人物（已经单独写了，不用重复）：${n.prompt.trim().slice(0, 400)}` : "",
    near.length ? `相邻镜头（保持连贯，不要重复它们的内容）：\n${near.join("\n")}` : "",
  ].filter(Boolean).join("\n");
  return { n, w, info, text: shotText(n, key), label: `镜头 ${i + 1}` };
}
function context(id: string) {
  const s = useStore.getState(), n = s.nodes.find((x) => x.id === id), w = findWorkflow(n, s.workflows);
  if (!n || !w) return null;
  const up = s.edges.find((e) => e.to === id && e.port === PROMPT), upText = up ? cleanText(currentResult(s.nodes.find((x) => x.id === up.from))?.text ?? "") : "";
  const ins = ports(n, w).filter((p) => p.key !== PROMPT).map((p) => `${typeName(p.type)}「${p.label}」${s.edges.some((e) => e.to === id && e.port === p.key) ? "（已连）" : ""}`);
  const named = w.dynamic ? n.refs.map((k) => n.refNames[k]).filter(Boolean) : [];
  return { n, w, upText, text: n.prompt, label: "", info: [`工作流：${w.name}（${w.category}），产出${typeName(w.output)}`, ins.length ? `输入：${ins.join("、")}` : "", named.length ? `参考名（必须原样保留）：${named.join("、")}` : "", upText ? `上游接进来的文字（会拼在提示词前面，不用重复）：${upText.slice(0, 600)}` : ""].filter(Boolean).join("\n") };
}

export function OptimizeDialog() {
  const id = useOptimize((s) => s.node), shot = useOptimize((s) => s.shot);
  const list = useModels((s) => s.list), load = useModels((s) => s.load);
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem("opt.mode") as Mode) || "smart");
  const [model, setModel] = useState<string | null>(() => localStorage.getItem("opt.model"));
  const [extra, setExtra] = useState("");
  const [out, setOut] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ac = useRef<AbortController | null>(null);
  const node = useStore((s) => s.nodes.find((n) => n.id === id));
  useEffect(() => { if (id) { void load(); setOut(""); setError(null); setExtra(""); } else ac.current?.abort(); }, [id, shot, load]);
  const m = pickModel(list, model);
  const close = () => useOptimize.setState({ node: null, shot: null });
  const cur = node && (shot ? shotText(node, shot) : node.prompt);
  const where = shot && node ? `镜头 ${node.refs.indexOf(shot) + 1}` : "";

  const go = async () => {
    const c = id && (shot ? shotContext(id, shot) : context(id));
    if (!c || !m) return;
    ac.current?.abort();
    const a = (ac.current = new AbortController());
    setBusy(true);
    setError(null);
    setOut("");
    const how = MODES.find((x) => x[0] === mode)![2];
    const sys = `你是 AI 绘画和视频生成的提示词专家。按要求改写用户给的${shot ? "分镜镜头内容" : "提示词"}，直接输出改写后的内容本身：不要解释、不要标题、不要加引号或代码框。\n规则：\n- ${how}\n- “图1”“图2”“视频1”“音频1”“首帧”“尾帧”这类指代和参考名必须原样保留\n- 不要编造与原意冲突的内容；原文是中文就用中文写（除非要求翻成英文）\n${shot ? "- 只写这一个镜头：谁在哪里、做什么、表情和动作怎么变化、镜头怎么运动；不要写整片风格，也不要写别的镜头\n- 控制在 ${SHOT_MAX_CHARS} 字以内" : "- 写成一段连贯的描述，适合直接填进生成工具"}`;
    const user = `${c.info}\n\n${c.text.trim() ? `原${shot ? "镜头内容" : "提示词"}：\n${c.text.trim()}` : `原${shot ? "镜头内容" : "提示词"}是空的，请根据上面的信息和要求写一段。`}${extra.trim() ? `\n\n额外要求：${extra.trim()}` : ""}`;
    try {
      const r = await chatStream(m.id, { messages: [{ role: "system", content: sys }, { role: "user", content: user }], temperature: 0.7 }, (d) => d.t === "text" && setOut((x) => x + d.v), a.signal);
      if (!r.stopped) setOut(cleanText(r.content || ""));
    } catch (e) {
      if (!a.signal.aborted) setError((e as Error).message);
    } finally {
      if (ac.current === a) setBusy(false);
    }
  };
  const apply = () => {
    if (!node || !out.trim()) return;
    const s = useStore.getState();
    s.mark();
    if (shot) s.patch(node.id, { options: { ...node.options, [`shot.${shot}.text`]: out.trim().slice(0, SHOT_MAX_CHARS) } });
    else s.patch(node.id, { prompt: out.trim() });
    s.set({ notice: "已替换，Ctrl+Z 可以撤销" });
    close();
  };

  return (
    <Dialog open={!!id} onOpenChange={(o) => !o && close()}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader><DialogTitle className="flex items-center gap-2"><Sparkles className="size-4 text-primary" />{shot ? "优化镜头内容" : "优化提示词"}{node && <span className="font-normal text-muted-foreground text-sm">· {node.title}{where && ` · ${where}`}</span>}</DialogTitle><DialogDescription>选一种方式，满意了再替换到节点里。</DialogDescription></DialogHeader>
        <DialogPanel className="space-y-3">
          {!list?.models.length ? (
            <div className="space-y-2 rounded-xl border p-4 text-center text-sm"><div>还没有接入语言模型</div><Button size="sm" onClick={() => { close(); openSettings(); }}>去接入</Button></div>
          ) : <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="seg w-80" role="group" aria-label="优化方式" style={{ "--n": MODES.length, "--i": MODES.findIndex((x) => x[0] === mode) } as React.CSSProperties}>
                {MODES.map(([k, l]) => <button key={k} type="button" aria-pressed={k === mode} onClick={() => { setMode(k); localStorage.setItem("opt.mode", k); }}>{l}</button>)}
              </div>
              <span className="flex-1" />
              <Select items={list.models.map((x) => ({ value: x.id, label: x.name }))} value={m?.id ?? ""} onValueChange={(v) => { setModel(String(v)); localStorage.setItem("opt.model", String(v)); }}>
                <SelectTrigger size="sm" aria-label="用哪个模型" className="w-44"><SelectValue /></SelectTrigger>
                <SelectPopup>{list.models.map((x) => <SelectItem key={x.id} value={x.id}>{x.name}</SelectItem>)}</SelectPopup>
              </Select>
            </div>
            <Input value={extra} placeholder="额外要求（可不填），例如：电影感、赛博朋克、竖屏构图" onChange={(e) => setExtra(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !busy && void go()} />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1"><div className="text-muted-foreground text-xs">原文</div><div className="h-56 select-text overflow-y-auto whitespace-pre-wrap rounded-lg border bg-muted/50 px-3 py-2 text-sm">{cur?.trim() || <span className="text-muted-foreground">（空）</span>}</div></div>
              <div className="space-y-1"><div className="text-muted-foreground text-xs">优化后{busy && " · 生成中…"}</div><textarea aria-label="优化后的提示词" value={out} readOnly={busy} onChange={(e) => setOut(e.target.value)} placeholder="点“开始优化”" className={cn("block h-56 w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24")} /></div>
            </div>
            {error && <div className="text-destructive-foreground text-sm">{error}</div>}
          </>}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>取消</Button>
          {busy ? <Button variant="outline" onClick={() => ac.current?.abort()}>停止</Button> : <Button variant="outline" disabled={!m} onClick={() => void go()}>{out ? "再来一次" : "开始优化"}</Button>}
          <Button disabled={busy || !out.trim()} onClick={apply}>替换到节点</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
