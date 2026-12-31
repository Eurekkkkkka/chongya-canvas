import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpDown, AudioLines, Bot, Check, Download, FolderSearch, Film, Images, Maximize2, PanelRightClose, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { api, assetUrl, thumbUrl, type OutputItem } from "@/lib/api";
import { ServiceButton } from "@/service";
import { saveResult, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Resizer, useSize } from "@/lib/resize";
import { useWheelZoom } from "@/lib/zoom";
import { ChatPanel } from "@/chat/panel";
import { useChat } from "@/chat/chat";

const KINDS = [["all", "全部"], ["image", "图片"], ["video", "视频"], ["audio", "音频"]] as const;
const PAGE = 60;
const dayOf = (t: number) => {
  const d = new Date(t * 1000), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t * 1000).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? "今天" : days === 1 ? "昨天" : d.toLocaleDateString("zh-CN", { year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric", month: "long", day: "numeric" });
};

type View = "assets" | "chat";
/** 右侧栏的布局：只看一个（active），或者上下分屏（split 是上、下两个） */
type Layout = { active: View; split: [View, View] | null };
type Zone = "top" | "bottom" | "merge";
const VIEWS = ["assets", "chat"] as const;
const NAME: Record<View, string> = { assets: "资产", chat: "AI 助手" };
const ICON: Record<View, typeof Images> = { assets: Images, chat: Bot };
const DRAG = "application/x-right-panel";
const other = (v: View): View => (v === "assets" ? "chat" : "assets");
function readLayout(): Layout {
  try {
    const l = JSON.parse(localStorage.getItem("right.layout") ?? "") as Layout;
    if (VIEWS.includes(l.active) && (l.split === null || (Array.isArray(l.split) && l.split.length === 2 && l.split[0] !== l.split[1]))) return l;
  } catch { /* 用默认 */ }
  return { active: "assets", split: null };
}

export function AssetsPanel({ onAdd }: { onAdd: (i: OutputItem) => void }) {
  const count = useStore((s) => s.outputs.length), busy = useChat((s) => s.busy);
  const [open, setOpen] = useState(() => localStorage.getItem("assets.open") === "1");
  const [layout, setLayoutState] = useState(readLayout);
  const [width, setWidth, resetWidth] = useSize("right.width", 340, 260, 900);
  const [lower, setLower, resetLower] = useSize("right.lower", 420, 160, 2000);
  const [drop, setDrop] = useState<Zone | null>(null);
  const [dragging, setDragging] = useState<View | null>(null);
  const side = useRef<HTMLElement>(null);
  const setLayout = (l: Layout) => { localStorage.setItem("right.layout", JSON.stringify(l)); setLayoutState(l); };
  const show = (v: View) => {
    localStorage.setItem("assets.open", "1");
    setOpen(true);
    if (!layout.split) setLayout({ ...layout, active: v });
  };
  const close = () => { localStorage.setItem("assets.open", "0"); setOpen(false); };
  const label = (v: View) => (v === "assets" && count ? `${NAME[v]} ${count}` : NAME[v]);

  // 拖标签：放到上半或下半就分屏，拖回标签栏就合并成一个
  const startDrag = (e: React.DragEvent, v: View) => { e.dataTransfer.setData(DRAG, v); e.dataTransfer.effectAllowed = "move"; setDragging(v); };
  const endDrag = () => { setDragging(null); setDrop(null); };
  const half = (e: React.DragEvent): Zone => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY - r.top < r.height / 2 ? "top" : "bottom";
  };
  const over = (e: React.DragEvent, z: Zone) => {
    if (!e.dataTransfer.types.includes(DRAG)) return;
    e.preventDefault();
    e.stopPropagation();
    setDrop(z);
  };
  const dropOn = (e: React.DragEvent, z: Zone) => {
    if (!e.dataTransfer.types.includes(DRAG)) return;
    e.preventDefault();
    e.stopPropagation();
    const v = e.dataTransfer.getData(DRAG) as View;
    endDrag();
    if (!VIEWS.includes(v)) return;
    if (z === "merge") return setLayout({ active: v, split: null });
    setLayout({ active: layout.active, split: z === "top" ? [v, other(v)] : [other(v), v] });
  };

  if (!open) return (
    <aside className="flex w-16 shrink-0 flex-col items-center gap-1 border-l py-2">
      {VIEWS.map((v) => {
        const I = ICON[v];
        return (
          <button key={v} type="button" aria-label={`打开${NAME[v]}`} title={NAME[v]} onClick={() => show(v)} className="relative grid w-14 place-items-center gap-1 rounded-xl py-2 text-muted-foreground text-xs outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <I className={cn("size-6", v === "chat" && "text-primary")} />{NAME[v]}
            {v === "chat" && busy && <span className="absolute top-1.5 right-2 size-2 animate-pulse rounded-full bg-primary" />}
          </button>
        );
      })}
      <span className="flex-1" /><ServiceButton />
    </aside>
  );

  const content = (v: View) => (v === "assets" ? <AssetsView onAdd={onAdd} /> : <ChatPanel />);
  const tab = (v: View, active: boolean, onClick?: () => void) => {
    const I = ICON[v];
    return (
      <button key={v} type="button" draggable onDragStart={(e) => startDrag(e, v)} onDragEnd={endDrag} onClick={onClick} aria-pressed={active} title="点击切换；按住拖到下方可以上下分屏"
        className={cn("flex h-9 min-w-0 items-center gap-1.5 rounded-lg px-3 font-medium text-sm transition-colors", active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground", dragging === v && "opacity-50")}>
        <I className={cn("size-4.5 shrink-0", v === "chat" && "text-primary")} /><span className="truncate">{label(v)}</span>
        {v === "chat" && busy && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />}
      </button>
    );
  };
  const bar = (children: React.ReactNode) => (
    <div className={cn("flex h-12 shrink-0 items-center gap-1 border-b px-2 transition-colors", drop === "merge" && "bg-primary/10")}
      onDragOver={(e) => over(e, "merge")} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null); }} onDrop={(e) => dropOn(e, "merge")}>
      {children}
    </div>
  );
  // 拖动时盖在内容上的两块落点
  const hint = dragging && (
    <div className="pointer-events-none absolute inset-0 z-30 grid grid-rows-2 gap-1.5 p-1.5">
      {(["top", "bottom"] as const).map((z) => <div key={z} className={cn("grid place-items-center rounded-xl border-2 border-dashed font-medium text-sm backdrop-blur-[1px]", drop === z ? "border-primary bg-primary/10 text-primary" : "border-border bg-background/70 text-muted-foreground")}>{z === "top" ? "放到上面，上下分屏" : "放到下面，上下分屏"}</div>)}
    </div>
  );
  const body = (children: React.ReactNode) => (
    <div className="relative flex min-h-0 flex-1 flex-col" onDragOver={(e) => over(e, half(e))} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null); }} onDrop={(e) => dropOn(e, half(e))}>
      {children}
    </div>
  );
  const shut = <Button size="icon-sm" variant="ghost" aria-label="收起右侧栏" title="收起" onClick={close}><PanelRightClose /></Button>;

  return (
    <aside aria-label="资产和 AI 助手" ref={side} className="relative flex shrink-0 flex-col border-l" style={{ width }}>
      <Resizer side="left" label="调整右侧栏宽度" value={width} onChange={setWidth} onReset={resetWidth} />
      {!layout.split ? (
        <>
          {bar(<><div className="flex min-w-0 flex-1 gap-1">{VIEWS.map((v) => tab(v, layout.active === v, () => setLayout({ ...layout, active: v })))}</div>{shut}</>)}
          {body(<>{content(layout.active)}{hint}</>)}
        </>
      ) : (
        body(<>
          {layout.split.map((v, i) => (
            <section key={v} aria-label={NAME[v]} className={cn("relative flex min-h-0 flex-col", i === 0 ? "min-h-28 flex-1" : "shrink-0 border-t")} style={i === 1 ? { height: lower, maxHeight: "calc(100% - 112px)" } : undefined}>
              {i === 1 && <Resizer side="top" label="调整上下分屏的高度" value={lower} onChange={(x) => setLower(Math.min(x, (side.current?.clientHeight ?? 2000) - 112))} onReset={resetLower} />}
              {bar(<>
                <div className="min-w-0 flex-1">{tab(v, true)}</div>
                <Button size="icon-xs" variant="ghost" aria-label="上下对调" title="上下对调" onClick={() => setLayout({ ...layout, split: [layout.split![1], layout.split![0]] })}><ArrowUpDown /></Button>
                <Button size="icon-xs" variant="ghost" aria-label={`取消分屏，只看${NAME[v]}`} title="取消分屏，只看这个" onClick={() => setLayout({ active: v, split: null })}><Maximize2 /></Button>
                {i === 0 && shut}
              </>)}
              {content(v)}
            </section>
          ))}
          {hint}
        </>)
      )}
    </aside>
  );
}

