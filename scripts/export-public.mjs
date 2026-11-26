// 把私有仓库导出成开源仓库：去掉内部资料，课程目录换成示例。每次发版前运行
// 用法：node scripts/export-public.mjs [目标目录]   默认 ../chongya-canvas
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const to = path.resolve(process.argv[2] || path.join(root, "..", "chongya-canvas"));
// 不公开：需求与商务文档、镜像工作流清单、魔搭说明、本脚本以外的发布细节不受影响
const SKIP = [/^docs\/需求文档\.md$/, /^docs\/云扉镜像工作流清单\.md$/, /^docs\/魔搭仓库说明\.md$/, /^bridge\/data\/catalog\.json$/];
// 示例目录保留的工作流：每类挑一两条，去掉默认提示词和说明
const SAMPLE = ["文生图丨Z-image", "图片编辑丨Klein", "图片高清放大丨Seedvr2", "抠图丨BiRefNet", "扩图丨Klein", "图生视频丨Wan2.2", "变声器丨Seed VC", "导演台丨Minimax H3", "导演台丨Bernini", "导演台丨LTX2.3"];

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
if (fs.existsSync(to)) for (const f of fs.readdirSync(to)) if (f !== ".git") fs.rmSync(path.join(to, f), { recursive: true, force: true });
let n = 0;
for (const f of files) {
  if (SKIP.some((r) => r.test(f)) || !fs.existsSync(path.join(root, f))) continue;
  fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true });
  fs.copyFileSync(path.join(root, f), path.join(to, f));
  n++;
}
const all = JSON.parse(fs.readFileSync(path.join(root, "bridge/data/catalog.json"), "utf8"));
const sample = SAMPLE.map((name) => all.find((w) => w.name === name)).filter(Boolean).map(({ promptDefault, help, ...w }) => ({ ...w, ...(promptDefault !== undefined ? { promptDefault: "" } : {}) }));
if (sample.length < 6) throw new Error("示例目录太少，检查 SAMPLE 里的名字");
fs.mkdirSync(path.join(to, "bridge/data"), { recursive: true });
fs.writeFileSync(path.join(to, "bridge/data/catalog.json"), JSON.stringify(sample, null, 1) + "\n");
// 公开仓库里不该出现的东西，出现就停下
let leak = "";
try {
  leak = execFileSync("git", ["grep", "-nIE", "-e", "BEGIN .*PRIVATE", "-e", '"seed": *"[0-9a-f]{64}"', "-e", "untrusted comment: (rsign|minisign) encrypted secret", "--no-index", "--", ".", ":!scripts/export-public.mjs"], { cwd: to, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch { /* 没找到 */ }
if (leak) {
  console.error("✖ 发现疑似密钥，停止：\n" + leak);
  process.exit(1);
}
console.log(`✔ 导出 ${n} 个文件和 ${sample.length} 条示例工作流到 ${to}`);
