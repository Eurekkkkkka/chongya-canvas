// 导演台的分镜：选模式，片条按时长分段，下面逐个镜头接素材、写内容、调秒数
import { useState } from "react";
import { AudioLines, ChevronDown, ChevronUp, Film, ImageIcon, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Zh } from "@/components/zh";
import { NodeSelect } from "@/canvas/editors";
import { assetUrl, type MediaType, type Workflow } from "@/lib/api";
import { OptimizeButton } from "@/canvas/optimize";
import { modeOf, SHOT_MAX_CHARS, shotSeconds, shotText, SLOT_NAME, slotsOf, totalSeconds, type Slot } from "@/lib/shots";
import { currentResult, useStore, type NodeData, useStatic } from "@/lib/store";
import { cn } from "@/lib/utils";

const ICON = { image: ImageIcon, video: Film, audio: AudioLines, text: ImageIcon } as const;

function Pic({ url, type, big, title }: { url: string | null; type: MediaType; big?: boolean; title?: string }) {
  const I = ICON[type];
  return (
    <span title={title} className={cn("relative grid shrink-0 place-items-center overflow-hidden text-muted-foreground", big ? "size-14 rounded-lg" : "size-7 rounded-md", url && type !== "audio" ? "bg-muted" : "border border-dashed")}>
      {url && type === "image" ? <img src={url} alt="" draggable={false} className="size-full object-cover" /> : url && type === "video" ? <video src={url} muted className="size-full object-cover" /> : <I className="size-4" />}
    </span>
  );
}

