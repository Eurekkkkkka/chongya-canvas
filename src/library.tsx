import { useMemo, useRef, useState } from "react";
import { Zh } from "@/components/zh";
import { Clock, PanelLeftClose, PanelLeftOpen, Plug, Plus, RefreshCw, Search, Star } from "lucide-react";
import { MediaIcon } from "@/canvas/node-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { api, type Workflow } from "@/lib/api";
import { MissingNotice } from "@/missing";
import { useStore, useStatic } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Resizer, useSize } from "@/lib/resize";
import { useWheelZoom } from "@/lib/zoom";

// 按漫剧制作顺序归组；没列到的归“更多”
const STAGES: [string, string[]][] = [
  ["角色与场景", ["生成图片", "多视角", "动漫转真人", "图片编辑", "换装", "控制姿势", "换脸"]],
  ["镜头", ["生成视频", "导演台", "换人", "数字人"]],
  ["配音", ["声音处理"]],
  ["后期", ["变清晰", "补帧", "抠图", "扩图", "局部重绘", "光影处理", "换背景", "换物体", "精修"]],
];
// 没按用途分文件夹的镜像（如仙宫云），按输出类型归
const stageOf = (w: Workflow) => STAGES.find(([, c]) => c.includes(w.category))?.[0] ?? (STAGES.length && w.category === "全部工作流" ? { image: "角色与场景", video: "镜头", audio: "配音", text: "更多" }[w.output] : "更多");
const TABS = ["全部", ...STAGES.map((x) => x[0]), "更多"];
const read = <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? "") as T; } catch { return d; } };
const write = (k: string, v: unknown) => localStorage.setItem(k, JSON.stringify(v));

