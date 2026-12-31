import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { nanoid } from "nanoid";
import { api, ApiError, assetUrl, saveAsset, type OutputItem, type Connection, type MediaType, type ProItem, type ProjectFile, type Stage, type TaskInput, type Workflow } from "./api";
import { affected, order } from "./plan";
import { modeOf, shotError, shotSeconds, shotText, slotsOf, totalSeconds } from "./shots";
import { trimError, trimOf } from "./trim";
import type { ViewportTransform } from "@/canvas/infinite-canvas";

export type Result = { id: string; type: MediaType; url: string | null; label: string; demo?: boolean; text?: string; tag?: string };
export type RunState = { status: "idle" | "queued" | "running" | "done" | "failed" | "cancelled" | "unknown"; taskId?: string; progress?: number | null; stage?: Stage | null; ahead?: number; message?: string };
export type NodeData = {
  id: string; kind: "workflow" | "asset" | "pro"; x: number; y: number; title: string; workflowId?: string; def?: Workflow;
  pro?: { heading: string; items: ProItem[]; state?: "loading" | "failed" | "ok" };
  prompt: string; options: Record<string, string>; refs: string[]; refNames: Record<string, string>;
  results: Result[]; current: number; run: RunState; ranWith?: string; collapsed?: boolean; loop?: boolean; masks?: Record<string, { asset: string; src: string }>; w?: number; h?: number; // w 卡片宽，h 预览区高
};
/** 主体的摆放：中线、底边、高度，都是占背景的比例 */
export type Place = { cx: number; by: number; s: number };
export type Box = { x: number; y: number; w: number; h: number; type: "obj" | "text"; text: string; desc: string };
export type Edge = { id: string; from: string; to: string; port: string };
export type Port = { key: string; type: MediaType; label: string };
type Snap = { nodes: NodeData[]; edges: Edge[] };
export type Pt = { x: number; y: number };
export const NODE_W = 320;
export const nodeW = (n: NodeData) => n.w ?? NODE_W;
export const PROMPT = "prompt";

type State = {
  connection: Connection; live: boolean;
  workflows: Workflow[]; workflowError: string | null;
  projectId: string | null; projectName: string;
  nodes: NodeData[]; edges: Edge[]; viewport: ViewportTransform; selected: string[];
  focus: string | null;
  tool: "pan" | "select"; past: Snap[]; future: Snap[]; clipboard: Snap | null;
  saveState: "saved" | "saving" | "error"; saveError: string | null; notice: string | null; preview: Result | null; previewNode: string | null;
  videoLoop: boolean; setVideoLoop: (on: boolean) => void;
  set: (p: Partial<State>) => void;
  mark: () => void;
  undo: () => void;
  redo: () => void;
  patch: (id: string, p: Partial<NodeData>) => void;
  addWorkflow: (w: Workflow, at: Pt) => string;
  addText: (at: Pt) => void;
  loadPro: (id: string, fresh?: boolean) => Promise<void>;
  addFiles: (files: File[], at: Pt) => Promise<void>;
  remove: (ids: string[]) => void;
  copy: (ids: string[]) => void;
  paste: (at?: Pt) => void;
  duplicate: (ids: string[]) => void;
  tidy: () => void;
  connect: (from: string, to: string, port: string) => boolean;
  disconnect: (id: string) => void;
  addRef: (id: string, type?: MediaType) => string | null;
  removeRef: (id: string, key: string) => void;
  setMode: (id: string, mode: string) => void;
  run: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  batch: { waiting: string[]; active: string[]; total: number; finished: number; failed: number } | null;
  plan: (ids: string[]) => { all: string[]; need: string[] };
  runMany: (ids: string[]) => Promise<void>;
  stopBatch: () => void;
  skip: (id: string) => void; // 批量里还没开始的，不跑了
  guide: boolean; // 同步公模库的引导
  outputs: OutputItem[];
  loadOutputs: () => Promise<void>;
  addAsset: (r: { name: string; type: MediaType; label: string }, at: Pt) => void;
  loadWorkflows: () => Promise<void>;
  syncConnection: () => Promise<void>;
  open: (id: string) => Promise<void>;
  close: () => Promise<void>;
};

