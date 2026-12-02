// 技能：内置的（含官方 MiniMax H3 提示词）编在程序里，用户装的放在本机技能文件夹。
import { unzipSync } from "fflate";
import { api, type Skill, type SkillMeta, type SkillUpload } from "@/lib/api";

export type SkillItem = SkillMeta;

/** 本机装的排前面，同名时盖过内置的 */
export async function listSkills(): Promise<SkillItem[]> {
  const all = await api.skills().catch(() => [] as SkillMeta[]);
  return all.filter((s) => !s.builtin || !all.some((x) => !x.builtin && x.name === s.name));
}
export async function loadSkill(idOrName: string): Promise<Skill | null> {
  const all = await listSkills();
  const m = all.find((x) => x.id === idOrName) ?? all.find((x) => x.name === idOrName) ?? all.find((x) => x.name.toLowerCase() === idOrName.toLowerCase());
  return m ? api.skill(m.id).catch(() => null) : null;
}
/** 告诉模型这个技能还有哪些参考文件可读 */
export const filesHint = (s: SkillMeta) => (s.files?.length ? `\n\n（技能「${s.name}」附带参考文件，需要时用 read_skill_file 读取：${s.files.join("、")}）` : "");

const b64 = (u: Uint8Array) => {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const SKIP = /(^|\/)(\.|node_modules\/|__MACOSX\/)/;
const pack = (path: string, u: Uint8Array): SkillUpload => ({ path, data: b64(u) });

/** 选来的文件（文件夹里的、zip、单个 md）转成上传格式 */
export async function toUploads(files: File[]): Promise<SkillUpload[]> {
  const out: SkillUpload[] = [];
  let total = 0;
  for (const f of files) {
    const p = (f.webkitRelativePath || f.name).replace(/\\/g, "/");
    if (SKIP.test(p)) continue;
    total += f.size;
    if (total > 20 * 1024 * 1024) throw new Error("技能太大了，最多 20 MB");
    const u = new Uint8Array(await f.arrayBuffer());
    if (/\.zip$/i.test(f.name)) {
      let z: Record<string, Uint8Array>;
      try { z = unzipSync(u); } catch { throw new Error(`「${f.name}」打不开，确认是 zip 文件`); }
      for (const [k, v] of Object.entries(z)) if (!k.endsWith("/") && !SKIP.test(k)) out.push(pack(k, v));
    } else out.push(pack(p, u));
  }
  return out;
}
export async function install(files: File[]) {
  const up = await toUploads(files);
  if (!up.length) throw new Error("没有可安装的文件");
  return (await api.installSkill(up)).installed;
}
