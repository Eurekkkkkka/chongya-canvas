import { useEffect, useState, type RefObject } from "react";
import { useStore } from "@/lib/store";

const MIN = 0.8, MAX = 2.4;
/**
 * 按住 Ctrl 滚轮放大缩小一块区域的文字（直播时给观众看清楚），记在本机。
 * 返回缩放比例，用在内容的 style.zoom 上。
 */
export function useWheelZoom(key: string, ref: RefObject<HTMLElement | null>, label: string, mounted: unknown = true) {
  const [k, setK] = useState(() => {
    const v = Number(localStorage.getItem(key));
    return v >= MIN && v <= MAX ? v : 1;
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const on = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      setK((x) => {
        const n = Math.round(Math.min(MAX, Math.max(MIN, x + (e.deltaY < 0 ? 0.1 : -0.1))) * 10) / 10;
        if (n !== x) {
          localStorage.setItem(key, String(n));
          useStore.setState({ notice: `${label}文字 ${Math.round(n * 100)}%` });
        }
        return n;
      });
    };
    el.addEventListener("wheel", on, { passive: false });
    return () => el.removeEventListener("wheel", on);
  }, [key, ref, label, mounted]); // 区域收起再展开时重新挂上
  return k;
}
