// 浏览器开发用：技能的列表、读取、安装、卸载。规则和桌面端 Rust 的 chats.rs 一致。
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PlatformError } from "./platforms.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_DIR = path.join(here, "data/skills");
const ORDER = ["h3-prompt-writing", "分镜脚本", "电商产品图", "口播文案", "视频提示词"];
const PRE = "builtin:";
const LABELS = { "h3-prompt-writing": ["MiniMax H3 提示词", "MiniMax 官方技能：把需求写成 H3 视频提示词，支持文生、图生、首尾帧、尾帧和多参考五种模式，按画面、音效、配乐的结构写"] };
const META = ["skill.md", "canvas.md", "license", "notice"];
const bad = (m) => new PlatformError("BAD_REQUEST", m);
const safe = (n) => {
  const s = String(n || "").replace(/[\\/:*?"<>|.\x00-\x1f]/g, "").trim().slice(0, 60).trim();
  if (!s) throw bad("技能名不能为空");
  return s;
};
export function front(t) {
  t = t.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---/.exec(t);
  if (!m) return { body: t.trim() };
  const lines = m[1].split("\n");
  const get = (k) => {
    const i = lines.findIndex((l) => new RegExp(`^${k}\\s*:`).test(l));
    if (i < 0) return undefined;
    let v = lines[i].replace(new RegExp(`^${k}\\s*:`), "").trim();
    if (["", ">", "|", ">-", "|-"].includes(v)) { const more = []; for (const l of lines.slice(i + 1)) { if (!/^[ \t]/.test(l)) break; more.push(l.trim()); } v = more.join(" "); }
    else v = v.replace(/^["']|["']$/g, "");
    return v || undefined;
  };
  return { name: get("name"), description: get("description"), body: t.slice(m[0].length).trim().replace(/^-+/, "").trim() };
}
const rel = (p) => {
  const parts = String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").split("/");
  return parts.length && parts.every((x) => x && x !== ".." && !x.startsWith(".")) ? parts.join("/") : null;
};
async function walk(dir, base = dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(f, base)));
    else out.push(path.relative(base, f).replace(/\\/g, "/"));
  }
  return out.sort();
}
const exists = (f) => fs.access(f).then(() => true, () => false);
function listing(id, t, files, builtin, official) {
  const x = front(t);
  const l = builtin ? LABELS[id.replace(PRE, "")] : null;
  return { id, title: l?.[0] ?? null, summary: l?.[1] ?? null, name: x.name ?? id.replace(PRE, ""), description: x.description ?? (x.body.split("\n").find((s) => s.trim() && !s.startsWith("#")) ?? "").slice(0, 100), builtin, official, files: files.filter((f) => !META.includes(f.toLowerCase())) };
}

export function skillRoutes({ dataDir, json, write }) {
  const skills = path.join(dataDir, "skills");
  const userDirs = async () => {
    const out = [];
    for (const e of await fs.readdir(skills, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && (await exists(path.join(skills, e.name, "SKILL.md")))) out.push([e.name, path.join(skills, e.name)]);
    return out.sort();
  };
  const all = async () => {
    const out = [];
    for (const [id, d] of await userDirs()) out.push(listing(id, await fs.readFile(path.join(d, "SKILL.md"), "utf8"), await walk(d), false, false));
    for (const id of ORDER) { const d = path.join(BUILTIN_DIR, id), files = await walk(d); out.push(listing(PRE + id, await fs.readFile(path.join(d, "SKILL.md"), "utf8"), files, true, files.includes("NOTICE"))); }
    return out;
  };
  const dirOf = async (id) => (id.startsWith(PRE) ? (ORDER.includes(id.slice(PRE.length)) ? path.join(BUILTIN_DIR, id.slice(PRE.length)) : null) : (await userDirs()).find((x) => x[0] === id)?.[1] ?? null);

  return async function route(p, m, req, send) {
    if (p[0] !== "skills") return false;
    if (!p[1] && m === "GET") return send(200, await all());
    if (p[1] === "open") return send(200, { ok: true });
    if (p[1] === "install" && m === "POST") {
      const b = await json(req), files = [];
      let total = 0;
      for (const f of b.files ?? []) {
        const r = rel(f.path);
        if (!r) continue;
        const d = typeof f.text === "string" ? Buffer.from(f.text) : typeof f.data === "string" ? Buffer.from(f.data, "base64") : null;
        if (!d) continue;
        if ((total += d.length) > 20 * 1024 * 1024) throw new PlatformError("TOO_LARGE", "技能太大了，最多 20 MB");
        files.push([r, d]);
      }
      const isSkill = (r) => path.posix.basename(r).toLowerCase() === "skill.md";
      let roots = [...new Set(files.filter((f) => isSkill(f[0])).map((f) => path.posix.dirname(f[0])))].map((r) => (r === "." ? "" : r));
      roots = roots.filter((r) => !roots.some((o) => o !== r && (o === "" || r.startsWith(o + "/"))));
      if (!roots.length) {
        const mds = files.filter((f) => /\.md$/i.test(f[0]));
        if (mds.length !== 1) throw bad("没找到 SKILL.md。技能要是一个带 SKILL.md 的文件夹、它的 zip 包，或者单个 .md 文件");
        const name = safe(front(mds[0][1].toString("utf8")).name ?? path.posix.basename(mds[0][0], path.posix.extname(mds[0][0])));
        await fs.rm(path.join(skills, name), { recursive: true, force: true });
        await write(path.join(skills, name, "SKILL.md"), mds[0][1]);
        return send(200, { installed: [name] });
      }
      const done = [];
      for (const r of roots) {
        const mine = files.filter((f) => r === "" || f[0].startsWith(r + "/"));
        if (mine.length > 300) throw bad("一个技能最多 300 个文件");
        const sk = mine.find((f) => isSkill(f[0]) && path.posix.dirname(f[0]) === (r || "."));
        const name = safe(front(sk[1].toString("utf8")).name ?? (path.posix.basename(r) || "技能"));
        const dir = path.join(skills, name);
        await fs.rm(dir, { recursive: true, force: true });
        for (const [f, d] of mine) { const sub = r ? f.slice(r.length + 1) : f; await write(path.join(dir, isSkill(sub) ? "SKILL.md" : sub), d); }
        done.push(name);
      }
      return send(200, { installed: done });
    }
    if (!p[1] && m === "POST") {
      const b = await json(req), name = safe(b.name), content = String(b.content || "").trim();
      if (!content) throw bad("技能内容不能为空");
      if (b.id?.startsWith(PRE)) throw bad("内置技能不能修改，可以新建一个同类的");
      if (b.id && b.id !== name && (await exists(path.join(skills, b.id)))) {
        if (await exists(path.join(skills, name))) throw bad("已经有同名技能了");
        await fs.rename(path.join(skills, b.id), path.join(skills, name));
      }
      await write(path.join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${String(b.description || "").replace(/[\r\n]/g, " ").trim()}\n---\n\n${content}\n`);
      return send(200, { id: name });
    }
    const dir = await dirOf(p[1]);
    if (!dir) throw new PlatformError("NOT_FOUND", "没有这个技能");
    if (p[2] === "files" && m === "GET") {
      const r = rel(p.slice(3).join("/"));
      if (!r) throw bad("文件路径不对");
      let t;
      try { t = await fs.readFile(path.join(dir, r), "utf8"); } catch { throw new PlatformError("NOT_FOUND", "技能里没有这个文件"); }
      return send(200, { path: r, content: t.slice(0, 300000), truncated: t.length > 300000 });
    }
    if (m === "GET") {
      const s = (await all()).find((x) => x.id === p[1]);
      const canvas = await fs.readFile(path.join(dir, "CANVAS.md"), "utf8").catch(() => "");
      const body = front(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).body;
      return send(200, { ...s, content: (canvas.trim() ? `${body}\n\n${canvas.trim()}` : body).slice(0, 60000) });
    }
    if (m === "DELETE") {
      if (p[1].startsWith(PRE)) throw bad("内置技能不能卸载");
      await fs.rm(dir, { recursive: true, force: true });
      return send(200, { ok: true });
    }
    return false;
  };
}
