import { useEffect, useRef, useState } from "react";
import { Play, RotateCcw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { NodeData } from "@/lib/store";
import { TRIM, trimError, trimOf } from "@/lib/trim";

const sec = (x: number) => String(Math.round(x * 10) / 10);

/** 素材节点里的截取设置：音频按秒，视频按帧 */
export function TrimBox({ node: n, type, url, onFocus, onChange, onClear }: { node: NodeData; type: "audio" | "video"; url: string; onFocus: () => void; onChange: (k: string, v: string) => void; onClear: () => void }) {
  const [full, setFull] = useState(0);
  const [playing, setPlaying] = useState(false);
  const player = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const m = document.createElement(type);
    m.preload = "metadata";
    m.onloadedmetadata = () => setFull(Number.isFinite(m.duration) ? m.duration : 0);
    m.src = url;
    return () => { m.onloadedmetadata = null; m.removeAttribute("src"); m.load(); };
  }, [type, url]);
  useEffect(() => () => player.current?.pause(), [url]);

  const t = trimOf(n, type), bad = t && trimError(type, t);
  const start = t?.start ?? 0, end = Math.min(t?.end ?? full, full || Infinity);
  // 帧数按改过的每秒帧数算；没改就不知道原视频是多少，不估
  const used = type === "video" && full && t?.rate ? Math.min(t.cap ? t.cap / t.rate : Infinity, full - (t.skip ?? 0) / t.rate) : null;
  const note = bad ? bad.replace(/^的/, "")
    : type === "audio" ? (full && start >= full ? `起始秒超过了全长 ${sec(full)} 秒` : full ? (t ? `用 ${sec(start)}–${sec(end)} 秒，共 ${sec(end - start)} 秒（全长 ${sec(full)} 秒）` : `全长 ${sec(full)} 秒，不填就用整段`) : "不填就用整段")
    : used !== null ? (used > 0 ? `约用 ${sec(used)} 秒（全长 ${sec(full)} 秒）` : "起始帧超过了视频长度") : full ? `全长 ${sec(full)} 秒，不填就按工作流的设置` : "不填就按工作流的设置";
  const warn = !!bad || (type === "audio" && full > 0 && start >= full) || (used !== null && used <= 0);

  const listen = () => {
    if (playing) return player.current?.pause();
    const a = new Audio(url);
    player.current = a;
    a.currentTime = start;
    a.ontimeupdate = () => { if (full && a.currentTime >= end) a.pause(); };
    a.onpause = a.onended = a.onerror = () => setPlaying(false);
    setPlaying(true);
    a.play().catch(() => setPlaying(false));
  };

  return (
    <div className="space-y-1.5 px-3 pb-3" data-canvas-no-zoom data-trim={type}>
      <div className={type === "audio" ? "grid grid-cols-[1fr_1fr_auto] items-end gap-2" : "grid grid-cols-3 gap-2"}>
        {TRIM[type].map(([k, label, hint]) => (
          <label key={k} className="min-w-0 space-y-1">
            <span className="block text-muted-foreground text-xs">{label}</span>
            <input
              type="text" inputMode="decimal" aria-label={label} placeholder={hint} value={n.options[k] ?? ""} onFocus={onFocus} onChange={(e) => onChange(k, e.target.value.replace(/[。．]/g, ".").replace(/[^\d.]/g, ""))}
              className="h-8 w-full cursor-text rounded-lg border border-input bg-background px-2.5 text-sm tabular-nums outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24"
            />
          </label>
        ))}
        {type === "audio" && <Button size="icon-sm" variant="outline" aria-label={playing ? "停止试听" : "试听这一段"} title={playing ? "停止试听" : "试听这一段"} disabled={warn} onClick={listen}>{playing ? <Square /> : <Play />}</Button>}
      </div>
      <div className="flex min-h-6 items-center gap-2 text-xs">
        <span className={warn ? "flex-1 text-destructive-foreground" : "flex-1 text-muted-foreground"}>{note}</span>
        {t && <Button size="icon-xs" variant="ghost" aria-label="恢复整段" title="恢复整段" onClick={onClear}><RotateCcw /></Button>}
      </div>
    </div>
  );
}
