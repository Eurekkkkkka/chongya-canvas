import { memo, useState } from "react";
import { Zh } from "@/components/zh";
import { cameraText, LayoutEditor, MaskEditor, NodeSelect, PadControl, PlaceEditor, poseParts, SearchPicker, Shield, SizeControl, sourceOf } from "@/canvas/editors";
import { AudioLines, Brush, ChevronDown, ChevronLeft, ChevronRight, Copy, Expand, Film, ImageIcon, Plus, Play, Repeat, RotateCcw, SlidersHorizontal, Square, Trash2, TriangleAlert, Type, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { assetUrl, type MediaType, type WorkflowOption } from "@/lib/api";
import { Director } from "@/canvas/director";
import { isShotPort } from "@/lib/shots";
import { TrimBox } from "@/canvas/trim-box";
import { cleanText, currentResult, findWorkflow, isBusy, isLooping, nodeW, optionValue, outputType, ports, PROMPT, refGroups, refInfo, refType, signature, typeName, useStore, type NodeData, type Result, useStatic } from "@/lib/store";
import { OptimizeButton } from "@/canvas/optimize";
import { cn } from "@/lib/utils";

export const MediaIcon = ({ type, className }: { type: MediaType; className?: string }) => {
  const I = { image: ImageIcon, video: Film, audio: AudioLines, text: Type }[type];
  return <I className={cn("size-3.5", className)} />;
};

function Handle({ node, port, side, type, onStart }: { node: string; port: string; side: "in" | "out"; type: MediaType; onStart?: (e: React.PointerEvent) => void }) {
  return (
    <span
      data-connection-handle data-port={`${node}|${side}|${port}`} title={side === "in" ? `接${typeName(type)}` : `输出${typeName(type)}，拖到下一个节点`}
      onPointerDown={(e) => { e.stopPropagation(); onStart?.(e); }} onMouseDown={(e) => e.preventDefault()}
      className={cn("handle absolute top-1/2 z-10 grid size-7 -translate-y-1/2 place-items-center", side === "in" ? "-left-3.5" : "-right-3.5", onStart && "cursor-crosshair")}
    >
      <span className="port-dot rounded-full border-2 border-card" data-type={type} />
    </span>
  );
}

export const NodeCard = memo(function NodeCard({ node: n, onDrag, onResize, onConnectStart }: { node: NodeData; onDrag: (e: React.PointerEvent, id: string) => void; onResize: (e: React.PointerEvent, id: string) => void; onConnectStart: (e: React.PointerEvent, id: string) => void }) {
  const s = useStatic();
  const [more, setMore] = useState(false);
  const w = findWorkflow(n, s.workflows);
  const out = outputType(n, w);
  const r = currentResult(n);
  const busy = isBusy(n);
  const stale = !!r && n.kind === "workflow" && !busy && n.ranWith !== signature(n, s.nodes, s.edges);
  const selected = s.selected.includes(n.id);
  const absent = !!w && s.live && !s.workflows.some((x) => x.id === w.id);
  // 同名的进阶版：有结果之后才提示，可以关掉
  const better = w && r && !busy ? s.workflows.find((x) => x.status === "pro" && x.name.split("丨")[0] === w.name.split("丨")[0]) : undefined;
  const [hidden, setHidden] = useState(() => localStorage.getItem("pro.hide." + (n.workflowId ?? "")) === "1");
  const [mask, setMask] = useState<string | null>(null);
  const [drop, setDrop] = useState(false); // 下拉开着时抬高，免得被别的节点盖住
  const [edit, setEdit] = useState<WorkflowOption | null>(null);
  const opts = w?.options ?? [];
  const setOpt = (k: string, v: string) => s.patch(n.id, { options: { ...n.options, [k]: v } });
  const putOpt = (k: string, v: string) => { s.mark(); setOpt(k, v); };
  const main = opts.filter((o) => o.kind && o.kind !== "pad"), pads = opts.filter((o) => o.kind === "pad"); // 有专门操作的直接露出来，下拉收进“参数”
  const picks = opts.filter((o) => !o.kind);
  const camera = opts.some((o) => o.key === "horizontal_angle") ? cameraText(Object.fromEntries(opts.map((o) => [o.key, optionValue(n, o)]))) : null;
  const maskPort = mask ? w?.inputs.find((p) => p.key === mask) : undefined, maskSrc = mask ? sourceOf(n.id, mask) : undefined;
  const [, model] = w?.name.split("丨") ?? [];
  const all = ports(n, w);
  // 可以不接的口很多时（比如图1到图9），只显示接了的和每类下一个空位
  const optional = new Set((w?.inputs ?? []).filter((i) => i.optional).map((i) => i.key));
  const linked = (k: string) => s.edges.some((e) => e.to === n.id && e.port === k);
  const list = all.filter((p) => p.key !== PROMPT && !(w?.director && isShotPort(n, p.key))).filter((p, i, l) => !optional.has(p.key) || linked(p.key) || l.findIndex((q) => q.type === p.type && optional.has(q.key) && !linked(q.key)) === i);
  const spare = (t: MediaType) => all.filter((p) => p.type === t && optional.has(p.key) && !linked(p.key)).length;
  const textEdge = s.edges.find((e) => e.to === n.id && e.port === PROMPT);
  const textSrc = s.nodes.find((x) => x.id === textEdge?.from);
  const upText = cleanText(currentResult(textSrc)?.text ?? "");
  const setText = (text: string) => s.patch(n.id, { results: n.results.map((x, i) => (i === n.current ? { ...x, text } : x)) });
  const bad = ["failed", "unknown"].includes(n.run.status);
  const looping = isLooping(n, s.videoLoop);

  return (
    <div
      data-node-id={n.id}
      data-busy={busy || undefined} data-type={out} className={cn("node group/node absolute cursor-default rounded-2xl border bg-card text-card-foreground shadow-xs transition-shadow", selected ? "border-foreground/50 shadow-lg ring-1 ring-foreground/40" : "hover:shadow-md", bad && "border-destructive/50")}
      style={{ left: n.x, top: n.y, width: nodeW(n), zIndex: drop ? 3 : selected ? 2 : 1 }}
    >
      <div className="relative flex cursor-grab items-center gap-2 px-3 pt-2.5 pb-2 active:cursor-grabbing" onPointerDown={(e) => onDrag(e, n.id)} onMouseDown={(e) => { e.preventDefault(); (document.activeElement as HTMLElement | null)?.blur(); }} onDoubleClick={() => s.patch(n.id, { collapsed: !n.collapsed })}>
        <span className="type-chip grid size-6 shrink-0 place-items-center rounded-md" data-type={out}><MediaIcon type={out} /></span>
        <span className="min-w-0 flex-1 truncate font-medium text-sm">{n.title}</span>
        {model && <span className="max-w-24 truncate text-muted-foreground text-xs">{model}</span>}
        {n.kind === "workflow" && <Button size="icon-xs" variant="ghost" aria-label={n.collapsed ? "展开" : "收起"} onPointerDown={(e) => e.stopPropagation()} onClick={() => s.patch(n.id, { collapsed: !n.collapsed })}><ChevronDown className={cn("transition-transform", n.collapsed && "-rotate-90")} /></Button>}
        {n.collapsed && all.map((p) => <Handle key={p.key} node={n.id} port={p.key} side="in" type={p.type} />)}
      </div>

      <div className="relative px-2 pb-2">
        <Handle node={n.id} port="out" side="out" type={out} onStart={(e) => onConnectStart(e, n.id)} />
        <div data-preview className={cn("group relative overflow-hidden rounded-xl bg-muted", n.h || n.collapsed ? "" : n.kind === "workflow" || out === "text" ? "aspect-[16/10]" : "", "min-h-16")} style={{ height: n.collapsed ? undefined : n.h }} onPointerDown={(e) => n.kind === "asset" && out !== "text" && onDrag(e, n.id)} onDoubleClick={() => r?.url && s.set({ preview: r, previewNode: n.id })}>
          {r && r.type === "text" ? (
            <textarea data-canvas-no-zoom aria-label={n.title + "内容"} placeholder="在这里写文字，可接到任何提示词" value={r.text ?? ""} onFocus={s.mark} onChange={(e) => setText(e.target.value)} className={cn("block w-full cursor-text resize-none bg-transparent p-3 pr-9 text-sm outline-none", n.collapsed ? "h-16" : "absolute inset-0 h-full")} />
          ) : r ? <Media r={r} fit={(n.kind === "workflow" || !!n.h) && !n.collapsed} loop={looping} /> : (
            <div className="absolute inset-0 grid place-items-center text-muted-foreground"><div className="grid place-items-center gap-1.5 text-xs"><MediaIcon type={out} className="size-6 opacity-60" />{n.kind === "workflow" ? `生成后在这里看${typeName(out)}` : ""}</div></div>
          )}
          {r?.type === "text" && r.text && <Button size="icon-xs" variant="secondary" aria-label="复制文字" title="复制文字" className="absolute top-2 right-2 opacity-0 focus-visible:opacity-100 group-hover:opacity-100" onClick={() => void navigator.clipboard.writeText(r.text!).then(() => s.set({ notice: "已复制" }), () => s.set({ notice: "复制失败" }))}><Copy /></Button>}
          {r?.url && r.type !== "audio" && (
            <div className="absolute top-2 right-2 flex gap-1" onPointerDown={(e) => e.stopPropagation()}>
              {r.type === "video" && !r.demo && <Button size="icon-xs" variant={looping ? "default" : "secondary"} aria-label={looping ? "关闭循环播放" : "开启循环播放"} aria-pressed={looping} title={looping ? "循环播放：已开启（点此关闭）" : "循环播放：已关闭（点此开启）"} className={cn("transition-opacity focus-visible:opacity-100", looping ? "opacity-95 shadow-sm" : "bg-background/85 opacity-0 backdrop-blur group-hover:opacity-100")} onClick={() => { s.mark(); s.patch(n.id, { loop: !looping }); }}><Repeat /></Button>}
              <Button size="icon-xs" variant="secondary" aria-label="放大查看" className="bg-background/85 opacity-0 backdrop-blur transition-opacity focus-visible:opacity-100 group-hover:opacity-100" onClick={() => s.set({ preview: r, previewNode: n.id })}><Expand /></Button>
            </div>
          )}
          <div className="absolute top-2 left-2 flex gap-1">
            {r?.demo && <Badge variant="outline" className="bg-background dark:bg-background">演示</Badge>}
            {stale && <Badge variant="warning" className="bg-background dark:bg-background">输入已变化</Badge>}
          </div>
          {!busy && s.batch?.waiting.includes(n.id) && <div className="absolute inset-0 grid place-items-center bg-background/60 text-sm">等上一步完成</div>}
          {busy && (
            <div className="absolute inset-0 grid place-items-center bg-background/70 backdrop-blur-sm">
              <div className="w-44 space-y-2.5 text-center text-sm">
                <div className="dots" data-type={out} aria-hidden><i /><i /><i /></div>
                <div className="font-medium tabular-nums">{n.run.status === "queued" ? (n.run.ahead ? `排队中，前面 ${n.run.ahead} 个` : "提交中") : n.run.progress == null ? "生成中" : `生成中 ${n.run.progress}%`}</div>
                <div className="h-1.5 overflow-hidden rounded-full bg-foreground/10"><div className={cn("bar h-full rounded-full transition-[width] duration-500", n.run.progress == null && n.run.status === "running" && "animate-pulse")} style={{ width: n.run.progress == null && n.run.status === "running" ? "100%" : `${n.run.progress ?? 0}%` }} /></div>
                {n.run.status === "running" && n.run.stage && (
                  <div className="space-y-0.5 text-muted-foreground text-xs tabular-nums">
                    <div>第 {Math.min(n.run.stage.done + 1, n.run.stage.total)}/{n.run.stage.total} 个节点</div>
                    {n.run.stage.node && <div className="truncate" title={n.run.stage.node}>{n.run.stage.node}{n.run.stage.max > 1 && ` · ${n.run.stage.value}/${n.run.stage.max} 步`}</div>}
                  </div>
                )}
              </div>
            </div>
          )}
          {n.results.length > 1 && !busy && (
            <div className="absolute inset-x-0 bottom-2 mx-auto flex w-fit items-center rounded-full bg-background/85 px-1 text-xs backdrop-blur" onPointerDown={(e) => e.stopPropagation()}>
              <Button size="icon-xs" variant="ghost" aria-label="上一个结果" disabled={n.current === 0} onClick={() => s.patch(n.id, { current: n.current - 1 })}><ChevronLeft /></Button>
              <span className="max-w-32 truncate tabular-nums" title="下游用当前这个">{r?.tag && `${r.tag} `}{n.current + 1} / {n.results.length}</span>
              <Button size="icon-xs" variant="ghost" aria-label="下一个结果" disabled={n.current === n.results.length - 1} onClick={() => s.patch(n.id, { current: n.current + 1 })}><ChevronRight /></Button>
            </div>
          )}
        </div>
      </div>

      {n.kind === "asset" && !n.collapsed && r?.url && (out === "audio" || out === "video") && <TrimBox node={n} type={out} url={assetUrl(r.url)!} onFocus={s.mark} onChange={(k, v) => setOpt(k, v)} onClear={() => { s.mark(); s.patch(n.id, { options: {} }); }} />}
      {n.kind === "workflow" && !w && <Zh className="px-3 pb-3 text-destructive-foreground text-sm">{"找不到这条工作流的说明，连上它所在的实例后会恢复。"}</Zh>}
      {w && !n.collapsed && (
        <div className="space-y-2 px-3 pb-3">
          {w.director && <Director node={n} w={w} onOpen={setDrop} handle={(k, t) => <Handle node={n.id} port={k} side="in" type={t} />} addHandle={<Handle node={n.id} port="*" side="in" type="image" />} />}
          {list.length > 0 && (
            <div className="-mx-3">
              {list.map((p) => {
                const edge = s.edges.find((e) => e.to === n.id && e.port === p.key);
                const src = s.nodes.find((x) => x.id === edge?.from);
                const i = n.refs.indexOf(p.key), ref = i >= 0 ? refInfo(n, w, p.key) : null, rl = ref ? `${ref.label} ${ref.index + 1}` : "";
                return (
                  <div key={p.key} className="group/port relative flex h-9 items-center gap-2 px-3 text-xs">
                    <Handle node={n.id} port={p.key} side="in" type={p.type} />
                    <Thumb r={currentResult(src)} type={p.type} />
                    {i >= 0 ? (
                      <input
                        aria-label={`${rl} 名称`} className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 outline-none placeholder:text-muted-foreground/80 hover:bg-muted focus:bg-muted" value={n.refNames[p.key] ?? ""} placeholder={`${rl}，起个名字`}
                        onFocus={s.mark} onChange={(e) => s.patch(n.id, { refNames: { ...n.refNames, [p.key]: e.target.value } })}
                      />
                    ) : <span className="min-w-0 flex-1 truncate px-1">{p.label}</span>}
                    <span className={cn("max-w-24 truncate", src ? "text-foreground/80" : "text-muted-foreground")}>{src?.title ?? (optional.has(p.key) ? (spare(p.type) > 1 ? `可不接，还能接 ${spare(p.type)} 个` : "可不接") : "未连接")}</span>
                    {(() => {
                      const m = w.inputs.find((x) => x.key === p.key)?.mask, now = currentResult(src);
                      if (!m || !now?.url || now.demo) return null;
                      const state = n.masks?.[p.key] ? (n.masks[p.key].src === now.id ? "已涂抹" : "重新涂") : m === "required" ? "涂抹" : "可涂抹";
                      return <Button size="xs" variant={state === "已涂抹" ? "secondary" : "outline"} aria-label={`涂抹${p.label}`} onClick={() => setMask(p.key)}><Brush />{state}</Button>;
                    })()}
                    {edge ? <button type="button" aria-label="断开连线" className="text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/port:opacity-100" onClick={() => s.disconnect(edge.id)}><X className="size-3.5" /></button>
                      : i >= 0 && n.refs.length > 1 && <button type="button" aria-label={`移除${rl}`} className="text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/port:opacity-100" onClick={() => s.removeRef(n.id, p.key)}><Trash2 className="size-3.5" /></button>}
                  </div>
                );
              })}
              {w.dynamic && !w.director && refGroups(w).map((g, gi) => {
                const have = n.refs.filter((k) => refType(w, k) === g.type).length;
                return have < g.max && <div key={g.type} className="relative flex h-8 items-center"><Handle node={n.id} port={gi ? "*" + g.type : "*"} side="in" type={g.type} /><Button size="xs" variant="ghost" className="mx-2 text-muted-foreground" onClick={() => { s.addRef(n.id, g.type); }}><Plus />添加{g.label} {have}/{g.max}</Button></div>;
              })}
            </div>
          )}
          {w.hasPrompt && (
            <div className="relative -mx-3 px-3">
              <span className="absolute top-4 left-0"><Handle node={n.id} port={PROMPT} side="in" type="text" /></span>
              {textEdge && (
                <div className="mb-1.5 flex items-start gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-xs">
                  <span className="min-w-0 flex-1"><span className="text-muted-foreground">来自「{textSrc?.title}」</span><span className="line-clamp-3 whitespace-pre-wrap">{upText || "还没有内容，先运行它"}</span></span>
                  <button type="button" aria-label="断开文字" className="text-muted-foreground hover:text-foreground" onClick={() => s.disconnect(textEdge.id)}><X className="size-3.5" /></button>
                </div>
              )}
            <PromptBox
              label="提示词" node={n.id} width={nodeW(n)} short={!!textEdge} value={n.prompt} onFocus={s.mark} onChange={(v) => s.patch(n.id, { prompt: v })}
              hint={textEdge ? "还想补充的话写这里（可不填）" : w.director ? "整片的画风、人物和氛围（可不填）" : w.promptRequired ? "必填：描述画面、动作和声音，用“图1”“音频1”指代上面的素材" : w.dynamic ? "描述镜头，用上面起的名字指代人物和场景" : w.promptDefault ? `不填就用默认：${w.promptDefault}` : w.inputs.length ? "想怎么改（可不填）" : "描述你想要的画面"}
            />
            </div>
          )}
          {w.help && <div className="space-y-0.5">{w.help.split(/(?<=。)/).map((l) => <Zh key={l} className="text-muted-foreground text-xs">{l}</Zh>)}</div>}
          {pads.length > 0 && <div data-canvas-no-zoom><PadControl node={n} options={pads} src={sourceOf(n.id, pads.find((o) => o.bg)?.bg ?? "")} onChange={putOpt} /></div>}
          {main.length > 0 && (
            <div className="space-y-2" data-canvas-no-zoom>
              {main.map((o) => {
                const v = optionValue(n, o);
                if (o.kind === "number") return (
                  <label key={o.key} title={o.note ?? undefined} className="grid grid-cols-[4rem_1fr_3rem] items-center gap-2 text-xs">
                    <span className="text-muted-foreground">{o.label}</span>
                    <input type="range" aria-label={o.label} min={o.min} max={o.max} step={o.step} value={v} className="slider w-full" style={{ "--v": `${((Number(v) - (o.min ?? 0)) / ((o.max ?? 1) - (o.min ?? 0))) * 100}%` } as React.CSSProperties} onPointerDown={s.mark} onChange={(e) => setOpt(o.key, e.target.value)} />
                    <span className="text-right tabular-nums">{v}{o.key === "seconds" && " 秒"}</span>
                  </label>
                );
                if (o.kind === "size") return <SizeControl key={o.key} option={o} value={v} onChange={(x) => putOpt(o.key, x)} onOpen={setDrop} />;
                if (o.kind === "text") return <input key={o.key} aria-label={o.label} placeholder={o.label} value={v} onFocus={s.mark} onChange={(e) => setOpt(o.key, e.target.value)} className="h-8 w-full cursor-text rounded-lg border border-input bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24" />;
                const ready = o.kind !== "place" || [o.bg, o.fg].every((k) => sourceOf(n.id, k ?? "")?.url);
                const text = o.kind === "search" ? `${poseParts(v).name} · ${poseParts(v).view}` : o.kind === "layout" ? (v && v !== "[]" ? `${(JSON.parse(v) as unknown[]).length} 个框` : "自动安排") : !ready ? "先连两张图" : v ? "已调整" : "默认居中靠下";
                return <Button key={o.key} size="sm" variant="outline" className="w-full justify-between" disabled={!ready || (o.kind === "search" && absent)} onClick={() => setEdit(o)}><span className="text-muted-foreground">{o.label}</span><span className="min-w-0 truncate">{text}</span></Button>;
              })}
              {camera && <Zh className="text-muted-foreground text-xs">{camera}</Zh>}
            </div>
          )}
          {picks.length > 0 && more && (
            <div className="grid grid-cols-3 gap-2">
              {picks.map((o) => (
                <div key={o.key} className="space-y-1">
                  <span className="text-muted-foreground text-xs">{o.label}</span>
                  <NodeSelect label={o.label} value={optionValue(n, o)} items={o.values.map((v) => ({ value: v, label: v }))} onChange={(v) => putOpt(o.key, v)} onOpen={setDrop} />
                </div>
              ))}
            </div>
          )}
          {bad && <p role="alert" className="flex items-start gap-1.5 text-destructive-foreground text-xs"><TriangleAlert className="mt-px size-3.5 shrink-0" /><span className="flex-1">{n.run.message}{n.run.message?.includes("公模库") && <button type="button" className="ml-1 underline underline-offset-2" onClick={() => s.set({ guide: true })}>看怎么同步</button>}</span></p>}
          <div className="flex items-center gap-2">
            {busy ? <Button variant="outline" className="flex-1" onClick={() => void s.cancel(n.id)}><Square />取消</Button>
              : w.missing && s.live && !absent ? <Button variant="outline" className="flex-1" onClick={() => s.set({ guide: true })}><TriangleAlert />{w.missing.models.length ? "缺模型，看怎么同步" : "缺节点，查看"}</Button>
              : <Button className="run-btn flex-1" disabled={w.status !== "ready" || absent} title={absent ? "当前实例里没有这条工作流" : !s.live ? "先连接实例" : undefined} onClick={() => void s.run(n.id)}>{r ? <RotateCcw /> : <Play />}{absent ? "当前实例没有这条" : r ? "重新生成" : "生成"}</Button>}
            {picks.length > 0 && <Button variant="outline" aria-pressed={more} onClick={() => setMore(!more)} aria-label="参数" className="max-w-32"><SlidersHorizontal /><span className="truncate text-xs">{picks.map((o) => optionValue(n, o)).slice(0, 2).join(" ")}</span></Button>}
          </div>
          {better && !hidden && (
            <div className="flex items-center text-xs">
              <button type="button" className="flex flex-1 items-center gap-1.5 rounded-md py-0.5 text-left text-muted-foreground hover:text-foreground" onClick={() => s.addWorkflow(better, { x: n.x + nodeW(n) + 80, y: n.y })}>效果不理想？试试「{better.name.replace("丨", " ")}」</button>
              <button type="button" aria-label="不再提示" title="不再提示" className="text-muted-foreground hover:text-foreground" onClick={() => { localStorage.setItem("pro.hide." + n.workflowId, "1"); setHidden(true); }}><X className="size-3.5" /></button>
            </div>
          )}
        </div>
      )}
      <Shield>
      {maskPort && maskSrc?.url && <MaskEditor node={n} port={maskPort.key} src={maskSrc} optional={maskPort.mask === "optional"} onClose={() => setMask(null)} />}
      {w && edit?.kind === "search" && <SearchPicker workflow={w} option={edit} value={optionValue(n, edit)} onSave={(v) => putOpt(edit.key, v)} onClose={() => setEdit(null)} />}
      {edit?.kind === "layout" && <LayoutEditor value={optionValue(n, edit)} size={n.options.size} onSave={(v) => putOpt(edit.key, v)} onClose={() => setEdit(null)} />}
      {edit?.kind === "place" && sourceOf(n.id, edit.bg!)?.url && sourceOf(n.id, edit.fg!)?.url && <PlaceEditor value={optionValue(n, edit)} bg={sourceOf(n.id, edit.bg!)!} fg={sourceOf(n.id, edit.fg!)!} onSave={(v) => putOpt(edit.key, v)} onClose={() => setEdit(null)} />}
      </Shield>
      {!n.collapsed && <>
        <span aria-hidden title="拖动改宽度" data-resize="x" className="absolute inset-y-10 -right-1 w-2 cursor-ew-resize" onPointerDown={(e) => onResize(e, n.id)} onMouseDown={(e) => e.preventDefault()} />
        <span aria-hidden title="拖动改大小，双击恢复" data-resize="xy" className="resize-grip absolute right-0 bottom-0 z-10 size-5 cursor-nwse-resize opacity-0 transition-opacity group-hover/node:opacity-100" onPointerDown={(e) => onResize(e, n.id)} onMouseDown={(e) => e.preventDefault()} onDoubleClick={() => { s.mark(); s.patch(n.id, { w: undefined, h: undefined }); }} />
      </>}
    </div>
  );
});

/** 高度只看节点宽度：默认三行，拉得越宽显示越多，放不下的用省略号 */
function PromptBox({ label, node, width, short, value, hint, onFocus, onChange }: { label: string; node: string; width: number; short: boolean; value: string; hint: string; onFocus: () => void; onChange: (v: string) => void }) {
  const base = short ? 2 : 3, lines = base + Math.max(0, Math.floor((width - 340) / 22));
  return (
    <div className="group/prompt relative rounded-lg border border-input bg-background text-sm/5 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24" style={{ minHeight: base * 20 + 18 }}>
      {!value && <div aria-hidden className="pointer-events-none overflow-hidden whitespace-pre-line px-3 py-2 text-muted-foreground" style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: lines, paddingBottom: 0, marginBottom: 8 }}>{hint.replace(/\n\s*\n+/g, "\n")}</div>}
      <textarea data-canvas-no-zoom aria-label={label} aria-description={hint} value={value} onFocus={onFocus} onChange={(e) => onChange(e.target.value)} style={{ maxHeight: value ? lines * 20 + 16 : undefined, minHeight: base * 20 + 16 }} className={cn("block w-full cursor-text resize-none bg-transparent py-2 pr-8 pl-3 outline-none", value ? "field-sizing-content" : "absolute inset-0 h-full overflow-hidden")} />
      <OptimizeButton node={node} />
    </div>
  );
}
function Thumb({ r, type }: { r?: Result; type: MediaType }) {
  const url = assetUrl(r?.url ?? null);
  if (!r || !url || r.type === "audio") return <span className={cn("grid size-7 shrink-0 place-items-center rounded-md", r ? "bg-muted" : "border border-dashed")}><MediaIcon type={type} className="text-muted-foreground" /></span>;
  return r.type === "video" && !r.demo ? <video src={url} muted className="size-7 shrink-0 rounded-md object-cover" /> : <img src={url} alt="" draggable={false} className="size-7 shrink-0 rounded-md object-cover" />;
}
export function Media({ r, fit, loop }: { r: Result; fit?: boolean; loop?: boolean }) {
  const url = assetUrl(r.url);
  if (r.type === "text" && r.text) return <div className={cn("select-text overflow-y-auto whitespace-pre-wrap p-3 text-sm", fit && "absolute inset-0", "cursor-text")} data-canvas-no-zoom>{r.text}</div>;
  const cls = fit ? "absolute inset-0 size-full object-contain" : "block max-h-80 w-full object-contain";
  if (!url) return <div className="grid h-full min-h-16 place-items-center text-muted-foreground"><MediaIcon type={r.type} className="size-7" /></div>;
  if (r.type === "audio") return <div className="grid h-full place-items-center p-3"><audio src={url} controls className="w-full" data-canvas-no-zoom /></div>;
  if (r.type === "video" && !r.demo) return <video src={url} controls loop={loop} className={cls} data-canvas-no-zoom />;
  return <><img src={url} alt={r.label} draggable={false} className={cls} />{r.type === "video" && <Film className="absolute inset-0 m-auto size-9 text-neutral-900/50" />}</>;
}
