import { useEffect, useRef, useState } from "react";
import { ListOrdered, Square, X } from "lucide-react";
import { MediaIcon } from "./node-card";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { api, type MediaType, type QueueItem } from "@/lib/api";
import { findWorkflow, isBusy, outputType, useStore, useStatic } from "@/lib/store";
import { cn } from "@/lib/utils";

type Row = { key: string; title: string; sub: string; type: MediaType; state: "running" | "queued" | "waiting"; node?: string; stop?: () => Promise<unknown> };
const fail = (e: unknown) => useStore.setState({ notice: (e as Error).message });

/** 实例上的队列 + 刚点还没进队列的 + 批量里等上一步的 */
export function useQueue() {
  const s = useStatic();
  const [list, setList] = useState<QueueItem[]>([]);
  const [open, setOpen] = useState(false);
  const busy = s.nodes.filter(isBusy), active = busy.length > 0 || list.length > 0;
  const connected = s.connection.connected;
  // 有任务时两秒一查；空着只在窗口开着时慢慢看（别的项目也可能有任务）
  useEffect(() => {
    if (!connected) return setList([]);
    let off = false, timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const l = await api.queue().catch(() => null);
      if (off) return;
      if (l) setList(l);
      timer = setTimeout(() => void tick(), active ? 2000 : 8000);
    };
    void tick();
    return () => { off = true; clearTimeout(timer); };
  }, [connected, active, open]);

  const name = (id?: string) => s.nodes.find((n) => n.id === id);
  const row = (id: string): Pick<Row, "title" | "sub" | "type" | "node"> => {
    const n = name(id)!, w = findWorkflow(n, s.workflows);
    return { title: n.title, sub: w?.name.split("丨")[1] ?? "", type: outputType(n, w), node: id };
  };
  const mine = new Map(busy.map((n) => [n.run.taskId, n.id]));
  const rows: Row[] = list.map((q) => {
    const node = q.id ? mine.get(q.id) : undefined, [title, sub] = (q.title ?? "").split("丨");
    return { key: q.key, ...(node ? row(node) : { title: q.id ? title || "任务" : "其他任务", sub: q.id ? sub ?? "" : "不是这个软件提交的", type: q.output ?? "image" }), state: q.status, stop: q.id ? () => api.cancel(q.id!) : undefined };
  });
  const seen = new Set(list.map((q) => q.id));
  for (const n of busy) if (!seen.has(n.run.taskId ?? "")) rows.push({ key: "n" + n.id, ...row(n.id), state: n.run.status === "running" ? "running" : "queued", stop: () => s.cancel(n.id) });
  for (const id of s.batch?.waiting ?? []) if (name(id)) rows.push({ key: "w" + id, ...row(id), state: "waiting", stop: async () => s.skip(id) });

  // 从没有到有任务时自动打开；用户关过就不再自动开
  const had = useRef(false), any = rows.length > 0;
  useEffect(() => {
    if (any && !had.current && localStorage.getItem("queue.auto") !== "0") setOpen(true);
    had.current = any;
  }, [any]);
  const toggle = () => { localStorage.setItem("queue.auto", open ? "0" : "1"); setOpen(!open); };
  const drop = (key: string) => setList((l) => l.filter((q) => q.key !== key));
  return { rows, open, toggle, drop };
}

export function QueuePanel({ q }: { q: ReturnType<typeof useQueue> }) {
  const [gone, setGone] = useState<string[]>([]); // 正在终止的
  const [sure, setSure] = useState<string | null>(null);
  useEffect(() => {
    if (!sure) return;
    const t = setTimeout(() => setSure(null), 4000);
    return () => clearTimeout(t);
  }, [sure]);
  const stop = async (l: Row[]) => {
    setSure(null);
    setGone((g) => [...g, ...l.map((r) => r.key)]);
    // 从后往前停：免得前面一停，后面的马上开跑
    for (const r of [...l].reverse()) await r.stop!().then(() => q.drop(r.key), fail);
    setGone((g) => g.filter((k) => !l.some((r) => r.key === k)));
  };
  const can = q.rows.filter((r) => r.stop);
  const look = (id: string) => useStore.setState({ selected: [id], focus: id });
  const ask = (key: string, go: () => void) => (sure === key ? go() : setSure(key));
  let no = 0;

  return (
    <section data-float aria-label="任务队列" className="pop absolute bottom-20 left-4 z-10 flex max-h-[min(420px,calc(100%-7rem))] w-80 flex-col rounded-2xl border bg-popover text-popover-foreground shadow-lg">
      <header className="flex items-center gap-2 py-2 pr-2 pl-3">
        <ListOrdered className="size-4 text-muted-foreground" />
        <h2 className="flex-1 font-medium text-sm">任务队列 <span className="font-normal text-muted-foreground text-xs tabular-nums">{q.rows.length || ""}</span></h2>
        {can.length > 1 && <Button size="xs" variant={sure === "*" ? "destructive" : "ghost"} onClick={() => ask("*", () => void stop(can))}>{sure === "*" ? `确定终止 ${can.length} 个` : "全部终止"}</Button>}
        <Button size="icon-xs" variant="ghost" aria-label="关闭任务队列" title="关闭" onClick={q.toggle}><X /></Button>
      </header>
      <ScrollArea className="min-h-0 flex-1 border-t">
        {q.rows.length ? (
          <ol className="space-y-1 p-2" data-canvas-no-zoom>
            {q.rows.map((r) => {
              const ending = gone.includes(r.key);
              return (
                <li key={r.key} data-state={r.state} className={cn("flex items-center gap-2.5 rounded-xl px-2 py-2", r.state === "running" ? "bg-muted" : "hover:bg-accent/60", ending && "opacity-50")}>
                  {r.state === "running" ? <span className="dots w-7 shrink-0 scale-60" data-type={r.type} aria-label="运行中"><i /><i /><i /></span> : <span className="w-7 shrink-0 text-center text-muted-foreground text-xs tabular-nums">{++no}</span>}
                  <button type="button" disabled={!r.node} title={r.node ? "在画布里找到它" : undefined} className="min-w-0 flex-1 text-left" onClick={() => r.node && look(r.node)}>
                    <span className="flex items-center gap-1.5 text-sm"><MediaIcon type={r.type} className="shrink-0 text-muted-foreground" /><span className="truncate">{r.title}</span></span>
                    <span className="block truncate text-muted-foreground text-xs">{[ending ? "正在终止" : { running: "运行中", queued: "排队中", waiting: "等上一步" }[r.state], r.sub, !r.node && r.stop && "在别的项目里"].filter(Boolean).join(" · ")}</span>
                  </button>
                  {r.stop && <Button size="xs" variant={sure === r.key ? "destructive" : "outline"} disabled={ending} onClick={() => ask(r.key, () => void stop([r]))}>{sure === r.key ? "确定" : <><Square />终止</>}</Button>}
                </li>
              );
            })}
          </ol>
        ) : <p className="px-4 py-8 text-center text-muted-foreground text-sm">现在没有任务</p>}
      </ScrollArea>
    </section>
  );
}
