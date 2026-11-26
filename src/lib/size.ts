// 尺寸计算，纯函数方便测试
export type WH = { w: number; h: number };
export const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
export const TIERS = [{ label: "1K", area: 1024 * 1024 }, { label: "1080P", area: 1920 * 1080 }, { label: "2K", area: 2560 * 1440 }];
export function parseSize(v?: string): WH | null {
  const m = /^(\d+)x(\d+)$/.exec(v ?? "");
  return m ? { w: +m[1], h: +m[2] } : null;
}
export function calcSize(ratio: string, area: number, step: number): WH {
  const [a, b] = ratio.split(":").map(Number);
  const r = (x: number) => Math.min(4096, Math.max(256, Math.round(x / step) * step));
  return { w: r(Math.sqrt((area * a) / b)), h: r(Math.sqrt((area * b) / a)) };
}
/** 反推是哪个比例、哪档清晰度；对不上的给 null */
export function matchSize(z: WH, step: number): { ratio: string | null; tier: string | null } {
  for (const t of TIERS) for (const r of RATIOS) { const c = calcSize(r, t.area, step); if (c.w === z.w && c.h === z.h) return { ratio: r, tier: t.label }; }
  const k = z.w / z.h;
  return { ratio: RATIOS.find((r) => { const [a, b] = r.split(":").map(Number); return Math.abs(k / (a / b) - 1) < 0.02; }) ?? null, tier: null };
}
/** 原图先按最长边缩放，再四边加边；成图按 8 取整 */
export function padSize(z: WH, side: number | null, p: { left: number; top: number; right: number; bottom: number }) {
  const k = side ? side / Math.max(z.w, z.h) : 1;
  const bw = Math.floor(z.w * k + 1e-6), bh = Math.floor(z.h * k + 1e-6);
  const f = (x: number) => Math.floor(x / 8) * 8;
  return { bw, bh, w: f(bw + p.left + p.right), h: f(bh + p.top + p.bottom) };
}
