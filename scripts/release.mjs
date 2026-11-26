// 生成发布文件：签名安装包 + latest.json。由你自己在终端运行，私钥密码只在本机用。
// 用法：node scripts/release.mjs "更新说明文件.md"
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "https://www.modelscope.cn/datasets/yzk0805/course-canvas-release/resolve/master/";
const KEY = process.env.CANVAS_KEY || path.join(os.homedir(), ".tauri", "course-canvas-2.key");
const die = (m) => { console.error("✖ " + m); process.exit(1); };

const version = JSON.parse(readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8")).version;
const exe = process.env.CANVAS_EXE || path.join(root, `src-tauri/target/release/bundle/nsis/冲呀AI画布_${version}_x64-setup.exe`);
if (!existsSync(exe)) die(`没有找到 ${version} 的安装包，先打包`);
if (!existsSync(KEY)) die("没有找到签名私钥 " + KEY);
const notesFile = process.argv[2];
if (!notesFile || !existsSync(notesFile)) die("请给出更新说明文件，例如：node scripts/release.mjs docs/更新说明.md");

async function ask(q) {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD !== undefined) return process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  process.stdout.write(q);
  const i = process.stdin;
  if (!i.isTTY) die("请在自己的终端里运行");
  i.setRawMode(true); i.resume(); i.setEncoding("utf8");
  let s = "";
  return new Promise((ok) => {
    const on = (chunk) => {
      for (const c of chunk) {
        if (c === "\u0003") process.exit(1);
        if (c === "\r" || c === "\n") { i.setRawMode(false); i.pause(); i.off("data", on); process.stdout.write("\n"); return ok(s); }
        if (c === "\u007f" || c === "\b") s = s.slice(0, -1);
        else s += c;
      }
    };
    i.on("data", on);
  });
}
const password = await ask("签名私钥的密码（输入时不显示）：");
const out = process.env.CANVAS_OUT || path.join(root, "..", "发布", version);
mkdirSync(out, { recursive: true });
const name = `course-canvas_${version}_x64-setup.exe`, file = path.join(out, name);
copyFileSync(exe, file);
// 密码走环境变量，不进命令行
const r = spawnSync(process.execPath, [path.join(root, "node_modules/@tauri-apps/cli/tauri.js"), "signer", "sign", "-f", KEY, file], { env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password, TAURI_SIGNING_PRIVATE_KEY: undefined }, encoding: "utf8" });
if (r.status !== 0 || !existsSync(file + ".sig")) die("签名失败，多半是密码不对。\n" + (r.stderr || "").split("\n").slice(0, 3).join("\n"));
const signature = readFileSync(file + ".sig", "utf8").trim();
const latest = { version, notes: readFileSync(notesFile, "utf8").trim(), pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"), platforms: { "windows-x86_64": { signature, url: (process.env.CANVAS_REPO || REPO) + name } } };
writeFileSync(path.join(out, "latest.json"), JSON.stringify(latest, null, 2));
console.log(`✔ ${version} 发布文件在 ${out}\n  1. 先上传 ${name}\n  2. 再上传 latest.json（覆盖旧的）\n  .sig 文件不用上传`);
