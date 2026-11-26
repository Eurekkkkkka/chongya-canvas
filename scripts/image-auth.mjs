// 镜像鉴权：生成密钥、给镜像做鉴权插件。由你自己在终端运行，私钥和密码只在本机。
// 第一次：  node scripts/image-auth.mjs keygen
// 做插件：  node scripts/image-auth.mjs make "慎银镜像"      （后面可加镜像编号，逗号隔开，只认这些编号）
//           出来的文件夹整个放进镜像的 ComfyUI/custom_nodes，重启 ComfyUI，保存镜像。一个镜像做一次
import crypto from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = process.env.CANVAS_IMAGE_KEY || path.join(os.homedir(), ".tauri", "canvas-image.key");
const PUB = process.env.CANVAS_IMAGE_PUB || path.join(root, "src-tauri", "image-auth.pub");
const OUT = process.env.CANVAS_IMAGE_OUT || path.join(root, "..", "镜像鉴权插件");
const DOMAIN = "chongya-canvas-image-v1\n";
const die = (m) => { console.error("✖ " + m); process.exit(1); };

async function ask(q) {
  if (process.env.CANVAS_IMAGE_PASSWORD !== undefined) return process.env.CANVAS_IMAGE_PASSWORD; // 只给自动测试用
  const i = process.stdin;
  if (!i.isTTY) die("请在自己的终端里运行");
  process.stdout.write(q);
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
const rawPublic = (k) => k.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");

async function keygen() {
  if (existsSync(KEY)) die(`已经有密钥了：${KEY}\n  换密钥会让以前的镜像全部失效，确定要换就先自己挪走它`);
  const a = await ask("给鉴权私钥设个密码（至少 8 位，输入时不显示）：");
  if (a.length < 8) die("密码太短");
  if ((await ask("再输一遍：")) !== a) die("两次不一样");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  mkdirSync(path.dirname(KEY), { recursive: true });
  writeFileSync(KEY, privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: a }), { mode: 0o600, flag: "wx" });
  writeFileSync(PUB, rawPublic(publicKey) + "\n");
  console.log(`✔ 私钥：${KEY}\n  把它和密码备份到别处，丢了就得换密钥、重做全部镜像的插件、重发画布\n  公钥已写进 ${path.relative(root, PUB)}，重新打包画布后生效`);
}

async function make(name, ids) {
  if (!name || /[\\/:*?"<>|]/.test(name)) die('用法：node scripts/image-auth.mjs make "镜像名" [镜像编号]');
  if (!existsSync(KEY)) die("还没有密钥，先运行 node scripts/image-auth.mjs keygen");
  const dir = path.join(OUT, name, "chongya-canvas-auth"), seal = path.join(dir, "seal.json");
  if (existsSync(seal)) die("这个镜像的插件已经做过：" + dir + "\n  直接用它就行。确实要重做，先把这个文件夹挪走");
  let key;
  try { key = crypto.createPrivateKey({ key: readFileSync(KEY), passphrase: await ask("鉴权私钥的密码（输入时不显示）：") }); } catch { die("密码不对"); }
  if (!existsSync(PUB) || rawPublic(crypto.createPublicKey(key)) !== readFileSync(PUB, "utf8").trim()) die("私钥和画布里的公钥不是一对");
  // 每个镜像一把自己的小钥匙，主私钥不进镜像
  const own = crypto.generateKeyPairSync("ed25519");
  const seed = own.privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("hex");
  const payload = JSON.stringify({ name, imageIds: (ids ?? "").split(",").map((s) => s.trim()).filter(Boolean), key: rawPublic(own.publicKey), at: new Date().toISOString() });
  const sig = crypto.sign(null, Buffer.from(DOMAIN + payload), key).toString("hex");
  mkdirSync(dir, { recursive: true });
  copyFileSync(path.join(root, "scripts/image-plugin/__init__.py"), path.join(dir, "__init__.py"));
  writeFileSync(seal, JSON.stringify({ payload, sig, seed }));
  console.log(`✔ 「${name}」的插件做好了：\n  ${dir}\n  把 chongya-canvas-auth 整个文件夹放进镜像的 ComfyUI/custom_nodes，重启 ComfyUI，再保存镜像`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "keygen") await keygen();
else if (cmd === "make") await make(...rest);
else die("用法：node scripts/image-auth.mjs keygen | make");