export function Library({ onAdd, onConnect }: { onAdd: (w: Workflow) => void; onConnect: () => void }) {
  const { workflows, workflowError, loadWorkflows, live, connection } = useStatic();
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true);
    try { await api.refreshWorkflows(); await loadWorkflows(); } catch (e) { useStore.setState({ notice: (e as Error).message }); } finally { setBusy(false); }
  };
  const [open, setOpen] = useState(() => read("lib.open", true));
  const [width, setWidth, resetWidth] = useSize("lib.width", 288, 220, 900);
  const list = useRef<HTMLDivElement>(null);
  const zoom = useWheelZoom("lib.zoom", list, "工作流列表", open && live);
  const [tab, setTab] = useState("全部");
  const [q, setQ] = useState("");
  const [fav, setFav] = useState<string[]>(() => read("lib.fav", []));
  const [recent, setRecent] = useState<string[]>(() => read("lib.recent", []));
  const toggle = () => { write("lib.open", !open); setOpen(!open); };
  const star = (id: string) => setFav((f) => { const n = f.includes(id) ? f.filter((x) => x !== id) : [...f, id]; write("lib.fav", n); return n; });
  const add = (w: Workflow) => { setRecent((r) => { const n = [w.id, ...r.filter((x) => x !== w.id)].slice(0, 5); write("lib.recent", n); return n; }); onAdd(w); };

  const tabs = TABS.filter((t) => t === "全部" || workflows.some((w) => stageOf(w) === t));
  const sections = useMemo(() => {
    const t = q.trim().toLowerCase();
    const order = { ready: 0, pro: 0, adapting: 1, unsupported: 2 }; // 进阶和免费混排
    const hit = workflows.filter((w) => (t ? (w.name + w.category).toLowerCase().includes(t) : tab === "全部" || stageOf(w) === tab));
    const byId = (ids: string[]) => ids.map((id) => workflows.find((w) => w.id === id)).filter((w): w is Workflow => !!w && (w.status === "ready" || w.status === "pro"));
    const out: { key: string; title: string; icon?: React.ReactNode; items: Workflow[] }[] = [];
    if (!t && tab === "全部") {
      const f = byId(fav), r = byId(recent).filter((w) => !fav.includes(w.id));
      if (f.length) out.push({ key: "fav", title: "常用", icon: <Star className="size-3" />, items: f });
      if (r.length) out.push({ key: "recent", title: "最近使用", icon: <Clock className="size-3" />, items: r });
    }
    const group = new Map<string, Workflow[]>();
    for (const w of hit) { const k = tab === "全部" || t ? stageOf(w) : w.category; group.set(k, [...(group.get(k) ?? []), w]); }
    const rank = (k: string) => { const i = TABS.indexOf(k); return i < 0 ? 50 : i; };
    const cats = STAGES.flatMap((x) => x[1]);
    for (const [k, l] of [...group].sort((a, b) => rank(a[0]) - rank(b[0]) || cats.indexOf(a[0]) - cats.indexOf(b[0]))) out.push({ key: k, title: k, items: l.sort((a, b) => order[a.status] - order[b.status] || cats.indexOf(a.category) - cats.indexOf(b.category)) });
    return out;
  }, [workflows, q, tab, fav, recent]);

  if (!open) return <aside className="flex w-12 shrink-0 flex-col items-center border-r py-2"><Button size="icon-sm" variant="ghost" aria-label="展开工作流" title="展开工作流" onClick={toggle}><PanelLeftOpen /></Button></aside>;
  return (
    <aside className="relative flex shrink-0 flex-col border-r" style={{ width }}>
      <Resizer side="right" label="调整工作流栏宽度" value={width} onChange={setWidth} onReset={resetWidth} />
      <div className="space-y-2.5 p-3 pb-2">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="搜索工作流" disabled={!live} placeholder={live ? `搜索 ${workflows.length} 条工作流` : "搜索工作流"} className="[&_input]:ps-8" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <Button size="icon-sm" variant="ghost" aria-label="收起工作流" title="收起" onClick={toggle}><PanelLeftClose /></Button>
        </div>
        {live && <div className="flex flex-wrap" role="group" aria-label="制作阶段">
          {tabs.map((t) => <button key={t} type="button" aria-pressed={tab === t && !q} className={cn("tab rounded-md px-1.5 py-1 text-xs", tab === t && !q ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground")} onClick={() => { setTab(t); setQ(""); }}>{t}</button>)}
        </div>}
      </div>
      {live && <MissingNotice />}
      {!live ? (
        <div className="grid min-h-0 flex-1 place-items-center p-6 text-center">
          <div className="space-y-3 text-balance">
            <Plug className="mx-auto size-6 text-muted-foreground" />
            <div className="space-y-1"><Zh className="font-medium text-sm">还没连实例</Zh><Zh className="text-muted-foreground text-xs">连上后会读取这台实例里的工作流，有几条就显示几条</Zh></div>
            <Button size="sm" onClick={onConnect}>连接云平台</Button>
          </div>
        </div>
      ) : <ScrollArea ref={list} className="min-h-0 flex-1">
        <div className="space-y-4 px-3 pt-1 pb-4" style={{ zoom }}>
          {sections.map((x) => (
            <section key={x.key}>
              <h2 className="flex items-center gap-1.5 px-2 pb-1 font-medium text-muted-foreground text-xs">{x.icon}{x.title}<span className="font-normal opacity-70">{x.items.length}</span></h2>
              {x.items.map((w) => <Row key={w.id} w={w} starred={fav.includes(w.id)} onStar={() => star(w.id)} onAdd={() => add(w)} />)}
            </section>
          ))}
          {!sections.length && (workflowError
            ? <div className="space-y-2 px-2 text-sm"><Zh className="text-destructive-foreground">{workflowError}</Zh><Button size="sm" variant="outline" onClick={() => void loadWorkflows()}>重新读取</Button></div>
            : <Zh className="px-2 text-muted-foreground text-sm">{workflows.length ? "没有匹配的工作流" : "正在读取工作流…"}</Zh>)}
        </div>
      </ScrollArea>}
      {live && <div className="flex items-center gap-2 border-t px-4 py-2 text-muted-foreground text-xs"><span className="min-w-0 flex-1 truncate">来自「{connection.name}」，{workflows.length} 条</span>{<Button size="icon-xs" variant="ghost" aria-label="重新读取工作流" title="重新读取镜像里的工作流" loading={busy} onClick={() => void refresh()}><RefreshCw /></Button>}</div>}
    </aside>
  );
}

function Row({ w, starred, onStar, onAdd }: { w: Workflow; starred: boolean; onStar: () => void; onAdd: () => void }) {
  const [name, model] = w.name.split("丨");
  const pro = w.status === "pro";
  const off = w.status !== "ready" && !pro;
  return (
    <div className={cn("group relative flex items-center rounded-lg", off ? (w.missing ? "opacity-60 hover:bg-accent hover:opacity-90" : "opacity-45") : "hover:bg-accent focus-within:bg-accent")}>
      <button
        type="button" disabled={off && !w.missing} draggable={!off} onDragStart={(e) => e.dataTransfer.setData("application/x-workflow", w.id)} onClick={off ? () => useStore.setState({ guide: true }) : onAdd}
        title={off ? (w.missing ? `缺 ${[...w.missing.models, ...w.missing.nodes].slice(0, 2).join("、")}，点击看怎么解决` : w.status === "adapting" ? "还在适配，暂不能用" : "需要专用界面，首版不支持") : `添加「${w.name}」`}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-sm outline-none"
      >
        {<span className="type-chip grid size-6 shrink-0 place-items-center rounded-md" data-type={w.output}><MediaIcon type={w.output} /></span>}
        <span className="min-w-0 flex-1 truncate">{name}</span>
        <span className={cn("max-w-20 truncate text-muted-foreground text-xs", !off && "group-hover:invisible")}>{w.missing?.models.length ? "缺模型" : w.missing ? "缺节点" : w.status === "adapting" ? "适配中" : off ? "暂不支持" : model}</span>
      </button>
      {!off && (
        <span className="absolute right-1.5 flex gap-0.5 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
          <Button size="icon-xs" variant="ghost" aria-label={starred ? "取消常用" : "设为常用"} onClick={onStar}><Star className={cn(starred && "fill-current")} /></Button>
          <Button size="icon-xs" variant="ghost" aria-label={`添加${name}`} onClick={onAdd}><Plus /></Button>
        </span>
      )}
    </div>
  );
}
