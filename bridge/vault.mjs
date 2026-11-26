// 令牌用 Windows DPAPI（当前用户）加密后存盘。正式版改由 Rust 端写入凭据管理器。
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

function ps(script, input) {
  return new Promise((ok, bad) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", bad);
    p.on("close", (c) => (c === 0 && out.trim() ? ok(out.trim()) : bad(new Error("凭据加解密失败"))));
    p.stdin.end(input); // 内容只走标准输入，不进命令行
  });
}
const HEAD = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $i=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ";
const run = (op, b64) => ps(`${HEAD}[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($i,$null,'CurrentUser'))`, b64);

export function vault(dir) {
  const file = path.join(dir, "tokens.json");
  const cache = new Map();
  const load = async () => {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      return {};
    }
  };
  const save = async (o) => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file + ".tmp", JSON.stringify(o));
    await fs.rename(file + ".tmp", file);
  };
  return {
    has: async (k) => !!(await load())[k],
    async get(k) {
      if (cache.has(k)) return cache.get(k);
      const c = (await load())[k];
      if (!c) return null;
      const t = Buffer.from(await run("Unprotect", c), "base64").toString("utf8");
      cache.set(k, t);
      return t;
    },
    async set(k, t) {
      const o = await load();
      o[k] = await run("Protect", Buffer.from(t, "utf8").toString("base64"));
      await save(o);
      cache.set(k, t);
    },
    async del(k) {
      const o = await load();
      delete o[k];
      await save(o);
      cache.delete(k);
    },
  };
}
