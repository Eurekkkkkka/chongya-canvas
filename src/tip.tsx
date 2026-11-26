// 统一的悬停提示：接管所有 title，不再出现系统的白框
import { zh } from "@/components/zh";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

type Side = "top" | "bottom" | "left" | "right";
type Tip = { text: string; r: DOMRect; side: Side };
const GAP = 10;

/** 取走 title，免得系统提示也冒出来 */
function take(el: HTMLElement): string {
  const t = el.getAttribute("title");
  if (t !== null) {
    el.dataset.tip = t;
    el.removeAttribute("title");
    if (!el.getAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", t);
  }
  return el.dataset.tip ?? "";
}
const sideOf = (el: HTMLElement): Side => {
  if (el.closest("header")) return "bottom";
  const a = el.closest("aside");
  return a ? (a.getBoundingClientRect().left < 10 ? "right" : "left") : "top";
};

export function Tips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cur: HTMLElement | null = null, timer = 0;
    const hide = () => { clearTimeout(timer); cur = null; setTip(null); };
    const show = (el: HTMLElement, wait: number) => {
      cur = el;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!el.isConnected) return hide();
        const text = take(el);
        setTip(text ? { text, r: el.getBoundingClientRect(), side: sideOf(el) } : null);
      }, wait);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.buttons) return;
      const el = (e.target as Element | null)?.closest?.<HTMLElement>("[title],[data-tip]") ?? null;
      if (!el) return cur ? hide() : undefined;
      if (el === cur) { if (el.hasAttribute("title")) { const text = take(el); setTip((t) => t && { ...t, text }); } return; }
      take(el); // 先取走，再决定什么时候显示
      setTip(null);
      show(el, el.closest(".dock,header") ? 120 : 400);
    };
    const focus = (e: FocusEvent) => { const el = e.target as HTMLElement; if (el.matches?.("[title],[data-tip]") && el.matches(":focus-visible") && !el.matches("input,textarea")) show(el, 200); };
    const opt = { capture: true, passive: true } as const;
    document.addEventListener("pointerover", over, opt);
    document.addEventListener("focusin", focus, opt);
    for (const k of ["pointerdown", "wheel", "keydown", "focusout", "dragstart"]) document.addEventListener(k, hide, opt);
    document.documentElement.addEventListener("pointerleave", hide);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerover", over, opt);
      document.removeEventListener("focusin", focus, opt);
      for (const k of ["pointerdown", "wheel", "keydown", "focusout", "dragstart"]) document.removeEventListener(k, hide, opt);
      document.documentElement.removeEventListener("pointerleave", hide);
      window.removeEventListener("blur", hide);
    };
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const { r } = tip, w = el.offsetWidth, h = el.offsetHeight, W = innerWidth, H = innerHeight;
    let side = tip.side;
    if (side === "top" && r.top - h - GAP < 6) side = "bottom";
    else if (side === "bottom" && r.bottom + h + GAP > H - 6) side = "top";
    else if (side === "right" && r.right + w + GAP > W - 6) side = "left";
    else if (side === "left" && r.left - w - GAP < 6) side = "right";
    const x = side === "left" ? r.left - w - GAP : side === "right" ? r.right + GAP : r.left + r.width / 2 - w / 2;
    const y = side === "top" ? r.top - h - GAP : side === "bottom" ? r.bottom + GAP : r.top + r.height / 2 - h / 2;
    el.style.left = `${Math.max(6, Math.min(x, W - w - 6))}px`;
    el.style.top = `${Math.max(6, Math.min(y, H - h - 6))}px`;
  }, [tip]);
  return tip && <div ref={box} role="tooltip" key={tip.text + tip.r.x} className="tip pointer-events-none fixed z-[200] max-w-72 rounded-lg bg-foreground px-2.5 py-1 text-background text-xs">{zh(tip.text)}</div>;
}
