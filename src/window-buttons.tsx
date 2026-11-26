import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cn } from "@/lib/utils";

const I = { min: "M0 5h10", max: "M.5.5h9v9h-9z", restore: "M2.5 2.5v-2h7v7h-2M.5 2.5h7v7h-7z", close: "M.5.5l9 9M9.5.5l-9 9" };

/** 自绘窗口按钮，和顶栏同一行 */
export function WindowButtons() {
  const [max, setMax] = useState(false);
  useEffect(() => {
    const w = getCurrentWindow();
    const f = () => void w.isMaximized().then(setMax);
    f();
    const off = w.onResized(f);
    return () => void off.then((u) => u());
  }, []);
  const w = getCurrentWindow();
  const b = (label: string, d: string, fn: () => void, danger?: boolean) => (
    <button type="button" aria-label={label} title={label} tabIndex={-1} onClick={fn} className={cn("grid h-full w-11.5 place-items-center text-foreground/80 transition-colors", danger ? "hover:bg-[#e81123] hover:text-white" : "hover:bg-accent")}>
      <svg viewBox="-.5 -.5 11 11" className="size-2.75 fill-none stroke-current" strokeWidth="1" shapeRendering="geometricPrecision" aria-hidden><path d={d} /></svg>
    </button>
  );
  return (
    <div className="ml-1 flex h-full">
      {b("最小化", I.min, () => void w.minimize())}
      {b(max ? "还原" : "最大化", max ? I.restore : I.max, () => void w.toggleMaximize())}
      {b("关闭", I.close, () => void w.close(), true)}
    </div>
  );
}