const TYPE_NAME: Record<MediaType, string> = { image: "图片", video: "视频", audio: "音频", text: "文字" };
export const typeName = (t: MediaType) => TYPE_NAME[t];
export const isBusy = (n: NodeData) => n.run.status === "queued" || n.run.status === "running";
const promptPort = (w?: Workflow): Port[] => (w?.hasPrompt ? [{ key: PROMPT, type: "text", label: "提示词" }] : []);
/** 可以一个个加的参考：主类型在前，其余（参考视频、参考音频）跟在后面 */
export const refGroups = (w: Workflow) => (w.dynamic ? [{ type: w.dynamic.type, max: w.dynamic.max, label: w.dynamic.label }, ...(w.dynamic.more ?? [])] : []);
/** 参考口的类型写在编号前缀里：ref_ 主类型，refv_ 视频，refa_ 音频 */
export const refType = (w: Workflow, key: string): MediaType => (key.startsWith("refv_") ? "video" : key.startsWith("refa_") ? "audio" : (w.dynamic?.type ?? "image"));
const refPrefix = (w: Workflow, t: MediaType) => (t === w.dynamic?.type ? "ref_" : t === "video" ? "refv_" : "refa_");
/** 同类参考里排第几、叫什么 */
export const refInfo = (n: NodeData, w: Workflow, key: string) => {
  const t = refType(w, key), g = refGroups(w).find((x) => x.type === t);
  return { type: t, index: n.refs.filter((k) => refType(w, k) === t).indexOf(key), label: g?.label ?? "参考" };
};
export const workflowPorts = (w: Workflow): Port[] => [...promptPort(w), ...w.inputs, ...refGroups(w).map((g, i) => ({ key: i ? "*" + g.type : "*", type: g.type, label: g.label }))];
export const ports = (n: NodeData, w?: Workflow): Port[] => [
  ...promptPort(w),
  ...(w?.inputs ?? []),
  ...(w?.director ? [...modeOf(n, w.director).ports, ...n.refs.flatMap((k, i) => slotsOf(modeOf(n, w.director!), k).map((x) => ({ key: x.port, type: x.type, label: `镜头 ${i + 1}` })))] : w?.dynamic ? n.refs.map((k) => { const r = refInfo(n, w, k); return { key: k, type: r.type, label: n.refNames[k] || `${r.label} ${r.index + 1}` }; }) : []),
];
/** 反推结果常带代码框标记，接到提示词时去掉 */
export const cleanText = (t: string) => t.replace(/^\s*```[^\n]*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
/** 上游文字 + 本节点补充 */
export function fullPrompt(n: NodeData, nodes: NodeData[], edges: Edge[]) {
  const e = edges.find((x) => x.to === n.id && x.port === PROMPT);
  const up = e ? cleanText(currentResult(nodes.find((x) => x.id === e.from))?.text ?? "") : "";
  return [up, n.prompt.trim()].filter(Boolean).join("\n");
}
export const currentResult = (n?: NodeData) => n?.results[n.current];
export const outputType = (n: NodeData, w?: Workflow): MediaType => w?.output ?? n.results[0]?.type ?? "image";
export const isLooping = (n: NodeData | undefined, global: boolean) => n?.loop ?? global;
/** 优先用当前实例的；没连时用节点自带的说明，旧项目再退到内置目录 */
let builtin: Workflow[] = [];
export const findWorkflow = (n: NodeData | undefined, list: Workflow[]) => list.find((w) => w.id === n?.workflowId) ?? n?.def ?? builtin.find((w) => w.id === n?.workflowId);

export function parsePlace(v?: string): Place {
  try {
    const p = JSON.parse(v ?? "") as Place;
    if ([p.cx, p.by, p.s].every(Number.isFinite)) return p;
  } catch { /* 没摆过 */ }
  return { cx: 0.5, by: 1, s: 0.75 };
}
type Size = { w: number; h: number };
export function placeRect(p: Place, b: Size, f: Size) {
  const h = Math.min(p.s, ((b.w / b.h) * f.h) / f.w), w = (h * b.h * f.w) / f.h / b.w; // 太宽就缩到正好放下
  const c = (v: number, m: number) => Math.min(Math.max(v, 0), Math.max(0, m));
  return { x: c(p.cx - w / 2, 1 - w), y: c(p.by - h, 1 - h), w, h };
}
export const imageSize = (url: string | null) => new Promise<Size>((ok, bad) => {
  const i = new Image();
  i.onload = () => (i.naturalWidth ? ok({ w: i.naturalWidth, h: i.naturalHeight }) : bad(new Error("图片打不开")));
  i.onerror = () => bad(new Error("图片打不开"));
  i.src = assetUrl(url) ?? "";
});
/** 视频多少秒；读不出来给 null，不拦着 */
const mediaSeconds = (url: string | null) => new Promise<number | null>((ok) => {
  const src = assetUrl(url);
  if (!src) return ok(null);
  const v = document.createElement("video");
  const end = (x: number | null) => { clearTimeout(t); v.removeAttribute("src"); ok(x); };
  const t = setTimeout(() => end(null), 5000);
  v.preload = "metadata";
  v.onloadedmetadata = () => end(Number.isFinite(v.duration) ? v.duration : null);
  v.onerror = () => end(null);
  v.src = src;
});
/** 另存为：文件名用节点名加时间 */
export async function saveResult(r: Result) {
  if (!r.url || r.demo) return;
  const d = new Date(), two = (n: number) => String(n).padStart(2, "0");
  const base = r.label.replace(/\.(png|jpe?g|webp|mp4|webm|mp3|wav|m4a|flac)$/i, "").replace(" · ", "-");
  try {
    if (await saveAsset(r.url.replace(/^\/api\/assets\//, ""), `${base}_${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}`)) useStore.setState({ notice: "已保存" });
  } catch (e) {
    useStore.setState({ notice: (e as Error).message });
  }
}
/** 参数当前值：没动过或旧项目里没有的用默认 */
export const optionValue = (n: NodeData, o: { key: string; values: string[] }) => n.options[o.key] ?? o.values[0] ?? "";

/** 本次输入的指纹：用来判断“输入已变化” */
export function signature(n: NodeData, nodes: NodeData[], edges: Edge[]) {
  const ins = edges.filter((e) => e.to === n.id).map((e) => { const f = nodes.find((x) => x.id === e.from), r = currentResult(f), t = f && trimOf(f, r?.type); return [e.port, r?.id ?? null, r?.text ?? null, ...(t ? [t] : [])]; }).sort();
  return JSON.stringify([n.prompt, n.options, n.refs, n.refNames, ins, ...(n.masks && Object.keys(n.masks).length ? [n.masks] : [])]);
}
export const projectFile = (): ProjectFile => {
  const { projectName, nodes, edges, viewport } = useStore.getState();
  const cover = [...nodes].filter((n) => n.kind !== "pro").reverse().map(currentResult).find((r) => r?.url && (r.type === "image" || r.demo))?.url ?? null;
  return { version: 1, name: projectName, nodes, edges, viewport, cover };
};

function demoImage(title: string, seed: string) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) % 360;
  const safe = title.replace(/[<>&"']/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="hsl(${h} 22% 86%)"/><circle cx="${200 + (h % 240)}" cy="190" r="110" fill="hsl(${(h + 40) % 360} 30% 74%)"/><text x="32" y="350" font-family="sans-serif" font-size="26" fill="#333">演示结果 · ${safe}</text></svg>`;
  return "data:image/svg+xml;utf8," + encodeURIComponent(svg);
}

