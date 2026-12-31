import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, FastForward, Hand, ListOrdered, Map as MapIcon, Maximize, Minus, MousePointer2, Play, Plus, Redo2, Repeat, Square, Search, Trash2, Type, Undo2, Upload, Workflow as Tidy } from "lucide-react";
import { InfiniteCanvas } from "./infinite-canvas";
import { MediaIcon, NodeCard } from "./node-card";
import { ProCard } from "./pro-card";
import { QueuePanel, useQueue } from "./queue";
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { upstream } from "@/lib/plan";
import type { MediaType, Workflow } from "@/lib/api";
import { currentResult, findWorkflow, NODE_W, saveResult, nodeW, outputType, PROMPT, typeName, useStore, workflowPorts, type Pt } from "@/lib/store";
import { cn } from "@/lib/utils";

const curve = (a: Pt, b: Pt) => {
  const d = Math.max(50, Math.abs(b.x - a.x) / 2);
  return `M${a.x},${a.y} C${a.x + d},${a.y} ${b.x - d},${b.y} ${b.x},${b.y}`;
};
type Picker = { screen: Pt; world: Pt; from?: string; type?: MediaType };
type Menu = { screen: Pt; world: Pt; node?: string };

export function Board() {
  const s = useStore();
  const ref = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [wire, setWire] = useState<{ a: Pt; b: Pt; type: MediaType; snap?: string | null } | null>(null);
  const [box, setBox] = useState<{ a: Pt; b: Pt } | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [map, setMap] = useState(() => localStorage.getItem("map") === "1");
  const [ask, setAsk] = useState<{ title: string; all: string[]; need: string[] } | null>(null);
  const [filesAt, setFilesAt] = useState<Pt>({ x: 0, y: 0 });
  const g = useStore.getState;
  const queue = useQueue();
  const openPicker = (p: Picker) => (g().live ? setPicker(p) : g().set({ notice: "先连接实例，才有工作流可选" }));

  const toWorld = useCallback((x: number, y: number): Pt => {
    const r = ref.current!.getBoundingClientRect(), v = useStore.getState().viewport;
    return { x: (x - r.left - v.x) / v.k, y: (y - r.top - v.y) / v.k };
  }, []);
  const local = (x: number, y: number): Pt => { const r = ref.current!.getBoundingClientRect(); return { x: x - r.left, y: y - r.top }; };
  const middle = (): Pt => { const r = ref.current!.getBoundingClientRect(); return toWorld(r.left + r.width / 2, r.top + r.height / 3); };
  const handleAt = useCallback((key: string): Pt | null => {
    const el = ref.current?.querySelector(`[data-port="${CSS.escape(key)}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }, [toWorld]);
  const measure = useCallback(() => {
    const next: Record<string, string> = {};
    for (const e of useStore.getState().edges) {
      const a = handleAt(`${e.from}|out|out`), b = handleAt(`${e.to}|in|${e.port}`);
      if (a && b) next[e.id] = curve(a, b);
    }
    setPaths((p) => (JSON.stringify(p) === JSON.stringify(next) ? p : next));
  }, [handleAt]);
  useLayoutEffect(measure, [s.nodes, s.edges, s.workflows, measure]);
  useEffect(() => {
    const ro = new ResizeObserver(measure);
    ref.current?.querySelectorAll("[data-node-id]").forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [s.nodes.length, measure]);

  const bounds = (pad = 0) => {
    const l = g().nodes;
    if (!l.length) return null;
    const h = (id: string) => ref.current?.querySelector<HTMLElement>(`[data-node-id="${id}"]`)?.offsetHeight ?? 320;
    const x0 = Math.min(...l.map((n) => n.x)) - pad, y0 = Math.min(...l.map((n) => n.y)) - pad;
    return { x0, y0, x1: Math.max(...l.map((n) => n.x + nodeW(n))) + pad, y1: Math.max(...l.map((n) => n.y + h(n.id))) + pad };
  };
  const fit = () => {
    const b = bounds(60), r = ref.current!.getBoundingClientRect();
    if (!b) return g().set({ viewport: { x: 60, y: 40, k: 1 } });
    const h = r.height - 70; // 让开底部工具栏
    const k = Math.min(1, r.width / (b.x1 - b.x0), h / (b.y1 - b.y0));
    g().set({ viewport: { k, x: (r.width - (b.x0 + b.x1) * k) / 2, y: (h - (b.y0 + b.y1) * k) / 2 } });
  };
  // 定位到某个节点：占画面大半，四周留边
  useEffect(() => {
    const id = s.focus;
    if (!id) return;
    const t = setTimeout(() => {
      g().set({ focus: null });
      const el = ref.current?.querySelector<HTMLElement>(`[data-node-id="${id}"]`), n = g().nodes.find((x) => x.id === id);
      if (!el || !n) return;
      const r = ref.current!.getBoundingClientRect(), h = r.height - 70, from = g().viewport;
      const k = Math.min(1.6, (r.width * 0.88) / el.offsetWidth, (h * 0.92) / el.offsetHeight);
      const to = { k, x: (r.width - el.offsetWidth * k) / 2 - n.x * k, y: (h - el.offsetHeight * k) / 2 - n.y * k };
      const t0 = performance.now();
      const step = (now: number) => {
        const p = Math.min(1, (now - t0) / 280), e = 1 - (1 - p) ** 3;
        g().set({ viewport: { k: from.k + (to.k - from.k) * e, x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e } });
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }, 30);
    return () => clearTimeout(t);
  }, [s.focus]);
  const zoom = (f: number) => {
    const r = ref.current!.getBoundingClientRect(), v = g().viewport, k = Math.min(3, Math.max(0.1, v.k * f));
    g().set({ viewport: { k, x: r.width / 2 - ((r.width / 2 - v.x) / v.k) * k, y: r.height / 2 - ((r.height / 2 - v.y) / v.k) * k } });
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input,textarea,select,[contenteditable],[role=dialog],[role=alertdialog]") || document.querySelector("[role=dialog],[role=alertdialog]")) return;
      const st = g(), mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      const hit = (f: () => void) => { e.preventDefault(); f(); };
      if (mod && k === "z") hit(e.shiftKey ? st.redo : st.undo);
      else if (mod && k === "y") hit(st.redo);
      else if (mod && k === "a") hit(() => st.set({ selected: st.nodes.map((n) => n.id) }));
      else if (mod && k === "c" && !getSelection()?.isCollapsed) return; // 选了文字就走系统复制
      else if (mod && k === "c" && st.selected.length) hit(() => st.copy(st.selected));
      else if (mod && k === "v" && st.clipboard) hit(() => st.paste());
      else if (mod && k === "d") hit(() => st.duplicate(st.selected));
      else if (!mod && (k === "delete" || k === "backspace")) hit(() => st.remove(st.selected));
      else if (!mod && k === "v") st.set({ tool: "select" });
      else if (!mod && k === "h") st.set({ tool: "pan" });
      else if (!mod && k === "f") fit();
      else if (!mod && k === "tab") hit(() => { const r = ref.current!.getBoundingClientRect(); openPicker({ screen: { x: r.width / 2 - 140, y: r.height / 4 }, world: middle() }); });
      else if (k === "escape") { st.set({ selected: [] }); setPicker(null); setMenu(null); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  const track = (move: (e: PointerEvent) => void, up?: (e: PointerEvent) => void) => {
    document.body.dataset.dragging = "1";
    const end = (e: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      delete document.body.dataset.dragging;
      up?.(e);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };
  const drag = useCallback((e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    const st = useStore.getState();
    const add = e.shiftKey;
    const ids = st.selected.includes(id) ? st.selected : add ? [...st.selected, id] : [id];
    st.set({ selected: ids });
    const start = new Map(st.nodes.filter((n) => ids.includes(n.id)).map((n) => [n.id, { x: n.x, y: n.y }]));
    const sx = e.clientX, sy = e.clientY;
    let moved = false;
    track((m) => {
      const now = useStore.getState();
      if (!moved) {
        if (Math.hypot(m.clientX - sx, m.clientY - sy) < 4) return;
        moved = true;
        now.mark();
      }
      const k = now.viewport.k;
      now.set({ nodes: useStore.getState().nodes.map((n) => { const p = start.get(n.id); return p ? { ...n, x: p.x + (m.clientX - sx) / k, y: p.y + (m.clientY - sy) / k } : n; }) });
    });
  }, []);
  const resize = useCallback((e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement, both = el.dataset.resize === "xy";
    const card = el.closest<HTMLElement>("[data-node-id]")!, box = card.querySelector<HTMLElement>("[data-preview]");
    const st = useStore.getState(), k = st.viewport.k, w0 = card.offsetWidth, h0 = box?.offsetHeight ?? 200, sx = e.clientX, sy = e.clientY;
    let moved = false;
    st.set({ selected: [id] });
    document.body.style.cursor = both ? "nwse-resize" : "ew-resize";
    track((m) => {
      if (!moved && Math.hypot(m.clientX - sx, m.clientY - sy) < 3) return;
      if (!moved) { moved = true; useStore.getState().mark(); }
      const w = Math.round(Math.min(1200, Math.max(240, w0 + (m.clientX - sx) / k)));
      useStore.getState().patch(id, both ? { w, h: Math.round(Math.min(1200, Math.max(80, h0 + (m.clientY - sy) / k))) } : { w });
    }, () => { document.body.style.cursor = ""; });
  }, []);
  const connect = useCallback((e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const a = handleAt(`${id}|out|out`), st = useStore.getState(), n = st.nodes.find((x) => x.id === id);
    if (!a || !n) return;
    const type = outputType(n, findWorkflow(n, st.workflows));
    setWire({ a, b: a, type });
    // 进到节点里就找一个合适的输入点：贴近哪个用哪个，否则用最近的空位
    const snap = (x: number, y: number): string | null => {
      const card = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-node-id]") ?? [...(ref.current?.querySelectorAll<HTMLElement>("[data-node-id]") ?? [])].find((el) => { const r = el.getBoundingClientRect(); return x > r.left - 24 && x < r.right && y > r.top && y < r.bottom; });
      const to = card?.dataset.nodeId;
      if (!card || !to || to === id) return null;
      const used = new Set(useStore.getState().edges.filter((e) => e.to === to).map((e) => e.port));
      const all = [...card.querySelectorAll<HTMLElement>('[data-port*="|in|"]')].filter((el) => el.querySelector<HTMLElement>(".port-dot")?.dataset.type === type).map((el) => {
        const r = el.getBoundingClientRect(), port = el.dataset.port!.split("|")[2];
        return { key: el.dataset.port!, free: !used.has(port), add: port.startsWith("*"), near: Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y), dy: Math.abs(r.top + r.height / 2 - y) };
      }).sort((p, q) => p.dy - q.dy);
      return (all.find((p) => p.near < 22) ?? all.find((p) => p.free && !p.add) ?? all.find((p) => p.add) ?? all[0])?.key ?? null;
    };
    track(
      (m) => {
        const key = snap(m.clientX, m.clientY);
        setWire({ a, b: (key && handleAt(key)) || toWorld(m.clientX, m.clientY), type, snap: key });
      },
      (u) => {
        setWire(null);
        const el = document.elementFromPoint(u.clientX, u.clientY);
        const key = snap(u.clientX, u.clientY);
        if (key) {
          const [to, , port] = key.split("|");
          return void useStore.getState().connect(id, to, port.startsWith("*") ? useStore.getState().addRef(to, (port.slice(1) || undefined) as MediaType | undefined) ?? "" : port);
        }
        const over = el?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
        if (over && over !== id) return void useStore.setState({ notice: `这个节点没有可接${typeName(type)}的输入` });
        // 松在空白处：挑一条能接上的工作流
        if (ref.current?.contains(el) && !el?.closest("[data-node-id]") && Math.hypot(u.clientX - e.clientX, u.clientY - e.clientY) > 30) openPicker({ screen: local(u.clientX, u.clientY), world: toWorld(u.clientX, u.clientY), from: id, type });
      },
    );
  }, [handleAt, toWorld]);
  const marquee = (e: React.PointerEvent) => {
    const a = toWorld(e.clientX, e.clientY), keep = e.shiftKey ? g().selected : [];
    setPicker(null);
    track(
      (m) => {
        const b = toWorld(m.clientX, m.clientY);
        setBox({ a, b });
        const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
        const hit = g().nodes.filter((n) => { const h = ref.current?.querySelector<HTMLElement>(`[data-node-id="${n.id}"]`)?.offsetHeight ?? 320; return n.x < x1 && n.x + nodeW(n) > x0 && n.y < y1 && n.y + h > y0; }).map((n) => n.id);
        g().set({ selected: [...new Set([...keep, ...hit])] });
      },
      (u) => { setBox(null); if (Math.hypot(u.clientX - e.clientX, u.clientY - e.clientY) < 4) g().set({ selected: keep }); },
    );
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const p = toWorld(e.clientX, e.clientY), at = { x: p.x - NODE_W / 2, y: p.y - 20 };
    const w = s.workflows.find((x) => x.id === e.dataTransfer.getData("application/x-workflow"));
    const asset = e.dataTransfer.getData("application/x-asset");
    if (asset) { try { const r = JSON.parse(asset) as { url: string; type: MediaType; label: string }; s.addAsset({ name: r.url, type: r.type, label: r.label }, at); } catch { /* 不是我们的 */ } }
    else if (w) s.addWorkflow(w, at);
    else if (e.dataTransfer.files.length) void s.addFiles([...e.dataTransfer.files], at);
  };
  const onContext = (e: React.MouseEvent) => {
    if ((e.target as Element).closest("textarea,input")) return;
    e.preventDefault();
    const node = (e.target as Element).closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
    if (node && !g().selected.includes(node)) g().set({ selected: [node] });
    setPicker(null);
    setMenu({ screen: local(e.clientX, e.clientY), world: toWorld(e.clientX, e.clientY), node });
  };
  const pick = (w: Workflow) => {
    const p = picker!;
    setPicker(null);
    const id = s.addWorkflow(w, { x: p.world.x, y: p.world.y - 30 });
    if (!p.from) return;
    const n = g().nodes.find((x) => x.id === id)!;
    const port = p.type === "text" ? PROMPT : w.inputs.find((i) => i.type === p.type)?.key ?? (p.type === w.dynamic?.type ? n.refs[0] : w.dynamic?.more?.some((g) => g.type === p.type) ? s.addRef(id, p.type) : null);
    if (port) s.connect(p.from, id, port);
  };
  const askRun = (title: string, ids: string[]) => {
    if (!s.live) return s.set({ notice: "先连接实例" });
    const p = s.plan(ids);
    if (!p.all.length) return s.set({ notice: "没有可以运行的节点" });
    setAsk({ title, ...p });
  };
  const at = menu?.node ? s.nodes.find((n) => n.id === menu.node) : undefined;
  const last = at?.kind !== "pro" ? currentResult(at) : undefined;
  const saveable = last?.url && !last.demo && last.type !== "text" ? last : null;
  const start = (ids: string[]) => { setAsk(null); void s.runMany(ids); };
  const wireType = (id: string) => { const n = s.nodes.find((x) => x.id === id); return n && outputType(n, findWorkflow(n, s.workflows)); };
  const openFiles = (at: Pt) => { setFilesAt(at); file.current?.click(); };

  return (
    <div className="absolute inset-0" onPointerDownCapture={(e) => { if (!(e.target as Element).closest("[data-float]")) { setMenu(null); setPicker(null); } }}>
      <InfiniteCanvas
        containerRef={ref} viewport={s.viewport} tool={s.tool} backgroundMode="dots" onViewportChange={(viewport) => s.set({ viewport })}
        onCanvasMouseDown={marquee} onCanvasDeselect={() => s.set({ selected: [] })} onContextMenu={onContext} onDrop={onDrop}
        onCanvasDoubleClick={(e) => openPicker({ screen: local(e.clientX, e.clientY), world: toWorld(e.clientX, e.clientY) })}
      >
        <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden>
          {s.edges.map((e) => paths[e.id] && <path key={e.id} d={paths[e.id]} className="wire" data-type={wireType(e.from)} data-flow={s.nodes.some((n) => n.id === e.to && n.run.status === "running")} data-active={s.selected.includes(e.from) || s.selected.includes(e.to)} />)}
          {wire && <path d={curve(wire.a, wire.b)} className="wire" strokeDasharray={wire.snap ? undefined : "6 6"} data-active />}
          {box && <rect x={Math.min(box.a.x, box.b.x)} y={Math.min(box.a.y, box.b.y)} width={Math.abs(box.a.x - box.b.x)} height={Math.abs(box.a.y - box.b.y)} className="marquee" />}
        </svg>
        <div data-wiring={wire?.type}>{wire?.snap && <style>{`[data-port="${wire.snap}"] .port-dot{transform:scale(1.7)!important;box-shadow:0 0 0 4px color-mix(in srgb,var(--p-${wire.type}) 30%,transparent)}[data-node-id="${wire.snap.split("|")[0]}"]{border-color:var(--p-${wire.type})}`}</style>}{s.nodes.map((n) => n.kind === "pro" ? <ProCard key={n.id} node={n} onDrag={drag} onResize={resize} /> : <NodeCard key={n.id} node={n} onDrag={drag} onResize={resize} onConnectStart={connect} />)}</div>
      </InfiniteCanvas>

      <div data-float className="dock absolute bottom-4 left-1/2 flex w-max whitespace-nowrap -translate-x-1/2 items-center gap-0.5 rounded-2xl border bg-popover p-1.5">
        {s.batch ? (
          <><span className="px-2 text-xs tabular-nums" role="status">已完成 {s.batch.finished} / {s.batch.total}</span><Button size="sm" variant="outline" onClick={s.stopBatch}><Square />停止</Button></>
        ) : (
          <Button size="sm" className="run-btn" disabled={!s.nodes.some((n) => n.kind === "workflow")} title="按连线顺序运行画布上的节点" onClick={() => askRun("运行整个画布", s.nodes.map((n) => n.id))}><Play />全部运行</Button>
        )}
        <Sep />
        <Tool label="移动画布（H）" on={s.tool === "pan"} onClick={() => s.set({ tool: "pan" })}><Hand /></Tool>
        <Tool label="框选（V）" on={s.tool === "select"} onClick={() => s.set({ tool: "select" })}><MousePointer2 /></Tool>
        <Sep />
        <Tool label="撤销（Ctrl+Z）" disabled={!s.past.length} onClick={s.undo}><Undo2 /></Tool>
        <Tool label="重做（Ctrl+Shift+Z）" disabled={!s.future.length} onClick={s.redo}><Redo2 /></Tool>
        <Sep />
        <Tool label="添加文字" onClick={() => s.addText(middle())}><Type /></Tool>
        <Tool label="添加素材" onClick={() => openFiles(middle())}><Upload /></Tool>
        <Tool label="自动排列" disabled={!s.nodes.length} onClick={() => { s.tidy(); requestAnimationFrame(fit); }}><Tidy /></Tool>
        <Sep />
        <Tool label="缩小" onClick={() => zoom(0.8)}><Minus /></Tool>
        <button type="button" title="恢复 100%" className="w-11 rounded text-center text-xs tabular-nums hover:bg-accent" onClick={() => zoom(1 / g().viewport.k)}>{Math.round(s.viewport.k * 100)}%</button>
        <Tool label="放大" onClick={() => zoom(1.25)}><Plus /></Tool>
        <Tool label="显示全部（F）" onClick={fit}><Maximize /></Tool>
        <Tool label={s.videoLoop ? "视频循环播放：已开启（点此关闭）" : "视频循环播放：已关闭（直播演示可开启）"} on={s.videoLoop} onClick={() => s.setVideoLoop(!s.videoLoop)}><Repeat /></Tool>
        <span className="relative"><Tool label={queue.open ? "隐藏任务队列" : "任务队列"} on={queue.open} onClick={() => queue.toggle()}><ListOrdered /></Tool>{queue.rows.length > 0 && <span className="pointer-events-none absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-info px-1 font-medium text-[10px] text-white tabular-nums">{queue.rows.length}</span>}</span>
        <Tool label={map ? "隐藏小地图" : "显示小地图"} on={map} onClick={() => { localStorage.setItem("map", map ? "0" : "1"); setMap(!map); }}><MapIcon /></Tool>
      </div>

      {queue.open && <QueuePanel q={queue} />}
      {map && s.nodes.length > 0 && <MiniMap bounds={bounds} host={ref} />}
      {menu && (
        <Float at={menu.screen} host={ref} w={190} h={menu.node ? 295 : 205}>
          {menu.node ? <>
            {saveable && <Item icon={<Download />} label={`${saveable.type === "image" ? "图像" : typeName(saveable.type)}另存为`} onClick={() => void saveResult(saveable)} close={() => setMenu(null)} />}
            <Item icon={<FastForward />} label="运行到这里" disabled={!!s.batch} onClick={() => askRun("运行到这里", upstream(menu.node!, s.edges))} close={() => setMenu(null)} />
            {s.selected.length > 1 && <Item icon={<Play />} label={`运行选中的 ${s.selected.length} 个`} disabled={!!s.batch} onClick={() => askRun("运行选中的节点", s.selected)} close={() => setMenu(null)} />}
            <Item icon={<Copy />} label="再来一份" hint="Ctrl+D" onClick={() => s.duplicate(s.selected)} close={() => setMenu(null)} />
            <Item label="复制" hint="Ctrl+C" onClick={() => s.copy(s.selected)} close={() => setMenu(null)} />
            <Item label={s.nodes.find((n) => n.id === menu.node)?.collapsed ? "展开" : "收起"} onClick={() => { const c = s.nodes.find((n) => n.id === menu.node)?.collapsed; s.selected.forEach((id) => s.patch(id, { collapsed: !c })); }} close={() => setMenu(null)} />
            <Item icon={<Trash2 />} label={s.selected.length > 1 ? `删除 ${s.selected.length} 个节点` : "删除"} hint="Del" danger onClick={() => s.remove(s.selected)} close={() => setMenu(null)} />
          </> : <>
            <Item icon={<Plus />} label="添加工作流" hint="Tab" onClick={() => openPicker(menu)} close={() => setMenu(null)} />
            <Item icon={<Upload />} label="添加素材" onClick={() => openFiles(menu.world)} close={() => setMenu(null)} />
            <Item icon={<Type />} label="添加文字" onClick={() => s.addText(menu.world)} close={() => setMenu(null)} />
            <Item label="粘贴" hint="Ctrl+V" disabled={!s.clipboard} onClick={() => s.paste(menu.world)} close={() => setMenu(null)} />
            <Item icon={<Maximize />} label="显示全部" hint="F" onClick={fit} close={() => setMenu(null)} />
          </>}
        </Float>
      )}
      <AlertDialog open={!!ask} onOpenChange={(o) => !o && setAsk(null)}>
        <AlertDialogPopup className="max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>{ask?.title}</AlertDialogTitle>
            <AlertDialogDescription>{ask?.need.length ? `有 ${ask.need.length} 个节点没跑过或输入变了，共 ${ask.all.length} 个可运行。` : `${ask?.all.length} 个节点都是最新的，重跑会得到新的结果。`}按连线顺序进行，每个节点都会消耗算力。旧结果会保留。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="ghost" onClick={() => setAsk(null)}>取消</Button>
            {ask && ask.need.length !== ask.all.length && <Button variant={ask.need.length ? "outline" : "default"} onClick={() => start(ask.all)}>全部重跑 {ask.all.length} 个</Button>}
            {ask && ask.need.length > 0 && <Button onClick={() => start(ask.need)}>{ask.need.length === ask.all.length ? `运行 ${ask.all.length} 个` : `只跑需要的 ${ask.need.length} 个`}</Button>}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {picker && <PickerBox p={picker} host={ref} onPick={pick} />}
      <input ref={file} hidden multiple type="file" accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,audio/mpeg,audio/wav,audio/mp4" onChange={(e) => { void s.addFiles([...(e.target.files ?? [])], filesAt); e.target.value = ""; }} />
    </div>
  );
}

const Sep = () => <span className="mx-1 h-5 w-px bg-border" />;
function Tool({ label, on, disabled, onClick, children }: { label: string; on?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return <Button size="icon-sm" variant={on ? "secondary" : "ghost"} className="dock-btn" title={label} aria-label={label} aria-pressed={on} disabled={disabled} onClick={onClick}>{children}</Button>;
}
function Float({ at, host, w, h, children }: { at: Pt; host: React.RefObject<HTMLDivElement | null>; w: number; h: number; children: React.ReactNode }) {
  const r = host.current!.getBoundingClientRect();
  return <div data-float className="pop absolute z-20 rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg" style={{ width: w, left: Math.max(8, Math.min(at.x, r.width - w - 8)), top: Math.max(8, Math.min(at.y, r.height - h - 8)) }}>{children}</div>;
}
function Item({ icon, label, hint, danger, disabled, onClick, close }: { icon?: React.ReactNode; label: string; hint?: string; danger?: boolean; disabled?: boolean; onClick: () => void; close: () => void }) {
  return (
    <button type="button" disabled={disabled} className={cn("menu-item flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-45 [&_svg]:size-4", danger && "text-destructive-foreground")} onClick={() => { close(); onClick(); }}>
      <span className="grid w-4 place-items-center">{icon}</span><span className="flex-1">{label}</span>{hint && <span className="text-muted-foreground text-xs">{hint}</span>}
    </button>
  );
}
function PickerBox({ p, host, onPick }: { p: Picker; host: React.RefObject<HTMLDivElement | null>; onPick: (w: Workflow) => void }) {
  const all = useStore((s) => s.workflows);
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const list = useMemo(() => all.filter((w) => w.status === "ready" && (!p.type || workflowPorts(w).some((x) => x.type === p.type)) && (w.name + w.category).toLowerCase().includes(q.trim().toLowerCase())), [all, p.type, q]);
  return (
    <Float at={p.screen} host={host} w={280} h={340}>
      <div className="relative">
        <Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
        <input
          autoFocus aria-label="搜索工作流" placeholder={p.type ? `接这${p.type === "image" ? "张" : "段"}${typeName(p.type)}的工作流` : "搜索工作流"} value={q} className="w-full rounded-lg bg-transparent py-2 pr-2 pl-9 text-sm outline-none"
          onChange={(e) => { setQ(e.target.value); setI(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setI((x) => Math.min(x + 1, list.length - 1)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); }
            if (e.key === "Enter" && list[i]) onPick(list[i]);
          }}
        />
      </div>
      <div className="max-h-72 overflow-y-auto border-t pt-1" data-canvas-no-zoom>
        {list.map((w, k) => (
          <button key={w.id} type="button" ref={(el) => { if (k === i) el?.scrollIntoView({ block: "nearest" }); }} className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", k === i && "bg-accent")} onPointerMove={() => setI(k)} onClick={() => onPick(w)}>
            <MediaIcon type={w.output} className="shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 truncate">{w.name.split("丨")[0]}</span><span className="truncate text-muted-foreground text-xs">{w.name.split("丨")[1]}</span>
          </button>
        ))}
        {!list.length && <p className="p-3 text-center text-muted-foreground text-sm">没有合适的工作流</p>}
      </div>
    </Float>
  );
}
function MiniMap({ bounds, host }: { bounds: (pad?: number) => { x0: number; y0: number; x1: number; y1: number } | null; host: React.RefObject<HTMLDivElement | null> }) {
  const s = useStore();
  const active = useRef(false);
  const b = bounds(80), r = host.current?.getBoundingClientRect();
  if (!b || !r) return null;
  const v = s.viewport, vx0 = -v.x / v.k, vy0 = -v.y / v.k, vw = r.width / v.k, vh = r.height / v.k;
  const x0 = Math.min(b.x0, vx0), y0 = Math.min(b.y0, vy0), w = Math.max(b.x1, vx0 + vw) - x0, h = Math.max(b.y1, vy0 + vh) - y0;
  const move = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!active.current) return;
    const m = e.currentTarget.getScreenCTM()!.inverse(), p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    s.set({ viewport: { k: v.k, x: r.width / 2 - p.x * v.k, y: r.height / 2 - p.y * v.k } });
  };
  return (
    <svg data-float aria-label="小地图" role="img" viewBox={`${x0} ${y0} ${w} ${h}`} className="absolute right-4 bottom-4 h-28 w-44 cursor-pointer rounded-xl border bg-popover/90 shadow-sm backdrop-blur max-[1100px]:hidden" onPointerDown={(e) => { active.current = true; e.currentTarget.setPointerCapture(e.pointerId); move(e); }} onPointerMove={move} onLostPointerCapture={() => { active.current = false; }}>
      {s.nodes.map((n) => <rect key={n.id} x={n.x} y={n.y} width={nodeW(n)} height={host.current?.querySelector<HTMLElement>(`[data-node-id="${n.id}"]`)?.offsetHeight ?? 300} rx={24} className={s.selected.includes(n.id) ? "fill-foreground" : "fill-muted-foreground/50"} />)}
      <rect x={vx0} y={vy0} width={vw} height={vh} className="fill-none stroke-foreground" strokeWidth={Math.max(w / 176, h / 112) * 1.2} rx={8} />
    </svg>
  );
}
