// 尺寸计算，纯函数方便测试
export type WH = { w: number; h: number };
export const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"];
export const TIERS = [{ label: "1K", area: 1024 * 1024 }, { label: "1080P", area: 1920 * 1080 }, { label: "2K", area: 2560 * 1440 }];
export function parseSize(v?: string): WH | null {
  const m = /^(\d+)x(\d+)$/.exec(v ?? "");
  return m ? { w: +m[1], h: +m[2] } : null;
}
/** 按比例和面积算宽高；长边超过 max 时整体缩小，比例不变 */
export function calcSize(ratio: string, area: number, step: number, max = 4096, min = 256): WH {
  const [a, b] = ratio.split(":").map(Number);
  let w = Math.sqrt((area * a) / b), h = Math.sqrt((area * b) / a);
  const k = Math.min(1, max / Math.max(w, h));
  w *= k; h *= k;
  const r = (x: number) => Math.min(Math.floor(max / step) * step, Math.max(min, Math.round(x / step) * step));
  return { w: r(w), h: r(h) };
}
/** 这个比例下放得下的清晰度：长边超过上限的不给 */
export function tiersFor(ratio: string | null, max = 4096) {
  const [a, b] = (ratio ?? "1:1").split(":").map(Number);
  return TIERS.filter((t) => Math.max(Math.sqrt((t.area * a) / b), Math.sqrt((t.area * b) / a)) <= max * 1.02);
}
/** 反推是哪个比例、哪档清晰度；对不上的给 null */
export function matchSize(z: WH, step: number, max = 4096): { ratio: string | null; tier: string | null } {
  for (const r of RATIOS) for (const t of tiersFor(r, max)) { const c = calcSize(r, t.area, step, max); if (c.w === z.w && c.h === z.h) return { ratio: r, tier: t.label }; }
  const k = z.w / z.h;
  const same = (r: string) => { const c = calcSize(r, z.w * z.h, step, max); return c.w === z.w && c.h === z.h; };
  const near = (r: string) => { const [a, b] = r.split(":").map(Number); return Math.abs(k / (a / b) - 1) < 0.02; };
  return { ratio: RATIOS.find(same) ?? RATIOS.find(near) ?? null, tier: null };
}
/** 原图先按最长边缩放，再四边加边；成图按 8 取整 */
export function padSize(z: WH, side: number | null, p: { left: number; top: number; right: number; bottom: number }) {
  const k = side ? side / Math.max(z.w, z.h) : 1;
  const bw = Math.floor(z.w * k + 1e-6), bh = Math.floor(z.h * k + 1e-6);
  const f = (x: number) => Math.floor(x / 8) * 8;
  return { bw, bh, w: f(bw + p.left + p.right), h: f(bh + p.top + p.bottom) };
}