/** 连上后在后台先把介绍素材取到本机，点开时就不用等 */
let fetching = 0;
async function prefetch(list: Workflow[]) {
  const mine = ++fetching;
  const jobs = list.filter((w) => w.pro).flatMap((w) => w.pro!.items.map((m, i) => ({ id: w.id, i, heavy: m.type === "video" })));
  jobs.sort((a, b) => Number(a.heavy) - Number(b.heavy));
  for (const j of jobs) {
    // 有任务在跑就等等，不跟生成结果抢带宽
    while (mine === fetching && useStore.getState().nodes.some(isBusy)) await new Promise((r) => setTimeout(r, 2000));
    if (mine !== fetching || !useStore.getState().live) return;
    await api.pro(j.id, j.i).catch(() => {});
  }
}
const polling = new Set<string>();
async function poll(id: string, taskId: string) {
  if (polling.has(taskId)) return;
  polling.add(taskId);
  const g = () => useStore.getState();
  let misses = 0;
  try {
    for (;;) {
      const n = g().nodes.find((x) => x.id === id);
      if (!n || n.run.taskId !== taskId) return;
      try {
        const t = await api.task(taskId);
        misses = 0;
        const cur = g().nodes.find((x) => x.id === id);
        if (!cur || cur.run.taskId !== taskId) return;
        if (t.status === "failed") return g().patch(id, { run: { status: "failed", message: t.message ?? "执行失败" } });
        if (t.status === "done" && t.results) {
          if (t.warn) useStore.setState({ notice: t.warn });
          void g().loadOutputs();
          const list = t.results.map((x, i): Result => ({ id: taskId + "-" + i, type: x.type, url: x.name ?? null, text: x.text, label: x.label ? `${cur.title} · ${x.label}` : cur.title, tag: x.label ?? undefined }));
          return g().patch(id, { results: [...cur.results, ...list], current: cur.results.length, run: { status: "done" } });
        }
        if (t.status === "done") {
          const w = findWorkflow(cur, g().workflows);
          const r: Result = { id: taskId, type: t.output, label: cur.title, demo: true, url: t.output === "image" || t.output === "video" ? demoImage(w?.name ?? cur.title, taskId) : null };
          return g().patch(id, { results: [...cur.results, r], current: cur.results.length, run: { status: "done" } });
        }
        if (t.status === "cancelled") return g().patch(id, { run: { status: "cancelled", message: "已取消" } });
        g().patch(id, { run: { status: t.status, taskId, progress: t.progress, stage: t.stage, ahead: t.ahead } });
      } catch (e) {
        if (e instanceof ApiError && e.code === "UNKNOWN_TASK") return g().patch(id, { run: { status: "unknown", message: e.message } });
        // 断线只重查，不重提；重新连上后会接着查
        if (e instanceof ApiError && e.code === "OTHER_INSTANCE") return g().patch(id, { run: { status: "unknown", taskId, message: e.message } });
        if (++misses >= 20) return g().patch(id, { run: { status: "unknown", taskId, message: "连接断了，重新连上这台实例后会接着取结果" } });
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    polling.delete(taskId);
  }
}

// 撤销只还原布局、连线和参数；已经生成的结果和正在跑的任务不回退
const restore = (snap: Snap, now: NodeData[]): Snap => ({
  edges: snap.edges,
  nodes: snap.nodes.map((n) => {
    const c = now.find((x) => x.id === n.id);
    return c ? { ...n, results: c.results, current: c.current, run: c.run, ranWith: c.ranWith } : isBusy(n) ? { ...n, run: { status: "idle" } } : n;
  }),
});
const skipped = new Set<string>();
let repump = () => {};
const blank = { nodes: [], edges: [], viewport: { x: 60, y: 40, k: 1 }, selected: [], past: [], future: [], preview: null, previewNode: null, batch: null, focus: null };
let dirty = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let chain: Promise<void> = Promise.resolve();
export function flush(): Promise<void> {
  clearTimeout(timer);
  const id = useStore.getState().projectId;
  if (!dirty || !id) return chain;
  dirty = false;
  const file = projectFile();
  useStore.setState({ saveState: "saving" });
  // 串行保存，避免旧内容晚到覆盖新内容
  chain = chain.then(() => api.saveProject(id, file)).then(
    () => useStore.setState({ saveState: "saved", saveError: null }),
    (e) => { dirty = true; useStore.setState({ saveState: "error", saveError: (e as Error).message }); },
  );
  return chain;
}

export const useStore = create<State>((set, get) => ({
  connection: { connected: false }, live: false,
  workflows: [], workflowError: null, projectId: null, projectName: "", ...blank, tool: "pan", clipboard: null,
  saveState: "saved", saveError: null, notice: null,
  videoLoop: localStorage.getItem("video.loop") === "1",
  setVideoLoop: (on) => { localStorage.setItem("video.loop", on ? "1" : "0"); set({ videoLoop: on }); },
  set: (p) => set(p),
  mark: () => set((s) => ({ past: [...s.past.slice(-59), { nodes: s.nodes, edges: s.edges }], future: [] })),
  undo: () => {
    const s = get(), prev = s.past.at(-1);
    if (!prev) return;
    const running = s.nodes.filter((n) => isBusy(n) && !prev.nodes.some((x) => x.id === n.id));
    if (running.length) return set({ notice: "任务还在运行，先取消再撤销" });
    set({ ...restore(prev, s.nodes), past: s.past.slice(0, -1), future: [{ nodes: s.nodes, edges: s.edges }, ...s.future], selected: [] });
  },
  redo: () => {
    const s = get(), next = s.future[0];
    if (next) set({ ...restore(next, s.nodes), future: s.future.slice(1), past: [...s.past, { nodes: s.nodes, edges: s.edges }], selected: [] });
  },
  patch: (id, p) => set((s) => ({ nodes: s.nodes.map((n) => (n.id === id ? { ...n, ...p } : n)) })),
  addWorkflow: (w, at) => {
    if (w.status !== "pro") get().mark();
    if (w.status === "pro" && w.pro) {
      const had = get().nodes.find((x) => x.kind === "pro" && x.workflowId === w.id);
      if (had) {
        set({ selected: [had.id], focus: had.id });
        if (had.pro?.state !== "ok") void get().loadPro(had.id);
        return had.id;
      }
      get().mark();
      const n: NodeData = { id: nanoid(8), kind: "pro", ...at, w: 1120, title: w.name.split("丨")[0], workflowId: w.id, pro: { ...w.pro, state: "loading" }, prompt: "", options: {}, refs: [], refNames: {}, results: [], current: 0, run: { status: "idle" } };
      set((s) => ({ nodes: [...s.nodes, n], selected: [n.id], focus: n.id }));
      void get().loadPro(n.id);
      return n.id;
    }
    const refs = w.dynamic ? Array.from({ length: w.dynamic.start }, () => "ref_" + nanoid(6)) : [];
    const n: NodeData = { id: nanoid(8), kind: "workflow", ...at, title: w.name.split("丨")[0], workflowId: w.id, def: w, ...(w.director ? { w: 420 } : {}), prompt: "", options: Object.fromEntries((w.options ?? []).map((o) => [o.key, o.values[0]])), refs, refNames: {}, results: [], current: 0, run: { status: "idle" } };
    set((s) => ({ nodes: [...s.nodes, n], selected: [n.id] }));
    return n.id;
  },
  loadPro: async (id, fresh) => {
    const n = get().nodes.find((x) => x.id === id);
    if (!n?.pro || !n.workflowId) return;
    const pro = n.pro, wid = n.workflowId;
    get().patch(id, { pro: { ...pro, state: "loading" } });
    let ok = true;
    const one = async (i: number) => {
      try {
        const { name } = await api.pro(wid, i, fresh);
        if (!name) return void (ok = false);
        const cur = get().nodes.find((x) => x.id === id);
        // 来一个显示一个
        if (cur) get().patch(id, { results: [...cur.results.filter((r) => r.id !== "pro-" + i), { id: "pro-" + i, type: pro.items[i].type, url: name, label: pro.items[i].caption }] });
      } catch {
        ok = false;
      }
    };
    const idx = pro.items.map((_, i) => i), light = idx.filter((i) => pro.items[i].type !== "video");
    await Promise.all(light.map(one)); // 图片先出，视频随后
    await Promise.all(idx.filter((i) => !light.includes(i)).map(one));
    const cur = get().nodes.find((x) => x.id === id);
    if (cur?.pro) get().patch(id, { pro: { ...cur.pro, state: ok ? "ok" : "failed" } });
  },
  addText: (at) => {
    get().mark();
    const id = nanoid(8);
    const n: NodeData = { id, kind: "asset", ...at, title: "文字", prompt: "", options: {}, refs: [], refNames: {}, results: [{ id: "text-" + id, type: "text", url: null, text: "", label: "文字" }], current: 0, run: { status: "idle" } };
    set((s) => ({ nodes: [...s.nodes, n], selected: [id] }));
  },
  addFiles: async (files, at) => {
    let i = 0;
    for (const f of files) {
      try {
        const a = await api.upload(f);
        if (!i) get().mark();
        const type = a.type.split("/")[0] as MediaType;
        const n: NodeData = { id: nanoid(8), kind: "asset", x: at.x + i * 30, y: at.y + i * 30, title: f.name, prompt: "", options: {}, refs: [], refNames: {}, results: [{ id: a.name, type, url: a.name, label: f.name }], current: 0, run: { status: "idle" } };
        set((s) => ({ nodes: [...s.nodes, n], selected: [n.id] }));
        i++;
      } catch (e) {
        set({ notice: `${f.name}：${(e as Error).message}` });
      }
    }
  },
  remove: (ids) => {
    const s = get();
    if (!ids.length) return;
    if (s.nodes.some((n) => ids.includes(n.id) && isBusy(n))) return set({ notice: "任务还在运行，先取消再删除" });
    s.mark();
    set({ nodes: s.nodes.filter((n) => !ids.includes(n.id)), edges: s.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to)), selected: [] });
  },
  copy: (ids) => {
    const s = get();
    if (ids.length) set({ clipboard: { nodes: s.nodes.filter((n) => ids.includes(n.id)), edges: s.edges.filter((e) => ids.includes(e.to)) } });
  },
  paste: (at) => {
    const s = get(), c = s.clipboard;
    if (!c?.nodes.length) return;
    s.mark();
    const map = new Map(c.nodes.map((n) => [n.id, nanoid(8)]));
    const ox = Math.min(...c.nodes.map((n) => n.x)), oy = Math.min(...c.nodes.map((n) => n.y));
    const dx = at ? at.x - ox : 40, dy = at ? at.y - oy : 40;
    // 复制参数和连线，不带历史结果；素材节点保留素材
    const nodes = c.nodes.map((n): NodeData => ({ ...n, id: map.get(n.id)!, x: n.x + dx, y: n.y + dy, ...(n.kind === "workflow" ? { results: [], current: 0, ranWith: undefined } : {}), run: { status: "idle" } }));
    const edges = c.edges.filter((e) => map.has(e.from) || s.nodes.some((n) => n.id === e.from)).map((e) => ({ ...e, id: nanoid(8), from: map.get(e.from) ?? e.from, to: map.get(e.to)! }));
    set({ nodes: [...s.nodes, ...nodes], edges: [...s.edges, ...edges], selected: nodes.map((n) => n.id) });
  },
  duplicate: (ids) => {
    const old = get().clipboard;
    get().copy(ids);
    get().paste();
    set({ clipboard: old });
  },
  tidy: () => {
    const s = get();
    if (!s.nodes.length) return;
    s.mark();
    const depth = new Map<string, number>();
    const d = (id: string): number => {
      if (depth.has(id)) return depth.get(id)!;
      depth.set(id, 0);
      const v = Math.max(-1, ...s.edges.filter((e) => e.to === id).map((e) => d(e.from))) + 1;
      depth.set(id, v);
      return v;
    };
    s.nodes.forEach((n) => d(n.id));
    const colY: Record<number, number> = {}, colX: Record<number, number> = {};
    const wide: Record<number, number> = {};
    for (const n of s.nodes) { const c = depth.get(n.id)!; wide[c] = Math.max(wide[c] ?? 0, nodeW(n)); }
    for (let c = 0, x = 0; c in wide; c++) { colX[c] = x; x += wide[c] + 80; }
    const x0 = Math.min(...s.nodes.map((n) => n.x)), y0 = Math.min(...s.nodes.map((n) => n.y));
    const pos = new Map<string, Pt>();
    for (const n of [...s.nodes].sort((a, b) => a.y - b.y)) {
      const c = depth.get(n.id)!;
      const h = document.querySelector<HTMLElement>(`[data-node-id="${n.id}"]`)?.offsetHeight ?? 320;
      pos.set(n.id, { x: x0 + (colX[c] ?? 0), y: y0 + (colY[c] ?? 0) });
      colY[c] = (colY[c] ?? 0) + h + 40;
    }
    set({ nodes: s.nodes.map((n) => ({ ...n, ...pos.get(n.id)! })) });
  },
  connect: (from, to, port) => {
    const s = get();
    const a = s.nodes.find((n) => n.id === from), b = s.nodes.find((n) => n.id === to);
    if (!a || !b || from === to) return false;
    const target = ports(b, findWorkflow(b, s.workflows)).find((p) => p.key === port);
    const t = outputType(a, findWorkflow(a, s.workflows));
    if (!target) return false;
    const no = (notice: string) => (set({ notice }), false);
    if (target.type !== t) return no(`「${target.label}」要接${typeName(target.type)}，这里是${typeName(t)}`);
    if (isBusy(b)) return no("任务运行中，先等它完成再改连线");
    const seen = new Set<string>(), stack = [to];
    while (stack.length) {
      const c = stack.pop()!;
      if (c === from) return no("不能连成环");
      if (seen.has(c)) continue;
      seen.add(c);
      s.edges.filter((e) => e.from === c).forEach((e) => stack.push(e.to));
    }
    s.mark();
    set({ edges: [...s.edges.filter((e) => !(e.to === to && e.port === port)), { id: nanoid(8), from, to, port }] });
    return true;
  },
  disconnect: (id) => {
    get().mark();
    set((s) => ({ edges: s.edges.filter((e) => e.id !== id) }));
  },
  addRef: (id, type) => {
    const n = get().nodes.find((x) => x.id === id), w = findWorkflow(n, get().workflows);
    const g = w && refGroups(w).find((x) => x.type === (type ?? w.dynamic?.type));
    if (!n || !w?.dynamic || !g || n.refs.filter((k) => refType(w, k) === g.type).length >= g.max) return null;
    get().mark();
    const key = refPrefix(w, g.type) + nanoid(6);
    get().patch(id, { refs: [...n.refs, key] });
    return key;
  },
  removeRef: (id, key) => {
    const n = get().nodes.find((x) => x.id === id);
    if (!n || n.refs.length <= 1) return;
    get().mark();
    const { [key]: _, ...names } = n.refNames;
    get().patch(id, { refs: n.refs.filter((k) => k !== key), refNames: names });
    set((s) => ({ edges: s.edges.filter((e) => !(e.to === id && (e.port === key || e.port.startsWith(key + ":")))) }));
  },
  // 换模式：新模式接不了的线断开，可撤销
  setMode: (id, mode) => {
    const n = get().nodes.find((x) => x.id === id), w = findWorkflow(n, get().workflows);
    if (!n || !w?.director || isBusy(n) || modeOf(n, w.director).key === mode) return;
    get().mark();
    get().patch(id, { options: { ...n.options, mode } });
    const next = get().nodes.find((x) => x.id === id)!, ok = new Set(ports(next, w).map((p) => p.key));
    set((s) => ({ edges: s.edges.filter((e) => e.to !== id || ok.has(e.port)) }));
  },
  run: async (id) => {
    const s = get();
    const n = s.nodes.find((x) => x.id === id), w = findWorkflow(n, s.workflows);
    if (!n || !w || isBusy(n)) return;
    if (!s.live) return s.patch(id, { run: { ...n.run, status: n.run.status === "unknown" ? "unknown" : "failed", message: "还没连实例。点右上角“连接云平台”，选一台点“使用这台”" } });
    const linked = (k: string) => s.edges.find((e) => e.to === id && e.port === k);
    const source = (e: Edge) => s.nodes.find((x) => x.id === e.from);
    const fail = (message: string) => s.patch(id, { run: { status: "failed", message } });
    if (n.run.status === "unknown" && n.run.taskId && !confirm("上一次的结果还没取回，重新生成会再花一次算力。继续吗？")) return;
    const job: TaskInput = { clientTaskId: "", workflowId: w.id, inputs: {}, masks: {}, trims: {}, refs: [], prompt: fullPrompt(n, s.nodes, s.edges), options: { ...Object.fromEntries((w.options ?? []).map((o) => [o.key, optionValue(n, o)])), ...n.options } };
    const te = linked(PROMPT);
    if (te && !currentResult(source(te))?.text?.trim()) return fail(currentResult(source(te)) ? `「${source(te)?.title}」是空的` : `先运行「${source(te)?.title}」`);
    const asset = (e: Edge) => {
      const r = currentResult(source(e));
      if (!r?.url || r.demo) return null;
      return r.url.replace(/^\/api\/assets\//, "");
    };
    for (const p of w.inputs) {
      const e = linked(p.key);
      if (!e && p.optional) continue;
      if (!e) return fail(`「${p.label}」还没有连素材`);
      if (!currentResult(source(e))) return fail(`先运行「${source(e)?.title}」`);
      const a = asset(e);
      if (!a && s.live) return fail(`「${source(e)?.title}」还是演示结果，请重新生成`);
      if (a) job.inputs[p.key] = a;
      const from = source(e)!, t = trimOf(from, p.type);
      if (t) {
        const why = trimError(p.type, t);
        if (why) return fail(`「${from.title}」${why}`);
        job.trims[p.key] = t;
      }
      if (p.mask) {
        const m = n.masks?.[p.key], cur = currentResult(source(e))!.id;
        if (m && m.src !== cur) return fail(`「${p.label}」换了，点它右边的画笔重新涂`);
        if (!m && p.mask === "required") return fail(`点「${p.label}」右边的画笔，涂出要处理的区域`);
        if (m) job.masks[p.key] = m.asset;
      }
    }
    if (w.director) {
      const why = shotError(n, w.director, (k) => !!linked(k));
      if (why) return fail(why);
      const m = modeOf(n, w.director);
      // 素材要已经有真结果；导演台自己读文件，不走截取
      const take = (port: string, audio = false): string | Error | null => {
        const e = linked(port);
        if (!e) return null;
        const src = source(e)!, r = currentResult(src);
        if (!r) return new Error(`先运行「${src.title}」`);
        const name = asset(e);
        if (!name) return new Error(`「${src.title}」还是演示结果，请重新生成`);
        const t = trimOf(src, r.type);
        if (t && !audio) return new Error(`导演台不支持「${src.title}」的截取设置，清空再试`);
        if (t) {
          const bad = trimError(r.type, t);
          if (bad) return new Error(`「${src.title}」${bad}`);
          job.trims[port] = t;
        }
        return name;
      };
      for (const p of m.ports) {
        const x = take(p.key, p.key === "in_audio");
        if (x instanceof Error) return fail(x.message);
        if (x) job.inputs[p.key] = x;
      }
      job.shots = [];
      for (const k of n.refs) {
        const shot: NonNullable<TaskInput["shots"]>[number] = { images: [], videos: [], audios: [], text: shotText(n, k), seconds: shotSeconds(n, k, w.director) };
        for (const slot of slotsOf(m, k)) {
          const x = take(slot.port);
          if (x instanceof Error) return fail(x.message);
          if (!x) continue;
          if (slot.kind === "start" || slot.kind === "end") shot[slot.kind] = x;
          else shot[slot.kind].push(x);
        }
        job.shots.push(shot);
      }
      const long = m.source ? await mediaSeconds(currentResult(source(linked("in_source")!))?.url ?? null) : null, sum = totalSeconds(n, w.director);
      if (long && sum > long + 0.5) return fail(`源视频只有 ${long.toFixed(1)} 秒，镜头合计 ${sum} 秒，缩短镜头`);
    } else if (w.dynamic) {
      const used = n.refs.map(linked).filter((e): e is Edge => !!e); // 空口不提交
      if (!used.length) return fail(w.dynamic.more?.length ? "至少连一个参考" : "至少连一张参考图");
      const miss = used.find((e) => !currentResult(source(e)));
      if (miss) return fail(`先运行「${source(miss)?.title}」`);
      for (const e of used) {
        const a = asset(e);
        if (!a && s.live) return fail(`「${source(e)?.title}」还是演示结果，请重新生成`);
        if (a) job.refs.push({ name: n.refNames[e.port] ?? "", asset: a, type: refType(w, e.port) });
      }
    }
    if (w.hasPrompt && !w.director && (w.dynamic || w.promptRequired || (!w.inputs.length && !w.promptDefault)) && !job.prompt) return fail("请填写提示词");
    for (const o of w.options ?? []) {
      if ((o.kind === "number" || o.kind === "pad") && !Number.isFinite(Number(optionValue(n, o)))) return fail(`「${o.label}」要填数字`);
      if (o.kind !== "place" || !o.bg || !o.fg) continue;
      try {
        const url = (k: string) => currentResult(source(linked(k)!))!.url;
        const [b, f] = await Promise.all([imageSize(url(o.bg)), imageSize(url(o.fg))]);
        job.options = { ...job.options, [o.key]: JSON.stringify({ bw: b.w, bh: b.h, ...placeRect(parsePlace(n.options[o.key]), b, f) }) };
      } catch (e) {
        return fail((e as Error).message);
      }
    }
    if (isBusy(get().nodes.find((x) => x.id === id) ?? n)) return; // 量图片时又点了一次
    const taskId = nanoid(16); // 编号在提交前生成并保存，断线重连用它续查
    s.patch(id, { run: { status: "queued", taskId, progress: 0 }, ranWith: signature(n, s.nodes, s.edges) });
    dirty = true;
    await flush();
    try {
      await api.submit({ ...job, clientTaskId: taskId });
    } catch (e) {
      if (!(e instanceof ApiError && ["OFFLINE", "LOST"].includes(e.code))) return s.patch(id, { run: { status: "failed", message: (e as Error).message } });
    }
    void poll(id, taskId);
  },
  plan: (ids) => {
    const s = get();
    const runnable = ids.filter((id) => {
      const n = s.nodes.find((x) => x.id === id);
      return n?.kind === "workflow" && s.workflows.some((w) => w.id === n.workflowId && w.status === "ready");
    });
    const need = affected(runnable, s.edges, (id) => {
      const n = s.nodes.find((x) => x.id === id)!;
      return !currentResult(n) || currentResult(n)!.demo === true || n.run.status === "failed" || n.ranWith !== signature(n, s.nodes, s.edges);
    });
    return { all: order(runnable, s.edges), need };
  },
  runMany: async (ids) => {
    if (get().batch || !ids.length) return;
    if (!get().live) return set({ notice: "先连接实例" });
    const list = order(ids, get().edges), set_ = new Set(list);
    const outcome = new Map<string, boolean>();
    const project = get().projectId;
    const token = { waiting: list, active: [] as string[], total: list.length, finished: 0, failed: 0 };
    set({ batch: token });
    const alive = () => get().batch !== null && get().projectId === project;
    const upd = () => alive() && set({ batch: { waiting: list.filter((x) => !outcome.has(x) && !started.has(x)), active: [...started].filter((x) => !outcome.has(x)), total: list.length, finished: outcome.size, failed: [...outcome.values()].filter((v) => !v).length } });
    const started = new Set<string>();
    skipped.clear();
    const node = (id: string) => get().nodes.find((x) => x.id === id);
    const one = async (id: string) => {
      const n = node(id);
      if (!n) return false;
      // 上次结果还没取回的不重跑，免得花两次算力
      if (n.run.status === "unknown" && n.run.taskId) return false;
      if (!isBusy(n)) await get().run(id);
      while (alive() && node(id) && isBusy(node(id)!)) await new Promise((r) => setTimeout(r, 400));
      return node(id)?.run.status === "done";
    };
    const running: Promise<void>[] = [];
    const pump = () => {
      for (const id of list) {
        if (!alive() || started.has(id)) continue;
        const deps = get().edges.filter((e) => e.to === id && set_.has(e.from)).map((e) => e.from);
        const off = skipped.has(id);
        if (off || deps.some((d) => outcome.get(d) === false)) {
          started.add(id);
          outcome.set(id, false);
          if (!off) get().patch(id, { run: { status: "failed", message: "上一步没有成功，这一步没有运行" } });
          pump();
          return;
        }
        if (!deps.every((d) => outcome.get(d))) continue;
        started.add(id);
        running.push(one(id).catch(() => false).then((ok) => { outcome.set(id, ok); upd(); if (alive()) pump(); }));
      }
      upd();
    };
    repump = pump;
    pump();
    for (let i = 0; i < running.length; i++) await running[i];
    if (!alive()) return;
    const bad = [...outcome.values()].filter((v) => !v).length;
    set({ batch: null, notice: bad ? `完成 ${list.length - bad} 个，${bad} 个没成功` : `全部完成，共 ${list.length} 个` });
  },
  skip: (id) => {
    if (!get().batch) return;
    skipped.add(id);
    repump();
  },
  stopBatch: () => {
    const b = get().batch;
    if (!b) return;
    set({ batch: null, notice: "已停止，没开始的不再运行" });
    b.active.forEach((id) => void get().cancel(id));
  },
  cancel: async (id) => {
    const t = get().nodes.find((x) => x.id === id)?.run.taskId;
    if (t) await api.cancel(t).catch((e) => set({ notice: (e as Error).message }));
  },
  guide: false,
  outputs: [],
  loadOutputs: async () => {
    try { set({ outputs: await api.outputs() }); } catch { /* 下次再取 */ }
  },
  addAsset: (r, at) => {
    get().mark();
    const id = nanoid(8);
    set((s) => ({ nodes: [...s.nodes, { id, kind: "asset", ...at, title: r.label, prompt: "", options: {}, refs: [], refNames: {}, results: [{ id: r.name, type: r.type, url: r.name, label: r.label }], current: 0, run: { status: "idle" } }], selected: [id] }));
  },
  loadWorkflows: async () => {
    try {
      const r = await api.workflows();
      if (r.source === "live") {
        const by = new Map(r.workflows.map((w) => [w.id, w]));
        set((s) => ({ workflows: r.workflows, live: true, workflowError: null, nodes: s.nodes.some((n) => by.has(n.workflowId ?? "")) ? s.nodes.map((n) => (by.has(n.workflowId ?? "") ? { ...n, def: by.get(n.workflowId!), ...(n.kind === "pro" && by.get(n.workflowId!)!.pro ? { pro: { ...by.get(n.workflowId!)!.pro!, state: n.pro?.state }, w: n.w === 760 ? 1120 : n.w } : {}) } : n)) : s.nodes }));
        void prefetch(r.workflows);
      } else {
        builtin = r.workflows;
        set({ workflows: [], live: false, workflowError: null });
      }
    } catch (e) {
      set({ workflowError: (e as Error).message });
    }
  },
  syncConnection: async () => {
    const was = get().connection;
    const now = await api.connection().catch(() => was);
    set({ connection: now });
    if (was.connected !== now.connected || was.key !== now.key) await get().loadWorkflows();
    if (now.connected && (!was.connected || was.key !== now.key)) get().nodes.forEach((n) => n.run.taskId && (isBusy(n) || n.run.status === "unknown") && void poll(n.id, n.run.taskId));
    if (was.connected && !now.connected && now.lost) set({ notice: "和实例的连接断了，到“连接云平台”重新连接" });
  },
  open: async (id) => {
    const p = await api.loadProject(id);
    dirty = false;
    set({ ...blank, projectId: id, projectName: p.name, nodes: p.nodes as NodeData[], edges: p.edges as Edge[], viewport: p.viewport, saveState: "saved", saveError: null });
    get().nodes.forEach((n) => n.run.taskId && isBusy(n) && void poll(n.id, n.run.taskId));
  },
  close: async () => {
    await flush();
    if (get().saveState === "error") return set({ notice: "还没保存成功，先不要离开" });
    set({ ...blank, projectId: null, projectName: "" });
  },
}));

/** 整个 store，但不含画布位置：拖动、缩放画布时用它的组件不重画（节点多时拖画布才不卡） */
export const useStatic = (): Omit<State, "viewport"> => useStore(useShallow(({ viewport: _, ...rest }) => rest));

useStore.subscribe((s, p) => {
  if (!s.projectId || s.projectId !== p.projectId || (s.nodes === p.nodes && s.edges === p.edges && s.viewport === p.viewport && s.projectName === p.projectName)) return;
  dirty = true;
  clearTimeout(timer);
  timer = setTimeout(() => void flush(), 500);
});
window.addEventListener("beforeunload", () => void flush());
