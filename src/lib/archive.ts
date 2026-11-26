// 项目导出包：project.json + assets/。不含令牌，也不含工作流 JSON。
import { strFromU8, strToU8, unzip, zip } from "fflate";
import { api, assetUrl, saveAs, type ProjectFile } from "./api";
import type { NodeData } from "./store";

const ASSET = /^[0-9a-f]{32}\.(png|jpg|webp|mp4|webm|mp3|wav|m4a|flac)$/;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", flac: "audio/flac" };
const names = (p: ProjectFile) => [...new Set((p.nodes as NodeData[]).flatMap((n) => [...n.results.map((r) => (r.url ?? "").replace(/^\/api\/assets\//, "")), ...Object.values(n.masks ?? {}).map((m) => m.asset)]))].filter((n) => ASSET.test(n));

export async function exportProject(p: ProjectFile): Promise<boolean> {
  const files: Record<string, Uint8Array> = { "project.json": strToU8(JSON.stringify({ app: "course-canvas", ...p })) };
  for (const n of names(p)) {
    const r = await fetch(assetUrl(n)!);
    if (!r.ok) throw new Error(`素材 ${n} 读取失败，没有导出`);
    files["assets/" + n] = new Uint8Array(await r.arrayBuffer());
  }
  const data = await new Promise<Uint8Array>((ok, bad) => zip(files, { level: 0 }, (e, d) => (e ? bad(e) : ok(d))));
  return saveAs(`${p.name.replace(/[\\/:*?"<>|]/g, "_") || "项目"}.zip`, data);
}

export async function importProject(file: File): Promise<string> {
  if (file.size > 2e9) throw new Error("文件超过 2 GB");
  const buf = new Uint8Array(await file.arrayBuffer());
  const files = await new Promise<Record<string, Uint8Array>>((ok, bad) =>
    // 只解出认识的文件名，路径穿越的条目直接忽略
    unzip(buf, { filter: (f) => f.originalSize < 250e6 && (f.name === "project.json" || (f.name.startsWith("assets/") && ASSET.test(f.name.slice(7)))) }, (e, d) => (e ? bad(new Error("这不是有效的导出文件")) : ok(d))),
  );
  let p: ProjectFile & { app?: string };
  try {
    p = JSON.parse(strFromU8(files["project.json"]));
  } catch {
    throw new Error("这不是有效的导出文件");
  }
  if (p.app !== "course-canvas" || p.version !== 1 || !Array.isArray(p.nodes) || !Array.isArray(p.edges)) throw new Error("这不是冲呀AI画布的项目");
  const missing = names(p).filter((n) => !files["assets/" + n]);
  if (missing.length) throw new Error(`导出包少了 ${missing.length} 个素材，没有导入`);
  const map = new Map<string, string>();
  for (const n of names(p)) map.set(n, (await api.upload(new Blob([files["assets/" + n] as BlobPart], { type: MIME[n.split(".")[1]] }))).name);
  const nodes = (p.nodes as NodeData[]).map((n) => ({
    ...n,
    run: { status: "idle" as const },
    // 素材重新入库后编号可能变，涂抹跟着换；指向的图片编号不变
    ...(n.masks ? { masks: Object.fromEntries(Object.entries(n.masks).filter(([, m]) => map.has(m.asset)).map(([k, m]) => [k, { ...m, asset: map.get(m.asset)! }])) } : {}),
    results: n.results.filter((r) => !r.url || r.url.startsWith("data:image/") || map.has(r.url.replace(/^\/api\/assets\//, ""))).map((r) => ({ ...r, url: r.url && !r.url.startsWith("data:") ? map.get(r.url.replace(/^\/api\/assets\//, ""))! : r.url })),
  }));
  return (await api.createProject({ version: 1, name: String(p.name).slice(0, 56) + "（导入）", nodes, edges: p.edges, viewport: p.viewport ?? { x: 60, y: 40, k: 1 }, cover: nodes.flatMap((n) => n.results).find((r) => r.url && r.type === "image")?.url ?? null })).id;
}
