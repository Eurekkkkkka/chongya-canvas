// 需要专门操作的参数：涂抹、摆放主体、排版、挑姿势
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Zh } from "@/components/zh";
import { Brush, Eraser, Plus, Search, Trash2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { calcSize, matchSize, padSize, parseSize, RATIOS, TIERS, tiersFor } from "@/lib/size";
import { api, assetUrl, type Workflow, type WorkflowOption } from "@/lib/api";
import { currentResult, optionValue, imageSize, parsePlace, placeRect, useStore, type Box, type NodeData, type Place, type Result } from "@/lib/store";
import { cn } from "@/lib/utils";

const FIT = "mx-auto max-h-[62vh] max-w-full select-none";
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
/** 拖动：pointer capture 保证拖出边界也不断 */
function drag(e: React.PointerEvent, move: (e: PointerEvent) => void, up?: () => void) {
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  const end = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", end); el.removeEventListener("pointercancel", end); up?.(); };
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
}

const INK = "rgb(255 45 85)";
/** 弹窗在节点里打开，React 事件会冒泡到画布，这里拦住 */
const stop = (e: React.SyntheticEvent) => e.stopPropagation();
export const Shield = ({ children }: { children: React.ReactNode }) => <div className="contents" onPointerDown={stop} onMouseDown={stop} onDoubleClick={stop} onContextMenu={stop} onWheel={stop} onKeyDown={stop} onDrop={stop} onPaste={stop}>{children}</div>;
type Stroke = { erase: boolean; size: number; pts: { x: number; y: number }[] };
export function MaskEditor({ node, port, src, optional, onClose }: { node: NodeData; port: string; src: Result; optional: boolean; onClose: () => void }) {
  const patch = useStore((s) => s.patch), mark = useStore((s) => s.mark);
  const canvas = useRef<HTMLCanvasElement>(null);
  const old = node.masks?.[port]?.src === src.id ? node.masks[port].asset : null;
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [base, setBase] = useState<HTMLImageElement | null>(null);
  const [brush, setBrush] = useState(5); // 占短边的百分比
  const [erase, setErase] = useState(false);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; d: number } | null>(null);

  useEffect(() => {
    let on = true;
    imageSize(src.url).then((z) => {
      const k = Math.min(1, 2048 / Math.max(z.w, z.h));
      if (on) setSize({ w: Math.max(1, Math.round(z.w * k)), h: Math.max(1, Math.round(z.h * k)) });
    }, () => on && setError("图片打不开"));
    if (old) {
      const i = new Image();
      i.crossOrigin = "anonymous";
      i.onload = () => on && setBase(i);
      i.src = assetUrl(old)!;
    }
    return () => { on = false; };
  }, [src.url, old]);

  const paint = useCallback((c: CanvasRenderingContext2D, list: Stroke[]) => {
    c.clearRect(0, 0, c.canvas.width, c.canvas.height);
    if (base) {
      // 存的是黑白图，转成透明底
      c.drawImage(base, 0, 0, c.canvas.width, c.canvas.height);
      const d = c.getImageData(0, 0, c.canvas.width, c.canvas.height);
      for (let i = 0; i < d.data.length; i += 4) { const v = d.data[i]; d.data[i] = 255; d.data[i + 1] = 45; d.data[i + 2] = 85; d.data[i + 3] = v; }
      c.putImageData(d, 0, 0);
    }
    for (const s of list) {
      c.globalCompositeOperation = s.erase ? "destination-out" : "source-over";
      c.strokeStyle = c.fillStyle = INK;
      c.lineWidth = s.size;
      c.lineCap = c.lineJoin = "round";
      c.beginPath();
      if (s.pts.length === 1) { c.arc(s.pts[0].x, s.pts[0].y, s.size / 2, 0, Math.PI * 2); c.fill(); continue; }
      s.pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
      c.stroke();
    }
    c.globalCompositeOperation = "source-over";
  }, [base]);
  useEffect(() => {
    const c = canvas.current?.getContext("2d", { willReadFrequently: true });
    if (c && size) paint(c, strokes);
  }, [size, strokes, paint]);

  const px = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * size!.w, y: ((e.clientY - r.top) / r.height) * size!.h };
  };
  const width = size ? Math.max(2, (Math.min(size.w, size.h) * brush) / 100) : 1;
  const start = (e: React.PointerEvent) => {
    if (e.button > 0 || !size) return;
    const s: Stroke = { erase, size: width, pts: [px(e)] };
    const list = [...strokes, s];
    setStrokes(list);
    const c = canvas.current!.getContext("2d")!;
    drag(e, (m) => {
      // 边画边补最后一段，不整张重画
      const a = s.pts[s.pts.length - 1], b = px(m);
      s.pts.push(b);
      c.globalCompositeOperation = s.erase ? "destination-out" : "source-over";
      c.strokeStyle = INK; c.lineWidth = s.size; c.lineCap = "round";
      c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
      c.globalCompositeOperation = "source-over";
    });
  };
  const hover = (e: React.PointerEvent) => {
    if (!size) return;
    const r = canvas.current!.getBoundingClientRect(), w = canvas.current!.parentElement!.getBoundingClientRect();
    setTip({ x: e.clientX - w.left, y: e.clientY - w.top, d: (width / size.w) * r.width });
  };
  const clear = () => { setBase(null); setStrokes([]); };
  const store = (m: { asset: string; src: string } | null) => {
    mark();
    const next = { ...node.masks };
    if (m) next[port] = m; else delete next[port];
    patch(node.id, { masks: next });
    onClose();
  };
  const save = async () => {
    const z = size!, o = document.createElement("canvas");
    o.width = z.w; o.height = z.h;
    const c = o.getContext("2d", { willReadFrequently: true })!;
    paint(c, strokes);
    const d = c.getImageData(0, 0, z.w, z.h);
    let any = false;
    for (let i = 0; i < d.data.length; i += 4) { const v = d.data[i + 3]; any ||= v > 127; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
    if (!any) return optional ? store(null) : setError("先涂出要处理的区域");
    setBusy(true);
    setError(null);
    try {
      c.putImageData(d, 0, 0);
      const b = await new Promise<Blob | null>((ok) => o.toBlob(ok, "image/png"));
      store({ asset: (await api.upload(b!)).name, src: src.id });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogPopup className="max-w-5xl" onKeyDown={(e) => { if (e.key === "z" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setStrokes((l) => l.slice(0, -1)); } }}>
        <DialogHeader>
          <DialogTitle>涂抹区域</DialogTitle>
          <DialogDescription>{optional ? "涂住要处理的地方；不涂就整张处理。" : "涂住要处理的地方，没涂到的保持原样。"}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-wrap items-center gap-2 pb-3">
            <Button size="sm" variant={erase ? "ghost" : "secondary"} aria-pressed={!erase} onClick={() => setErase(false)}><Brush />画笔</Button>
            <Button size="sm" variant={erase ? "secondary" : "ghost"} aria-pressed={erase} onClick={() => setErase(true)}><Eraser />橡皮</Button>
            <label className="flex items-center gap-2 px-2 text-muted-foreground text-xs">粗细<input type="range" min={1} max={30} value={brush} aria-label="笔刷粗细" className="slider w-36" style={{ "--v": `${((brush - 1) / 29) * 100}%` } as React.CSSProperties} onChange={(e) => setBrush(+e.target.value)} /></label>
            <span className="flex-1" />
            <Button size="sm" variant="ghost" disabled={!strokes.length} onClick={() => setStrokes((l) => l.slice(0, -1))}><Undo2 />撤销</Button>
            <Button size="sm" variant="ghost" disabled={!strokes.length && !base} onClick={clear}><Trash2 />清空</Button>
          </div>
          <div className="grid place-items-center overflow-hidden rounded-xl bg-muted">
            {size && (
              <div className="relative" style={{ lineHeight: 0 }}>
                <img src={assetUrl(src.url)!} alt="" draggable={false} className={FIT} />
                <canvas ref={canvas} data-mask-canvas width={size.w} height={size.h} aria-label="涂抹画布" className="absolute inset-0 size-full cursor-none touch-none opacity-60" onPointerDown={start} onPointerMove={hover} onPointerLeave={() => setTip(null)} />
                {tip && <span aria-hidden className="pointer-events-none absolute rounded-full border border-white shadow-[0_0_0_1px_rgb(0_0_0/.6)]" style={{ width: tip.d, height: tip.d, left: tip.x - tip.d / 2, top: tip.y - tip.d / 2 }} />}
              </div>
            )}
          </div>
          {error && <Zh role="alert" className="pt-2 text-destructive-foreground text-sm">{error}</Zh>}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button loading={busy} disabled={!size} onClick={() => void save()}>完成</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function PlaceEditor({ value, bg, fg, onSave, onClose }: { value: string; bg: Result; fg: Result; onSave: (v: string) => void; onClose: () => void }) {
  const [p, setP] = useState<Place>(() => parsePlace(value));
  const [z, setZ] = useState<{ b: { w: number; h: number }; f: { w: number; h: number } } | null>(null);
  const [error, setError] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let on = true;
    Promise.all([imageSize(bg.url), imageSize(fg.url)]).then(([b, f]) => on && setZ({ b, f }), () => on && setError(true));
    return () => { on = false; };
  }, [bg.url, fg.url]);
  const r = z && placeRect(p, z.b, z.f);
  const unit = () => box.current!.getBoundingClientRect();
  const move = (e: React.PointerEvent) => {
    const s = { x: e.clientX, y: e.clientY }, o = r!, u = unit();
    drag(e, (m) => {
      const x = clamp(o.x + (m.clientX - s.x) / u.width, 0, 1 - o.w), y = clamp(o.y + (m.clientY - s.y) / u.height, 0, 1 - o.h);
      setP((q) => ({ ...q, cx: x + o.w / 2, by: y + o.h }));
    });
  };
  const scale = (e: React.PointerEvent) => {
    e.stopPropagation();
    const s = e.clientY, o = r!, u = unit();
    drag(e, (m) => setP((q) => ({ ...q, s: clamp(o.h - (m.clientY - s) / u.height, 0.05, 1) })));
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-5xl">
        <DialogHeader><DialogTitle>主体放在哪</DialogTitle><DialogDescription>拖动主体换位置，拖右上角的圆点改大小。主体的底色会在生成时自动去掉。</DialogDescription></DialogHeader>
        <DialogPanel>
          {error && <Zh role="alert" className="text-destructive-foreground text-sm">图片打不开</Zh>}
          <div className="grid place-items-center overflow-hidden rounded-xl bg-muted">
            <div ref={box} className="relative" style={{ lineHeight: 0 }}>
              <img src={assetUrl(bg.url)!} alt="背景" draggable={false} className={FIT} />
              {r && (
                <div data-place className="absolute cursor-move touch-none border-2 border-primary border-dashed" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }} onPointerDown={move}>
                  <img src={assetUrl(fg.url)!} alt="主体" draggable={false} className="size-full opacity-85" />
                  <span data-place-scale className="absolute -top-2.5 -right-2.5 size-5 cursor-nesw-resize touch-none rounded-full border-2 border-background bg-primary" onPointerDown={scale} />
                </div>
              )}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button disabled={!r} onClick={() => { onSave(JSON.stringify(p)); onClose(); }}>完成</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const ratio = (size?: string) => { const m = /(\d+)[x:](\d+)/.exec(size ?? ""); return m ? +m[1] / +m[2] : 9 / 16; };
export function LayoutEditor({ value, size, onSave, onClose }: { value: string; size?: string; onSave: (v: string) => void; onClose: () => void }) {
  const [list, setList] = useState<Box[]>(() => { try { return JSON.parse(value || "[]") as Box[]; } catch { return []; } });
  const [at, setAt] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const set = (i: number, p: Partial<Box>) => setList((l) => l.map((b, k) => (k === i ? { ...b, ...p } : b)));
  const pos = (e: { clientX: number; clientY: number }) => { const u = box.current!.getBoundingClientRect(); return { x: clamp((e.clientX - u.left) / u.width, 0, 1), y: clamp((e.clientY - u.top) / u.height, 0, 1) }; };
  const draw = (e: React.PointerEvent) => {
    if (e.button > 0 || list.length >= 20) return;
    const a = pos(e), i = list.length;
    let b: Box = { x: a.x, y: a.y, w: 0, h: 0, type: "obj", text: "", desc: "" };
    setList([...list, b]);
    setAt(i);
    drag(e, (m) => {
      const c = pos(m);
      b = { ...b, x: Math.min(a.x, c.x), y: Math.min(a.y, c.y), w: Math.abs(c.x - a.x), h: Math.abs(c.y - a.y) };
      set(i, b);
    }, () => { if (b.w < 0.03 || b.h < 0.02) { setList((l) => l.filter((_, k) => k !== i)); setAt(null); } });
  };
  const grab = (e: React.PointerEvent, i: number, corner: boolean) => {
    e.stopPropagation();
    setAt(i);
    const a = pos(e), o = list[i];
    drag(e, (m) => {
      const c = pos(m), dx = c.x - a.x, dy = c.y - a.y;
      set(i, corner ? { w: clamp(o.w + dx, 0.03, 1 - o.x), h: clamp(o.h + dy, 0.02, 1 - o.y) } : { x: clamp(o.x + dx, 0, 1 - o.w), y: clamp(o.y + dy, 0, 1 - o.h) });
    });
  };
  const bad = list.some((b) => !(b.type === "text" ? b.text : b.desc).trim());
  const k = ratio(size);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-4xl">
        <DialogHeader><DialogTitle>排版</DialogTitle><DialogDescription>在左边拖出框，说明每个框里放什么。不画框就由模型自己安排。</DialogDescription></DialogHeader>
        <DialogPanel>
          <div className="grid gap-4 sm:grid-cols-[auto_1fr]">
            <div ref={box} data-layout className="canvas-dots relative touch-none select-none overflow-hidden rounded-lg border bg-muted" style={{ aspectRatio: String(k), height: k >= 1 ? undefined : "56vh", width: k >= 1 ? "min(46vw,440px)" : undefined, cursor: "crosshair" }} onPointerDown={draw}>
              {list.map((b, i) => (
                <div key={i} className={cn("absolute cursor-move overflow-hidden rounded border-2 bg-background/75 p-1 text-xs", at === i ? "border-primary" : "border-muted-foreground/60")} style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` }} onPointerDown={(e) => grab(e, i, false)}>
                  {i + 1}. {b.type === "text" ? `“${b.text}”` : b.desc}
                  <span className="absolute right-0 bottom-0 size-3 cursor-nwse-resize bg-primary" onPointerDown={(e) => grab(e, i, true)} />
                </div>
              ))}
              {!list.length && <div className="pointer-events-none absolute inset-0 grid place-items-center text-muted-foreground text-sm"><span className="flex items-center gap-1"><Plus className="size-4" />拖出一个框</span></div>}
            </div>
            <div className="max-h-[56vh] space-y-2 overflow-y-auto">
              {list.map((b, i) => (
                <div key={i} className={cn("space-y-2 rounded-lg border p-2", at === i && "border-primary")} onFocus={() => setAt(i)}>
                  <div className="flex items-center gap-1">
                    <span className="flex-1 text-sm">框 {i + 1}</span>
                    <Button size="xs" variant={b.type === "obj" ? "secondary" : "ghost"} aria-pressed={b.type === "obj"} onClick={() => set(i, { type: "obj" })}>画面</Button>
                    <Button size="xs" variant={b.type === "text" ? "secondary" : "ghost"} aria-pressed={b.type === "text"} onClick={() => set(i, { type: "text" })}>文字</Button>
                    <Button size="icon-xs" variant="ghost" aria-label={`删除框 ${i + 1}`} onClick={() => { setList(list.filter((_, x) => x !== i)); setAt(null); }}><Trash2 /></Button>
                  </div>
                  {b.type === "text" && <Input size="sm" aria-label={`框 ${i + 1} 文字`} placeholder="要写的字" maxLength={200} value={b.text} onChange={(e) => set(i, { text: e.target.value })} />}
                  <Input size="sm" aria-label={`框 ${i + 1} 说明`} placeholder={b.type === "text" ? "字体、颜色（可不填）" : "这里画什么"} maxLength={400} value={b.desc} onChange={(e) => set(i, { desc: e.target.value })} />
                </div>
              ))}
              {list.length > 0 && bad && <Zh className="text-muted-foreground text-xs">还有空的框，填上内容或删掉它。</Zh>}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button disabled={bad} onClick={() => { onSave(JSON.stringify(list)); onClose(); }}>完成</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** "[标准全身] 站姿 / P017 站立・回眸顾盼 / 正面" → 分类、名称、视角 */
export const poseParts = (v: string) => { const [a, b, c] = v.replace(/^\[.*?\]\s*/, "").split(" / "); return { group: a ?? "", name: (b ?? v).replace(/^P\d+\s*/, ""), view: c ?? "" }; };
export function SearchPicker({ workflow, option, value, onSave, onClose }: { workflow: Workflow; option: WorkflowOption; value: string; onSave: (v: string) => void; onClose: () => void }) {
  const [all, setAll] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const now = poseParts(value);
  const [group, setGroup] = useState(now.group);
  const [view, setView] = useState(now.view || "正面");
  useEffect(() => { api.values(workflow.id, option.key).then(setAll, (e) => setError((e as Error).message)); }, [workflow.id, option.key]);
  const items = useMemo(() => (all ?? []).map((v) => ({ v, ...poseParts(v) })), [all]);
  const groups = [...new Set(items.map((i) => i.group))], views = [...new Set(items.map((i) => i.view))];
  const hit = items.filter((i) => i.view === view && (q.trim() ? i.v.includes(q.trim()) : i.group === group));
  const chip = (on: boolean) => cn("rounded-md px-2 py-1 text-xs", on ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader><DialogTitle>选{option.label}</DialogTitle></DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <div className="relative"><Search className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-4 -translate-y-1/2 text-muted-foreground" /><Input aria-label="搜索姿势" placeholder={all ? `搜索 ${all.length} 个` : "读取中…"} className="[&_input]:ps-8" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            <div className="flex flex-wrap gap-1">{groups.map((g) => <button key={g} type="button" aria-pressed={g === group && !q} className={chip(g === group && !q)} onClick={() => { setGroup(g); setQ(""); }}>{g}</button>)}</div>
            <div className="flex flex-wrap items-center gap-1"><span className="pr-1 text-muted-foreground text-xs">视角</span>{views.map((v) => <button key={v} type="button" aria-pressed={v === view} className={chip(v === view)} onClick={() => setView(v)}>{v}</button>)}</div>
            <div className="grid max-h-[44vh] grid-cols-2 gap-1 overflow-y-auto">
              {hit.map((i) => <button key={i.v} type="button" data-pose className={cn("rounded-lg border px-3 py-2 text-left text-sm hover:bg-accent", i.v === value && "border-primary")} onClick={() => { onSave(i.v); onClose(); }}>{i.name}</button>)}
            </div>
            {error && <Zh role="alert" className="text-destructive-foreground text-sm">{error}</Zh>}
            {all && !hit.length && <Zh className="text-muted-foreground text-sm">没有匹配的姿势</Zh>}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** 拍摄角度的大白话 */
export function cameraText(o: Record<string, string>) {
  const h = +o.horizontal_angle, v = +o.vertical_angle, z = +o.zoom;
  const side = ["正面", "右前方", "右侧", "右后方", "背面", "左后方", "左侧", "左前方"][Math.round((((h % 360) + 360) % 360) / 45) % 8];
  return `${side} · ${v < -15 ? "仰拍" : v < 15 ? "平视" : v < 45 ? "微俯" : "高俯拍"} · ${z < 2 ? "全景" : z < 6 ? "中景" : "近景"}`;
}
export const sourceOf = (id: string, port: string) => {
  const s = useStore.getState(), e = s.edges.find((x) => x.to === id && x.port === port);
  return currentResult(s.nodes.find((x) => x.id === e?.from));
};

/** 下拉放进节点里，画布拖动缩放时跟着走 */
export function NodeSelect({ label, value, items, onChange, onOpen }: { label: string; value: string; items: { value: string; label: string }[]; onChange: (v: string) => void; onOpen: (o: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const toggle = (o: boolean) => { setOpen(o); onOpen(o); };
  useEffect(() => {
    if (!open) return;
    // 画布会拦掉普通点击：在外面点一下就收起，拖动画布不收
    let at: { x: number; y: number } | null = null;
    const dn = (e: PointerEvent) => { at = box.current?.contains(e.target as Node) ? null : { x: e.clientX, y: e.clientY }; };
    const up = (e: PointerEvent) => { if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) < 5) { setOpen(false); onOpen(false); } at = null; };
    window.addEventListener("pointerdown", dn, true);
    window.addEventListener("pointerup", up, true);
    return () => { window.removeEventListener("pointerdown", dn, true); window.removeEventListener("pointerup", up, true); };
  }, [open, onOpen]);
  return (
    <div ref={box} className="relative min-w-0">
      <Select modal={false} items={items} value={value} onValueChange={(v) => onChange(String(v))} open={open} onOpenChange={toggle}>
        <SelectTrigger size="sm" aria-label={label} className="w-full min-w-0"><SelectValue /></SelectTrigger>
        <SelectPopup className="w-max min-w-full whitespace-nowrap" alignItemWithTrigger={false} portalProps={{ container: box }}>{items.map((i) => <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>)}</SelectPopup>
      </Select>
    </div>
  );
}
/** 数字框：打完字再取整，不在输入时打断 */
export function Num({ label, value, min, max, step, onChange }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    const v = Number(text);
    if (text !== null && text.trim() && Number.isFinite(v)) { const r = clamp(Math.round(v / step) * step, min, max); if (r !== value) onChange(r); }
    setText(null);
  };
  return <input aria-label={label} inputMode="numeric" value={text ?? String(value)} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") { commit(); e.currentTarget.blur(); } }} className="h-8 w-full min-w-0 cursor-text rounded-lg border border-input bg-background px-2 text-center text-sm tabular-nums outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24" />;
}
export function SizeControl({ option: o, value, onChange, onOpen }: { option: WorkflowOption; value: string; onChange: (v: string) => void; onOpen: (o: boolean) => void }) {
  const step = o.step ?? 8, max = o.max ?? 4096, z = parseSize(value) ?? parseSize(o.values[0]) ?? { w: 1024, h: 1024 };
  const m = matchSize(z, step, max);
  // 换比例时保持清晰度（没有档位就保持面积）；换清晰度时保持比例
  const put = (r: string, t: string) => { const x = calcSize(r, TIERS.find((i) => i.label === t)?.area ?? z.w * z.h, step, max, o.min ?? 256); onChange(`${x.w}x${x.h}`); };
  const custom = { value: "自定义", label: "自定义" };
  const tiers = tiersFor(m.ratio, max);
  const set = (p: Partial<typeof z>) => { const x = { ...z, ...p }; onChange(`${x.w}x${x.h}`); };
  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-2 gap-2">
        <NodeSelect label="比例" value={m.ratio ?? "自定义"} items={[...(m.ratio ? [] : [custom]), ...RATIOS.map((r) => ({ value: r, label: r }))]} onChange={(r) => r !== "自定义" && put(r, m.tier ?? "")} onOpen={onOpen} />
        <NodeSelect label="清晰度" value={m.tier ?? "自定义"} items={[...(m.tier ? [] : [custom]), ...tiers.map((i) => ({ value: i.label, label: i.label }))]} onChange={(i) => i !== "自定义" && put(m.ratio ?? `${z.w}:${z.h}`, i)} onOpen={onOpen} />
      </div>
      <div className="grid grid-cols-[auto_1fr_auto_1fr] items-center gap-2 text-xs">
        <span className="text-muted-foreground">尺寸</span>
        <Num label="宽" value={z.w} min={o.min ?? 256} max={o.max ?? 4096} step={step} onChange={(w) => set({ w })} />
        <span className="text-muted-foreground">×</span>
        <Num label="高" value={z.h} min={o.min ?? 256} max={o.max ?? 4096} step={step} onChange={(h) => set({ h })} />
      </div>
      {o.note && <Zh className="text-muted-foreground text-xs">{o.note}</Zh>}
    </div>
  );
}
/** 外补画板：四边各加多少，带示意和成图尺寸 */
export function PadControl({ node, options, src, onChange }: { node: NodeData; options: WorkflowOption[]; src?: Result; onChange: (k: string, v: string) => void }) {
  const [raw, setRaw] = useState<{ url: string; w: number; h: number } | null>(null);
  const url = src?.url ?? null;
  useEffect(() => {
    let on = true;
    if (url) imageSize(url).then((z) => on && setRaw({ url, ...z }), () => {});
    return () => { on = false; };
  }, [url]);
  const v = (k: string) => { const o = options.find((x) => x.key === k); return o ? Number(optionValue(node, o)) || 0 : 0; };
  const p = { left: v("left"), top: v("top"), right: v("right"), bottom: v("bottom") };
  const side = options.find((o) => o.key === "left")?.side;
  const z = raw && raw.url === url ? padSize(raw, side ?? null, p) : null;
  return (
    <div className="space-y-1.5">
      <span className="text-muted-foreground text-xs">外补画板（像素）</span>
      <div className="grid grid-cols-5 gap-1.5">
        {options.map((o) => (
          <label key={o.key} className="space-y-1 text-center text-muted-foreground text-xs">{o.label}<Num label={`外补${o.label}`} value={v(o.key)} min={o.min ?? 0} max={o.max ?? 2048} step={o.step ?? 8} onChange={(x) => onChange(o.key, String(x))} /></label>
        ))}
      </div>
      {z ? (
        <div className="flex items-center gap-3">
          <svg aria-label="扩图示意" viewBox={`0 0 ${z.w} ${z.h}`} className="h-16 max-w-32 rounded border border-dashed bg-muted">
            <image href={assetUrl(url)!} x={p.left} y={p.top} width={z.bw} height={z.bh} preserveAspectRatio="none" />
          </svg>
          <p className="text-muted-foreground text-xs">原图 {z.bw} × {z.bh}<br />扩图后 <span className="text-foreground">{z.w} × {z.h}</span></p>
        </div>
      ) : <Zh className="text-muted-foreground text-xs">连上图片后显示扩图后的尺寸</Zh>}
    </div>
  );
}
