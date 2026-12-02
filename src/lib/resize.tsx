import { useCallback, useState } from "react";
import { cn } from "@/lib/utils";

/** 记在本机的尺寸，下次打开不变 */
export function useSize(key: string, def: number, min: number, max: number) {
  const clamp = useCallback((v: number) => Math.round(Math.min(max, Math.max(min, v))), [min, max]);
  const [v, setV] = useState(() => {
    const s = Number(localStorage.getItem(key));
    return s ? clamp(s) : def;
  });
  const set = useCallback((x: number) => {
    const c = clamp(x);
    localStorage.setItem(key, String(c));
    setV(c);
  }, [key, clamp]);
  return [v, set, () => { localStorage.removeItem(key); setV(def); }] as const;
}

/**
 * 拖动条。side 是它贴在面板的哪条边：right 往右拖变宽，left 往左拖变宽，top 往上拖变高。
 * 双击恢复默认。
 */
export function Resizer({ side, value, onChange, onReset, label }: { side: "left" | "right" | "top"; value: number; onChange: (v: number) => void; onReset: () => void; label: string }) {
  const [drag, setDrag] = useState(false);
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = side === "top" ? e.clientY : e.clientX, from = value;
    setDrag(true);
    document.body.style.cursor = side === "top" ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    const move = (m: PointerEvent) => {
      const d = (side === "top" ? m.clientY : m.clientX) - start;
      onChange(from + (side === "right" ? d : -d));
    };
    const up = () => {
      setDrag(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const key = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 40 : 12;
    const grow = side === "right" ? "ArrowRight" : side === "left" ? "ArrowLeft" : "ArrowUp";
    const shrink = side === "right" ? "ArrowLeft" : side === "left" ? "ArrowRight" : "ArrowDown";
    if (e.key === grow) onChange(value + step);
    else if (e.key === shrink) onChange(value - step);
    else return;
    e.preventDefault();
  };
  return (
    <div
      role="separator" aria-label={label} aria-orientation={side === "top" ? "horizontal" : "vertical"} aria-valuenow={value} tabIndex={0} title={`${label}（双击恢复）`}
      onPointerDown={down} onDoubleClick={onReset} onKeyDown={key}
      className={cn(
        "group absolute z-20 outline-none",
        side === "top" ? "inset-x-0 -top-1 h-2 cursor-row-resize" : "inset-y-0 w-2 cursor-col-resize",
        side === "right" && "-right-1", side === "left" && "-left-1",
      )}
    >
      <span className={cn("absolute bg-primary/60 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100", drag && "opacity-100", side === "top" ? "inset-x-0 top-[3px] h-0.5" : "inset-y-0 left-[3px] w-0.5")} />
    </div>
  );
}
