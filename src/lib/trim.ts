// 上传的音频、视频只用其中一段。没填的项按工作流自己的设置
import type { MediaType } from "./api";

export const TRIM = {
  audio: [["start", "起始秒", "0"], ["end", "结束秒", "到结尾"]],
  video: [["cap", "总帧数", "不限"], ["skip", "起始帧", "0"], ["rate", "每秒帧数", "原视频"]],
} as const;
export type Trim = Record<string, number>;

/** 填过的项；一项都没填就是 null。数字不对的是 NaN，由 trimError 说明 */
export function trimOf(n: { kind: string; options: Record<string, string> }, type?: MediaType): Trim | null {
  if (n.kind !== "asset" || (type !== "audio" && type !== "video")) return null;
  const l = TRIM[type].flatMap(([k]): [string, number][] => { const v = n.options[k]?.trim(); return v ? [[k, Number(v)]] : []; });
  return l.length ? Object.fromEntries(l) : null;
}
export function trimError(type: MediaType, t: Trim): string | null {
  for (const [k, label] of type === "audio" ? TRIM.audio : TRIM.video) {
    const v = t[k];
    if (v === undefined) continue;
    if (!Number.isFinite(v) || v < 0) return `的${label}要填不小于 0 的数字`;
    if (type === "video" && k !== "rate" && !Number.isInteger(v)) return `的${label}要填整数`;
    if (k === "rate" && v > 60) return "的每秒帧数最多 60";
  }
  if (type === "audio" && t.end !== undefined && t.end <= (t.start ?? 0)) return "的结束秒要大于起始秒";
  return null;
}
