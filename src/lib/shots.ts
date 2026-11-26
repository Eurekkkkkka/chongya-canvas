// 导演台的分镜数据：每个镜头的内容和秒数存在节点参数里，键带镜头编号；素材口的键也带镜头编号
import type { MediaType } from "./api";

type Need = "required" | "optional" | null;
export type DirectorMode = {
  key: string; label: string; hint: string; start: Need; end: Need; images: number; videos: number; audios: number; need: boolean; source: boolean;
  ports: { key: string; type: MediaType; label: string; optional?: boolean }[]; missing?: string | null;
};
export type DirectorRule = { mode: string; modes: DirectorMode[]; maxSeconds: number; maxTotal: number };
type N = { refs: string[]; options: Record<string, string> };
export type Slot = { port: string; type: MediaType; kind: "start" | "end" | "images" | "videos" | "audios" };
export const SHOT_MAX_CHARS = 2000;
export const SLOT_NAME = { images: "图", videos: "视频", audios: "音频" } as const;

// 旧项目里存的说明没有模式，按首帧图生视频显示
const FALLBACK: DirectorMode = { key: "i2v", label: "首帧图生视频", hint: "", start: "required", end: null, images: 0, videos: 0, audios: 0, need: false, source: false, ports: [] };
export const modeOf = (n: N, d: DirectorRule): DirectorMode => d.modes?.find((m) => m.key === (n.options.mode ?? d.mode)) ?? d.modes?.[0] ?? FALLBACK;

/** 一个镜头的全部素材口。首帧和第一张参考图是同一个口，换模式时连线不丢 */
export function slotsOf(m: DirectorMode, key: string): Slot[] {
  const many = (kind: "videos" | "audios", type: MediaType, tag: string) => Array.from({ length: m[kind] }, (_, i): Slot => ({ port: `${key}:${tag}${i}`, type, kind }));
  return [
    ...(m.start ? [{ port: key, type: "image", kind: "start" } as Slot] : []),
    ...(m.end ? [{ port: `${key}:end`, type: "image", kind: "end" } as Slot] : []),
    ...Array.from({ length: m.images }, (_, i): Slot => ({ port: i ? `${key}:i${i}` : key, type: "image", kind: "images" })),
    ...many("videos", "video", "v"), ...many("audios", "audio", "a"),
  ];
}
export const isShotPort = (n: N, port: string) => n.refs.some((k) => port === k || port.startsWith(k + ":"));

export const shotText = (n: N, key: string) => n.options[`shot.${key}.text`] ?? "";
export function shotSeconds(n: N, key: string, d: DirectorRule) {
  const v = Number(n.options[`shot.${key}.sec`] ?? Math.min(5, d.maxSeconds));
  return Number.isFinite(v) ? Math.min(Math.max(v, 1), d.maxSeconds) : 5;
}
export const totalSeconds = (n: N, d: DirectorRule) => n.refs.reduce((t, k) => t + shotSeconds(n, k, d), 0);

/** 提交前的检查，返回第一处问题 */
export function shotError(n: N, d: DirectorRule, linked: (port: string) => boolean): string | null {
  const m = modeOf(n, d);
  if (m.missing) return `「${m.label}」在这台实例上用不了：${m.missing}`;
  for (const p of m.ports) if (!p.optional && !linked(p.key)) return `「${p.label}」还没有连素材`;
  for (const [i, k] of n.refs.entries()) {
    const slots = slotsOf(m, k), on = (kind: Slot["kind"]) => slots.some((s) => s.kind === kind && linked(s.port));
    if (m.start === "required" && !on("start")) return `镜头 ${i + 1} 还没连首帧图`;
    if (m.end === "required" && !on("end")) return `镜头 ${i + 1} 还没连尾帧图`;
    if (m.need && !slots.some((s) => linked(s.port))) return `镜头 ${i + 1} 至少接一个素材`;
    if (!shotText(n, k).trim()) return `镜头 ${i + 1} 还没写内容`;
  }
  return totalSeconds(n, d) > d.maxTotal ? `整片最长 ${d.maxTotal} 秒，缩短或减少镜头` : null;
}
