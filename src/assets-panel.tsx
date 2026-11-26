import { useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, Download, FolderSearch, Film, Images, PanelRightClose, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { api, assetUrl, thumbUrl, type OutputItem } from "@/lib/api";
import { ServiceButton } from "@/service";
import { saveResult, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

const KINDS = [["all", "全部"], ["image", "图片"], ["video", "视频"], ["audio", "音频"]] as const;
const PAGE = 60;
const dayOf = (t: number) => {
  const d = new Date(t * 1000), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t * 1000).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? "今天" : days === 1 ? "昨天" : d.toLocaleDateString("zh-CN", { year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric", month: "long", day: "numeric" });
};

export function AssetsPanel({ onAdd }: { onAdd: (i: OutputItem) => void }) {
  const items = useStore((s) => s.outputs), load = useStore((s) => s.loadOutputs), flows = useStore((s) => s.workflows);
  const [open, setOpen] = useState(() => localStorage.getItem("assets.open") === "1");
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("all");
  const [max, setMax] = useState(PAGE);
  useEffect(() => { if (open) void load(); }, [open, load]);
  const toggle = () => { localStorage.setItem("assets.open", open ? "0" : "1"); setOpen(!open); };
  const hit = useMemo(() => items.filter((i) => kind === "all" || i.type === kind), [items, kind]);
  const days = useMemo(() => {
    const m = new Map<string, OutputItem[]>();
    for (const i of hit.slice(0, max)) { const d = dayOf(i.at); m.set(d, [...(m.get(d) ?? []), i]); }
    return [...m];
  }, [hit, max]);

  if (!open) return <aside className="flex w-12 shrink-0 flex-col items-center border-l py-2"><Button size="icon-sm" variant="ghost" aria-label="展开资产" title="资产" onClick={toggle}><Images /></Button><span className="flex-1" /><ServiceButton /></aside>;
  return (
    <aside aria-label="资产" className="flex w-72 shrink-0 flex-col border-l">
      <div className="space-y-2.5 p-3 pb-2">
        <div className="flex h-8 items-center gap-2">
          <h2 className="flex-1 px-1 font-medium text-sm">资产 <span className="font-normal text-muted-foreground text-xs">{items.length}</span></h2>
          <Button size="icon-sm" variant="ghost" aria-label="收起资产" title="收起" onClick={toggle}><PanelRightClose /></Button>
        </div>
        <div className="seg" role="group" aria-label="资产类型" style={{ "--n": KINDS.length, "--i": KINDS.findIndex((k) => k[0] === kind) } as React.CSSProperties}>
          {KINDS.map(([k, l]) => <button key={k} type="button" aria-pressed={k === kind} onClick={() => { setKind(k); setMax(PAGE); }}>{l}</button>)}
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 px-3 pt-1 pb-4">
          {days.map(([d, l]) => (
            <section key={d}>
              <h3 className="px-1 pb-1.5 text-muted-foreground text-xs">{d}</h3>
              <div className="grid grid-cols-2 gap-2">{l.map((i) => <Tile key={i.id} item={i} title={i.title ?? flows.find((w) => w.id === i.workflow)?.name.split("丨")[0] ?? "结果"} onAdd={() => onAdd(i)} />)}</div>
            </section>
          ))}
          {hit.length > max && <Button size="sm" variant="outline" className="w-full" onClick={() => setMax(max + PAGE)}>再看 {Math.min(PAGE, hit.length - max)} 个</Button>}
          {!hit.length && <div className="grid place-items-center gap-2 py-16 text-center text-muted-foreground text-sm"><Images className="size-6 opacity-60" />{items.length ? "这一类还没有" : "跑出来的图片、视频、音频会出现在这里"}</div>}
        </div>
      </ScrollArea>
      <div className="border-t p-2"><ServiceButton wide /></div>
    </aside>
  );
}

function Tile({ item, title, onAdd }: { item: OutputItem; title: string; onAdd: () => void }) {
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
    <div ref={ref} data-asset className="asset-tile group relative overflow-hidden rounded-xl border bg-muted" draggable onDragStart={(e) => { e.dataTransfer.setData("application/x-asset", JSON.stringify(r)); e.dataTransfer.effectAllowed = "copy"; }}>
      <button type="button" aria-label={`查看${label}`} title={label} className="block aspect-square w-full overflow-hidden" onClick={() => useStore.setState({ preview: r })}>
        {item.type === "audio" ? <span className="grid size-full place-items-center"><AudioLines className="size-7" style={{ color: "var(--p-audio)" }} /></span>
          : seen && (item.type === "image" ? <img src={thumbUrl(item.name)} alt="" draggable={false} decoding="async" className="size-full object-cover" />
            : <><video src={assetUrl(item.name) + "#t=0.1"} muted preload="metadata" className="pointer-events-none size-full object-cover" /><Film className="absolute top-1.5 left-1.5 size-4 rounded bg-black/50 p-0.5 text-white" /></>)}
      </button>
      <div className="asset-bar absolute inset-x-0 bottom-0 flex items-center gap-0.5 p-1">
        <span className="min-w-0 flex-1 truncate px-1 text-white text-xs">{title}</span>
        <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="放到画布" title="放到画布" onClick={onAdd}><Plus /></Button>
        <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="另存为" title="另存为" onClick={() => void saveResult(r)}><Download /></Button>
        {item.file && <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/20" aria-label="打开所在文件夹" title="打开所在文件夹" onClick={() => api.reveal(item.id).catch(fail)}><FolderSearch /></Button>}
      </div>
    </div>
  );
}