export function Director({ node: n, w, onOpen, handle, addHandle }: { node: NodeData; w: Workflow; onOpen: (o: boolean) => void; handle: (port: string, type: MediaType) => React.ReactNode; addHandle: React.ReactNode }) {
  const s = useStatic();
  const [hot, setHot] = useState<string | null>(null);
  const d = w.director!, m = modeOf(n, d);
  const total = totalSeconds(n, d), over = total > d.maxTotal;
  const at = (port: string) => {
    const edge = s.edges.find((e) => e.to === n.id && e.port === port), src = s.nodes.find((x) => x.id === edge?.from);
    return { edge, src, url: assetUrl(currentResult(src)?.url ?? null) };
  };
  const shots = n.refs.map((key) => ({ key, slots: slotsOf(m, key).map((x) => ({ ...x, ...at(x.port) })), text: shotText(n, key), sec: shotSeconds(n, key, d) }));
  const put = (k: string, v: string) => s.patch(n.id, { options: { ...n.options, [k]: v } });
  const move = (i: number, by: number) => {
    const l = [...n.refs];
    [l[i], l[i + by]] = [l[i + by], l[i]];
    s.mark();
    s.patch(n.id, { refs: l });
  };
  const area = (key: string) => document.querySelector<HTMLTextAreaElement>(`[data-shot="${n.id}-${key}"] textarea`);
  // 点“图1”把它写进内容里光标的位置
  const insert = (key: string, word: string) => {
    const el = area(key), t = shotText(n, key), p = el && document.activeElement === el ? el.selectionStart : t.length;
    s.mark();
    put(`shot.${key}.text`, t.slice(0, p) + word + t.slice(p));
    el?.focus({ preventScroll: true });
  };
  type Full = Slot & ReturnType<typeof at>;
  const drop = (x: Full, what: string, cls: string) => x.edge && <button type="button" aria-label={`断开${what}`} className={cls} onClick={() => s.disconnect(x.edge!.id)}><X className="size-3" /></button>;

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-[2rem_1fr] items-center gap-2 text-xs" data-canvas-no-zoom>
        <span className="text-muted-foreground">模式</span>
        <NodeSelect label="模式" value={m.key} items={(d.modes ?? [m]).map((x) => ({ value: x.key, label: x.missing ? `${x.label}（用不了）` : x.label }))} onChange={(v) => s.setMode(n.id, v)} onOpen={onOpen} />
      </div>
      {m.missing ? <p role="alert" className="flex items-start gap-1.5 text-warning-foreground text-xs"><TriangleAlert className="mt-px size-3.5 shrink-0" />这台实例上用不了：{m.missing}</p> : m.hint && <Zh className="text-muted-foreground text-xs">{m.hint}</Zh>}
      <div className="flex items-baseline justify-between text-xs"><span className="text-muted-foreground">{shots.length} 个镜头</span><span className={cn("tabular-nums", over ? "text-destructive-foreground" : "text-muted-foreground")}>{over ? `共 ${total} 秒，最长 ${d.maxTotal} 秒` : `共 ${total} 秒`}</span></div>
      <div className="film" role="group" aria-label="片条">
        {shots.map((x, i) => {
          const pic = x.slots.find((y) => y.type === "image" && y.url)?.url;
          return (
            <button key={x.key} type="button" aria-label={`镜头 ${i + 1}，${x.sec} 秒`} title={x.text || "还没写内容"} data-hot={hot === x.key || undefined} style={{ flexGrow: x.sec }} onClick={() => area(x.key)?.focus({ preventScroll: true })}>
              {pic && <img src={pic} alt="" draggable={false} />}
              <span className="tabular-nums">{i + 1}</span>
            </button>
          );
        })}
      </div>
      <div className="-mx-3">
        {shots.map((x, i) => {
          const frames = x.slots.filter((y) => y.kind === "start" || y.kind === "end");
          const rows = (["images", "videos", "audios"] as const).flatMap((kind) => {
            const l = x.slots.filter((y) => y.kind === kind), on = l.filter((y) => y.edge), free = l.find((y) => !y.edge);
            const name = m.key === "ads2v" ? "植入视频" : SLOT_NAME[kind];
            return [...on.map((y, k) => ({ ...y, word: m.key === "ads2v" ? null : `${name}${k + 1}`, text: m.key === "ads2v" ? name : `${name}${k + 1}`, add: "" })), ...(free ? [{ ...free, word: null, text: "", add: m.key === "ads2v" ? "接植入视频" : `${kind === "images" ? "参考图" : kind === "videos" ? "参考视频" : "参考音频"} ${on.length}/${l.length}` }] : [])];
          });
          return (
            <div key={x.key} data-shot={`${n.id}-${x.key}`} className="shot group/shot relative space-y-1.5 px-3 py-2" onFocus={() => setHot(x.key)} onBlur={() => setHot(null)}>
              <div className="flex h-6 items-center text-xs">
                <span className="flex-1 font-medium">镜头 {i + 1}</span>
                <span className="flex opacity-0 focus-within:opacity-100 group-hover/shot:opacity-100">
                  <Button size="icon-xs" variant="ghost" aria-label={`镜头 ${i + 1} 上移`} disabled={!i} onClick={() => move(i, -1)}><ChevronUp /></Button>
                  <Button size="icon-xs" variant="ghost" aria-label={`镜头 ${i + 1} 下移`} disabled={i === shots.length - 1} onClick={() => move(i, 1)}><ChevronDown /></Button>
                  <Button size="icon-xs" variant="ghost" aria-label={`删除镜头 ${i + 1}`} disabled={shots.length === 1} onClick={() => s.removeRef(n.id, x.key)}><Trash2 /></Button>
                </span>
              </div>
              {rows.length > 0 && (
                <div className="-mx-3">
                  {rows.map((y) => (
                    <div key={y.port} className="group/slot relative flex h-9 items-center gap-2 px-3 text-xs">
                      {handle(y.port, y.type)}
                      <Pic url={y.url} type={y.type} />
                      {y.word ? <button type="button" title="点一下写进内容" className="rounded-md bg-muted px-1.5 py-0.5 font-medium hover:bg-accent" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(x.key, y.word!)}>{y.word}</button> : <span className="text-muted-foreground">{y.text || y.add}</span>}
                      <span className="min-w-0 flex-1 truncate text-right text-foreground/80">{y.src?.title}</span>
                      {drop(y, `镜头 ${i + 1} ${y.text}`, "text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/slot:opacity-100")}
                    </div>
                  ))}
                </div>
              )}
              <div className="flex gap-2.5">
                {frames.map((y) => (
                  <div key={y.port} className={cn("relative w-14 shrink-0 space-y-0.5 text-center", y.kind === "end" && "order-last")}>
                    {/* 首帧的圆点在左边；尾帧的也放左边，错开一行 */}
                    <span className="absolute -left-3" style={{ top: y.kind === "end" ? undefined : 28 }}>{y.kind === "start" && handle(y.port, "image")}</span>
                    <Pic big url={y.url} type="image" title={y.src ? `来自「${y.src.title}」` : "把图片连到左边的圆点"} />
                    <span className="block text-[11px] text-muted-foreground leading-4">{y.kind === "end" ? "尾帧" : "首帧"}{!y.edge && m[y.kind as "start" | "end"] === "optional" && "·可选"}</span>
                    {drop(y, `镜头 ${i + 1} 的${y.kind === "end" ? "尾帧" : "首帧"}`, "absolute top-0 right-0 rounded bg-background/85 p-0.5 opacity-0 focus-visible:opacity-100 group-hover/shot:opacity-100")}
                  </div>
                ))}
                <div className="group/prompt relative min-w-0 flex-1">
                  <textarea
                    data-canvas-no-zoom aria-label={`镜头 ${i + 1} 内容`} placeholder="谁在哪里、做什么、镜头怎么动" maxLength={SHOT_MAX_CHARS} value={x.text} onFocus={s.mark} onChange={(e) => put(`shot.${x.key}.text`, e.target.value)}
                    className="field-sizing-content block max-h-40 min-h-18 w-full min-w-0 cursor-text resize-none rounded-lg border border-input bg-background py-1.5 pr-7 pl-2.5 text-sm/5 outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24"
                  />
                  <OptimizeButton node={n.id} shot={x.key} />
                </div>
              </div>
              {m.end && frames.filter((y) => y.kind === "end").map((y) => <div key={y.port} className="relative -mx-3 flex h-6 items-center px-3 text-muted-foreground text-xs">{handle(y.port, "image")}尾帧{y.src ? `：${y.src.title}` : "接这里"}</div>)}
              <label data-canvas-no-zoom className="grid grid-cols-[2rem_1fr_2.75rem] items-center gap-2 text-xs">
                <span className="text-muted-foreground">时长</span>
                <input type="range" aria-label={`镜头 ${i + 1} 时长`} min={1} max={d.maxSeconds} step={1} value={x.sec} className="slider w-full" style={{ "--v": `${((x.sec - 1) / (d.maxSeconds - 1)) * 100}%` } as React.CSSProperties} onPointerDown={s.mark} onChange={(e) => put(`shot.${x.key}.sec`, e.target.value)} />
                <span className="text-right tabular-nums">{x.sec} 秒</span>
              </label>
            </div>
          );
        })}
        {w.dynamic && n.refs.length < w.dynamic.max && <div className="relative flex h-9 items-center">{(m.start || m.images > 0) && addHandle}<Button size="xs" variant="ghost" className="mx-2 text-muted-foreground" onClick={() => { s.addRef(n.id); }}><Plus />添加镜头 {n.refs.length}/{w.dynamic.max}</Button></div>}
      </div>
      {shots.length > 1 && <Zh className="text-muted-foreground text-xs">{m.source ? "按顺序切源视频，接成一条片" : "按顺序接成一条片"}</Zh>}
    </div>
  );
}
