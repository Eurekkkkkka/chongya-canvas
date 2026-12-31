import { memo } from "react";
import { zh } from "@/components/zh";
import { Expand, RefreshCw } from "lucide-react";
import { MediaIcon } from "@/canvas/node-card";
import { Button } from "@/components/ui/button";
import { assetUrl } from "@/lib/api";
import { nodeW, useStore, type NodeData, useStatic } from "@/lib/store";
import { cn } from "@/lib/utils";

/** 专业版介绍卡：效果视频、联系作者、界面截图。内容都来自镜像，不能运行 */
export const ProCard = memo(function ProCard({ node: n, onDrag, onResize }: { node: NodeData; onDrag: (e: React.PointerEvent, id: string) => void; onResize: (e: React.PointerEvent, id: string) => void }) {
  const s = useStatic();
  const selected = s.selected.includes(n.id);
  const items = n.pro?.items ?? [];
  const narrow = nodeW(n) < 560;
  return (
    <div data-node-id={n.id} className={cn("node group/node absolute cursor-default rounded-2xl border bg-card text-card-foreground shadow-xs", selected ? "border-foreground/50 shadow-lg ring-1 ring-foreground/40" : "hover:shadow-md")} style={{ left: n.x, top: n.y, width: nodeW(n), zIndex: selected ? 2 : 1 }}>
      <div className="flex cursor-grab items-center gap-2 px-3 py-2.5 active:cursor-grabbing" onPointerDown={(e) => onDrag(e, n.id)} onMouseDown={(e) => e.preventDefault()}>
        <span className="type-chip grid size-6 shrink-0 place-items-center rounded-md" data-type="video"><MediaIcon type="video" /></span>
        <span className="min-w-0 flex-1 truncate font-medium text-sm">{n.pro?.heading || n.title}</span>
      </div>
      <div data-preview style={{ height: narrow ? undefined : nodeW(n) * 0.44 }} className={cn("grid gap-2 px-2 pb-2", narrow ? "grid-cols-1" : "grid-cols-[1.35fr_0.95fr_1.5fr]")}>
        {items.map((m, i) => {
          const r = n.results.find((x) => x.id === `pro-${i}`);
          const url = assetUrl(r?.url ?? null);
          return (
            <figure key={i} className="group flex min-h-0 min-w-0 flex-col rounded-xl bg-muted p-2">
              <figcaption className="truncate pb-2 text-center font-medium text-sm" title={m.caption}>{m.caption}</figcaption>
              <div className={cn("relative grid place-items-center overflow-hidden rounded-lg", narrow ? "aspect-[4/3]" : "min-h-0 flex-1", m.kind === "contact" ? "bg-white" : "bg-background")}>
                {!url ? (
                  <div className="grid place-items-center gap-1.5 text-muted-foreground text-xs"><MediaIcon type={m.type} className="size-6 opacity-60" />{n.pro?.state === "loading" ? <span className="animate-pulse">正在读取…</span> : s.live ? "镜像里没找到这个素材" : "连上实例后读取"}</div>
                ) : m.type === "video" ? <video src={url} controls loop={s.videoLoop} preload="metadata" data-canvas-no-zoom className="absolute inset-0 size-full bg-black object-contain" /> : (
                  <>
                    <img src={url} alt={m.caption} draggable={false} className={cn("absolute inset-0 size-full object-contain", m.kind === "contact" && "p-3")} onDoubleClick={() => r && s.set({ preview: r, previewNode: null })} />
                    <Button size="icon-xs" variant="secondary" aria-label="放大查看" className="absolute top-1.5 right-1.5 bg-background/85 opacity-0 focus-visible:opacity-100 group-hover:opacity-100" onClick={() => r && s.set({ preview: r, previewNode: null })}><Expand /></Button>
                  </>
                )}
              </div>
            </figure>
          );
        })}
      </div>
      <div className="flex items-center gap-2 px-3 pb-3 text-muted-foreground text-xs">
        <span className="flex-1 text-pretty">{zh("这是专业版介绍，不能直接运行，扫码联系作者获取。效果因素材而异。")}</span>
        {n.pro?.state === "failed" && <Button size="xs" variant="outline" disabled={!s.live} onClick={() => void s.loadPro(n.id, true)}><RefreshCw />重新读取</Button>}
      </div>
      <span aria-hidden data-resize="x" className="absolute inset-y-10 -right-1 w-2 cursor-ew-resize" onPointerDown={(e) => onResize(e, n.id)} onMouseDown={(e) => e.preventDefault()} />
    </div>
  );
});