function AssetsView({ onAdd }: { onAdd: (i: OutputItem) => void }) {
  const items = useStore((s) => s.outputs), load = useStore((s) => s.loadOutputs), flows = useStore((s) => s.workflows);
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("all");
  const [max, setMax] = useState(PAGE);
  const box = useRef<HTMLDivElement>(null);
  const zoom = useWheelZoom("assets.zoom", box, "资产");
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // 切回软件时重新读一遍：在资源管理器里删掉的文件就不再显示
  useEffect(() => {
    void load();
    const f = () => void load();
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, [load]);
  const hit = useMemo(() => items.filter((i) => kind === "all" || i.type === kind), [items, kind]);
  // 列表变了（别处删掉了），选中的里去掉已经没有的
  useEffect(() => setPicked((s) => (s.size && [...s].some((id) => !items.some((i) => i.id === id)) ? new Set([...s].filter((id) => items.some((i) => i.id === id))) : s)), [items]);
  const stop = () => { setPicking(false); setPicked(new Set()); };
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const remove = async (ids: string[]) => {
    if (!ids.length || busy) return;
    if (!confirm(`把 ${ids.length} 个结果从资产里删掉？\n\n存到输出文件夹里的文件会移到回收站，需要时可以从回收站还原。已经放到画布上的不受影响。`)) return;
    setBusy(true);
    try {
      const r = await api.deleteOutputs(ids);
      useStore.setState({ notice: r.failed ? `删掉 ${r.deleted} 个，${r.failed} 个文件可能正被打开，没能移到回收站` : `已删掉 ${r.deleted} 个，文件在回收站里` });
      setPicked(new Set());
      await load();
    } catch (e) {
      useStore.setState({ notice: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const days = useMemo(() => {
    const m = new Map<string, OutputItem[]>();
    for (const i of hit.slice(0, max)) { const d = dayOf(i.at); m.set(d, [...(m.get(d) ?? []), i]); }
    return [...m];
  }, [hit, max]);
  return (
    <>
      <div className="flex items-center gap-2 p-3 pb-2">
        <div className="seg min-w-0 flex-1" role="group" aria-label="资产类型" style={{ "--n": KINDS.length, "--i": KINDS.findIndex((k) => k[0] === kind) } as React.CSSProperties}>
          {KINDS.map(([k, l]) => <button key={k} type="button" aria-pressed={k === kind} onClick={() => { setKind(k); setMax(PAGE); }}>{l}</button>)}
        </div>
        {items.length > 0 && <Button size="xs" variant={picking ? "secondary" : "ghost"} className="shrink-0" onClick={() => (picking ? stop() : setPicking(true))}>{picking ? "完成" : "管理"}</Button>}
      </div>
      <ScrollArea ref={box} className="min-h-0 flex-1">
        <div className="space-y-4 px-3 pt-1 pb-4" style={{ zoom }}>
          {days.map(([d, l]) => (
            <section key={d}>
              <h3 className="px-1 pb-1.5 text-muted-foreground text-xs">{d}</h3>
              <div className="grid grid-cols-2 gap-2">{l.map((i) => <Tile key={i.id} item={i} title={i.title ?? flows.find((w) => w.id === i.workflow)?.name.split("丨")[0] ?? "结果"} onAdd={() => onAdd(i)} onDelete={() => void remove([i.id])} picking={picking} picked={picked.has(i.id)} onPick={() => toggle(i.id)} />)}</div>
            </section>
          ))}
          {hit.length > max && <Button size="sm" variant="outline" className="w-full" onClick={() => setMax(max + PAGE)}>再看 {Math.min(PAGE, hit.length - max)} 个</Button>}
          {!hit.length && <div className="grid place-items-center gap-2 py-16 text-center text-muted-foreground text-sm"><Images className="size-6 opacity-60" />{items.length ? "这一类还没有" : "跑出来的图片、视频、音频会出现在这里"}</div>}
        </div>
      </ScrollArea>
      {picking ? (
        <div className="flex items-center gap-1.5 border-t p-2 text-sm">
          <span className="min-w-0 flex-1 truncate px-1 text-muted-foreground">已选 {picked.size} 个</span>
          <Button size="sm" variant="ghost" onClick={() => setPicked(picked.size === hit.length ? new Set() : new Set(hit.map((i) => i.id)))}>{picked.size === hit.length && hit.length ? "全不选" : kind === "all" ? "全选" : `全选${KINDS.find((k) => k[0] === kind)![1]}`}</Button>
          <Button size="sm" variant="destructive" disabled={!picked.size} loading={busy} onClick={() => void remove([...picked])}><Trash2 />删除</Button>
        </div>
      ) : <div className="border-t p-2"><ServiceButton wide /></div>}
    </>
  );
}

function Tile({ item, title, onAdd, onDelete, picking, picked, onPick }: { item: OutputItem; title: string; onAdd: () => void; onDelete: () => void; picking: boolean; picked: boolean; onPick: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const o = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setSeen(true), { rootMargin: "200px" });
    if (ref.current) o.observe(ref.current);
    return () => o.disconnect();
  }, []);
  const label = item.label ? `${title} · ${item.label}` : title;
  const r = { id: item.id, type: item.type, url: item.name, label };
  const fail = (e: unknown) => useStore.setState({ notice: (e as Error).message });
  return (
    <div ref={ref} data-asset className={cn("asset-tile group relative overflow-hidden rounded-xl border bg-muted", picked && "ring-2 ring-primary")} draggable={!picking} onDragStart={(e) => { e.dataTransfer.setData("application/x-asset", JSON.stringify(r)); e.dataTransfer.effectAllowed = "copy"; }}>
      <button type="button" aria-label={picking ? `选择${label}` : `查看${label}`} aria-pressed={picking ? picked : undefined} title={label} className="block aspect-square w-full overflow-hidden" onClick={() => (picking ? onPick() : useStore.setState({ preview: r, previewNode: null }))}>
        {item.type === "audio" ? <span className="grid size-full place-items-center"><AudioLines className="size-7" style={{ color: "var(--p-audio)" }} /></span>
          : seen && (item.type === "image" ? <img src={thumbUrl(item.name)} alt="" draggable={false} decoding="async" className="size-full object-cover" />
            : <><video src={assetUrl(item.name) + "#t=0.1"} muted preload="metadata" className="pointer-events-none size-full object-cover" /><Film className="absolute top-1.5 left-1.5 size-4 rounded bg-black/50 p-0.5 text-white" /></>)}
      </button>
      {picking && <span aria-hidden className={cn("pointer-events-none absolute top-1.5 left-1.5 grid size-5 place-items-center rounded-full border-2 border-white shadow", picked ? "bg-primary text-primary-foreground" : "bg-black/30")}>{picked && <Check className="size-3" />}</span>}
      {!picking && <div className="asset-bar absolute inset-x-0 bottom-0 flex items-center gap-0.5 p-1">
        <span className="min-w-0 flex-1 truncate px-1 text-white text-xs">{title}</span>
        <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="放到画布" title="放到画布" onClick={onAdd}><Plus /></Button>
        <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="另存为" title="另存为" onClick={() => void saveResult(r)}><Download /></Button>
        {item.file && <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="打开所在文件夹" title="打开所在文件夹" onClick={() => api.reveal(item.id).catch(fail)}><FolderSearch /></Button>}
        <Button size="icon-xs" variant="ghost" className="text-white hover:bg-red-500/70" aria-label="删除" title="删除（文件移到回收站）" onClick={onDelete}><Trash2 /></Button>
      </div>}
    </div>
  );
}
