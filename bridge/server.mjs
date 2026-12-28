import http from "node:http";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLATFORMS, PlatformError } from "./platforms.mjs";
import { vault } from "./vault.mjs";
import { llmRoutes } from "./llm.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const ASSET = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4", "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/mp4": ".m4a" };
const STATUS = { AUTH: 401, NO_TOKEN: 409, NO_MODEL: 409, LLM: 502, NOT_FOUND: 404, BAD_REQUEST: 400, TOO_LARGE: 413 };

const LOCAL_PORTS = [8188, 8189, 8190, 8191, 8192, 8193, 8194, 8195, 18188];
function parseLocalPort(input) {
  const raw = String(input ?? "").trim();
  if (!raw) throw new PlatformError("BAD_REQUEST", "请输入本机地址，例如 http://127.0.0.1:8188");
  if (/^\d+$/.test(raw)) {
    const p = Number(raw);
    if (p >= 1 && p <= 65535) return p;
    throw new PlatformError("BAD_REQUEST", "端口号必须在 1 到 65535 之间");
  }
  if (/[@?#\s]/.test(raw)) throw new PlatformError("BAD_REQUEST", "地址格式不对，只支持 http://127.0.0.1:<端口>");
  let rest = raw;
  if (raw.startsWith("http://")) rest = raw.slice(7);
  else if (raw.includes("://")) throw new PlatformError("BAD_REQUEST", "仅支持 http://127.0.0.1:<端口> 本机直连");
  const hp = rest.replace(/\/+$/, "");
  if (hp.includes("/")) throw new PlatformError("BAD_REQUEST", "地址里不要带路径，例如 http://127.0.0.1:8188");
  const i = hp.indexOf(":");
  if (i <= 0) throw new PlatformError("BAD_REQUEST", "缺少端口号，例如 http://127.0.0.1:8188");
  const host = hp.slice(0, i).toLowerCase(), ps = hp.slice(i + 1);
  if (host !== "127.0.0.1" && host !== "localhost") throw new PlatformError("BAD_REQUEST", "为了安全，仅支持连接本机 127.0.0.1 地址，不支持局域网或外网地址");
  const p = Number(ps);
  if (!/^\d+$/.test(ps) || p < 1 || p > 65535) throw new PlatformError("BAD_REQUEST", "端口号必须在 1 到 65535 之间");
  return p;
}
async function probeLocalPort(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/system_stats`, { signal: AbortSignal.timeout(800), redirect: "error" });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    if (!j?.system || typeof j.system !== "object") return null;
    const g = j.devices?.[0];
    return {
      id: String(port),
      name: `麒扉（本机）:${port}`,
      port,
      url: `http://127.0.0.1:${port}`,
      gpu: g?.name ? String(g.name).replace(/^cuda:0 /, "").split(" : ")[0].replace("NVIDIA GeForce ", "") : null,
      vramGB: typeof g?.vram_total === "number" ? Math.round(g.vram_total / 1073741824) : null,
      comfy: j.system.comfyui_version ? String(j.system.comfyui_version) : null,
      source: "probe",
    };
  } catch {
    return null;
  }
}

export function createBridge({ dataDir, platforms = PLATFORMS, platformOptions = {}, secrets = vault(dataDir), dist = path.join(here, "../dist"), demoDelay = 900 }) {
  const session = crypto.randomBytes(24).toString("hex");
  const catalog = JSON.parse(readFileSync(path.join(here, "data/catalog.json"), "utf8"));
  if (process.env.CANVAS_EXTRA) catalog.push(...JSON.parse(readFileSync(process.env.CANVAS_EXTRA, "utf8"))); // 开发用：多加几条工作流
  const tasks = new Map();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const sample = crypto.createHash("sha256").update(png).digest("hex").slice(0, 32) + ".png";
  const demoPro = { id: "demo-pro", name: "数字人口播丨Minimax", category: "数字人", inputs: [], output: "video", hasPrompt: false, status: "pro", pro: { heading: "数字人口播专业版——获取方式", items: [{ kind: "demo", type: "image", caption: "1：点击观看效果" }, { kind: "contact", type: "image", caption: "2：联系作者定制" }, { kind: "preview", type: "image", caption: "3：试用后领取整套专业版资料" }] } };
  const gone = new Set(); // 开发用：资产里删掉的
  let last = null; // 开发用：最近一次提交，测试核对用
  let output = null;
  let live = null; // 开发用：假装连着某台实例
  let liveName = null;
  const bad = (m) => new PlatformError("BAD_REQUEST", m);
  const known = (p) => {
    if (!Object.hasOwn(platforms, p)) throw new PlatformError("NOT_FOUND", "不支持的平台");
    return (t) => platforms[p](t, platformOptions[p]);
  };
  const readBody = async (req, max) => {
    const a = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > max) throw new PlatformError("TOO_LARGE", "文件太大，上限 200 MB");
      a.push(c);
    }
    return Buffer.concat(a);
  };
  const json = async (req) => {
    const b = await readBody(req, 20 * 1024 * 1024);
    try {
      return b.length ? JSON.parse(b) : {};
    } catch {
      throw bad("请求格式错误");
    }
  };
  const write = async (f, d) => {
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f + ".tmp", d);
    await fs.rename(f + ".tmp", f);
  };
  // 旧版单项目文件转成第一个项目
  const migrate = async () => {
    const old = path.join(dataDir, "project.json");
    let j;
    try { j = JSON.parse(await fs.readFile(old, "utf8")); } catch { return; }
    await write(path.join(dataDir, "projects", "migrated.json"), JSON.stringify({ version: 1, name: "未命名项目", nodes: j.nodes ?? [], edges: j.edges ?? [], viewport: j.viewport ?? { x: 60, y: 40, k: 1 }, cover: null }));
    await fs.rename(old, old + ".migrated");
  };
  // 演示任务：不连实例，只模拟状态。接入课程接口后替换这里。
  const demo = (t) => {
    if (t.cancelled) return { ...t.pub, status: "cancelled", progress: 0, demo: true };
    const now = Date.now() - t.createdAt;
    if (now < demoDelay) return { ...t.pub, status: "queued", progress: 0, demo: true };
    if (now < demoDelay * 4) {
      // 模拟 ComfyUI 的节点进度：12 个节点，第 5 个是采样，走 20 步
      const f = (now - demoDelay) / (demoDelay * 3), x = f * 12, done = Math.floor(x), step = x - done;
      const names = ["加载模型", "加载图片", "CLIP文本编码", "空Latent", "K采样器", "VAE解码", "图像缩放", "图像缩放", "合并", "预览", "VAE编码", "保存图像"];
      const sampler = done === 4;
      return { ...t.pub, status: "running", progress: Math.floor(f * 100), stage: { done, total: 12, node: names[done], value: sampler ? Math.floor(step * 20) : 0, max: sampler ? 20 : 0 }, demo: true };
    }
    if (live) return { ...t.pub, status: "done", progress: 100, results: [{ type: t.pub.output, name: sample }] }; // 假装连着实例时给真素材
    return { ...t.pub, status: "done", progress: 100, demo: true };
  };

  const llm = llmRoutes({ dataDir, secrets, json, write });
  async function api(req, res, url) {
    const send = (c, o) => {
      res.writeHead(c, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(o));
    };
    const p = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
    const m = req.method;
    if (p[0] === "accounts") {
      if (!p[1]) return send(200, await Promise.all(Object.keys(platforms).map(async (id) => ({ id, hasToken: await secrets.has(id) }))));
      const make = known(p[1]);
      if (p[2] === "token" && m === "PUT") {
        const token = String((await json(req)).token || "").trim().replace(/^Bearer\s+/i, "");
        if (!/^[\x21-\x7e]{6,4096}$/.test(token)) throw bad("令牌格式不对，请检查是否复制完整");
        const balance = await make(token).balance(); // 先验证，通过才保存
        await secrets.set(p[1], token);
        return send(200, { ok: true, balance });
      }
      if (p[2] === "token" && m === "DELETE") {
        await secrets.del(p[1]);
        return send(200, { ok: true });
      }
      const token = await secrets.get(p[1]);
      if (!token) throw new PlatformError("NO_TOKEN", "还没有填写令牌");
      const c = make(token);
      if (p[2] === "overview" && m === "GET") {
        const [balance, instances] = await Promise.all([c.balance(), c.instances()]);
        return send(200, { balance, instances, canIdleStop: !!c.idleStop });
      }
      if (p[2] === "instances" && p[3] && !p[4] && m === "GET") return send(200, await c.instance(p[3]));
      if (p[2] === "instances" && p[4] === "connect") {
        live = p[1] + ":" + p[3];
        await write(path.join(dataDir, "assets", sample), png);
        return send(200, { connected: true, key: live, workflows: catalog.length, info: { gpu: "RTX 5090", vramGB: 32, comfy: "0.42.1" } });
      }
      if (p[2] === "instances" && p[4] === "shutdown" && m === "POST") {
        if ((await json(req)).confirm !== true) throw bad("需要确认关机");
        await c.shutdown(p[3]);
        return send(200, { ok: true });
      }
      if (p[2] === "instances" && p[4] === "release" && m === "POST" && c.release) {
        if ((await json(req)).confirm !== true) throw bad("需要确认释放");
        await c.release(p[3]);
        if (live === p[1] + ":" + p[3]) live = null;
        return send(200, { ok: true });
      }
      if (p[2] === "instances" && p[4] === "idle-stop" && m === "POST" && c.idleStop) {
        await c.idleStop(p[3]);
        return send(200, { ok: true });
      }
    }
    if (p[0] === "local") {
      if (p[1] === "instances" && m === "GET") {
        const found = (await Promise.all(LOCAL_PORTS.map(probeLocalPort))).filter(Boolean);
        return send(200, found);
      }
      if (p[1] === "connect" && m === "POST") {
        const b = await json(req);
        const port = typeof b.port === "number" && Number.isInteger(b.port) && b.port >= 1 && b.port <= 65535 ? b.port : parseLocalPort(b.url);
        const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : `麒扉（本机）:${port}`;
        live = `local:${port}`;
        liveName = name;
        await write(path.join(dataDir, "assets", sample), png);
        return send(200, { connected: true, local: true, key: live, name, workflows: catalog.length, info: { gpu: "本机模拟", vramGB: 8, comfy: "dev", image: "本机实例" } });
      }
    }
    if (p[0] === "workflows" && m === "POST") return send(200, { connected: !!live });
    if (p[0] === "workflows" && m === "GET") return send(200, { source: live ? "live" : "offline", workflows: live === "xiangong:1001" ? catalog.filter((w) => w.status === "ready").slice(0, 5) : live ? [...(process.env.CANVAS_MISSING ? catalog.map((w, i) => (i % 4 ? { ...w, status: "adapting", missing: { models: ["示例模型.safetensors", `模型${i % 3}.safetensors`], nodes: [] } } : w)) : catalog), demoPro] : catalog });
    const set = { dir: output, suggested: "D:\\文档\\冲呀AI画布\\output" };
    if (p[0] === "settings") {
      if (p[1] === "default") { output = set.dir = set.suggested; }
      if (p[1] === "open" && !output) throw bad("还没设置输出文件夹");
      return send(200, set);
    }
    if (p[0] === "open-console") return send(200, { ok: true });
    if (p[0] === "service") return send(200, { id: (await json(req)).ids[2] });
    if (p[0] === "outputs" && p[1] === "delete") { const ids = (await json(req)).ids ?? []; ids.forEach((x) => gone.add(x)); return send(200, { deleted: ids.length, failed: 0 }); }
    if (p[0] === "outputs") return send(200, m === "POST" ? { ok: true } : [...tasks].filter(([id, t]) => demo(t).results && !gone.has(id + "-0")).map(([id, t]) => ({ id: id + "-0", name: sample, type: t.pub.output, title: catalog.find((w) => w.id === t.pub.workflowId)?.name, workflow: t.pub.workflowId, at: Math.floor(t.createdAt / 1000), file: "x" })).reverse());
    if (p[0] === "values") return send(200, ["站姿", "坐姿"].flatMap((g) => Array.from({ length: 6 }, (_, i) => ["正面", "侧面"].map((v) => `[标准全身] ${g} / P0${10 + i} ${g}动作${i + 1} / ${v}`)).flat()));
    if (p[0] === "pro") return send(200, { name: p[2] === "2" ? null : sample });
    if (p[0] === "connection") {
      if (m === "DELETE") { live = null; liveName = null; }
      const isLocal = !!live && live.startsWith("local:");
      return send(200, { connected: !!live, local: isLocal, key: live, name: isLocal ? (liveName || `麒扉（本机）:${live.slice(6)}`) : "漫剧课程实例", workflows: catalog.length, info: { gpu: isLocal ? "本机模拟" : "RTX 5090", vramGB: isLocal ? 8 : 32, comfy: "0.42.1" } });
    }
    if (p[0] === "projects") {
      const dir = path.join(dataDir, "projects");
      await migrate();
      if (!p[1] && m === "GET") {
        const l = [];
        for (const n of await fs.readdir(dir).catch(() => [])) {
          if (!/^[\w-]{1,40}\.json$/.test(n)) continue;
          try {
            const j = JSON.parse(await fs.readFile(path.join(dir, n), "utf8"));
            l.push({ id: n.slice(0, -5), name: String(j.name || "未命名项目"), updatedAt: (await fs.stat(path.join(dir, n))).mtimeMs, nodeCount: j.nodes?.length ?? 0, cover: j.cover ?? null });
          } catch {
            l.push({ id: n.slice(0, -5), name: "（文件损坏）" + n, updatedAt: 0, nodeCount: 0, cover: null });
          }
        }
        return send(200, l.sort((x, y) => y.updatedAt - x.updatedAt));
      }
      const valid = (j) => {
        if (!j || j.version !== 1 || typeof j.name !== "string" || !Array.isArray(j.nodes) || !Array.isArray(j.edges)) throw bad("项目内容不完整");
        return JSON.stringify(j);
      };
      if (!p[1] && m === "POST") {
        const id = crypto.randomUUID();
        await write(path.join(dir, id + ".json"), valid(await json(req)));
        return send(200, { id });
      }
      if (!/^[\w-]{1,40}$/.test(p[1] || "")) throw new PlatformError("NOT_FOUND", "没有这个项目");
      const f = path.join(dir, p[1] + ".json");
      if (m === "GET") {
        let t;
        try { t = await fs.readFile(f, "utf8"); } catch { throw new PlatformError("NOT_FOUND", "没有这个项目"); }
        try { return send(200, JSON.parse(t)); } catch { throw new PlatformError("PLATFORM", "项目文件损坏，原文件未改动"); }
      }
      if (m === "PUT") {
        await fs.access(f).catch(() => { throw new PlatformError("NOT_FOUND", "这个项目已被删除"); });
        await write(f, valid(await json(req)));
        return send(200, { ok: true });
      }
      if (m === "DELETE") {
        await fs.mkdir(path.join(dataDir, "deleted"), { recursive: true });
        await fs.rename(f, path.join(dataDir, "deleted", Date.now() + "-" + p[1] + ".json"));
        return send(200, { ok: true });
      }
    }
    if (p[0] === "assets") {
      if (m === "POST") {
        const type = (req.headers["content-type"] || "").split(";")[0];
        if (!Object.hasOwn(ASSET, type)) throw bad("只支持 PNG、JPG、WebP、MP4、WebM、MP3、WAV、M4A");
        const b = await readBody(req, 200 * 1024 * 1024);
        const name = crypto.createHash("sha256").update(b).digest("hex").slice(0, 32) + ASSET[type];
        await write(path.join(dataDir, "assets", name), b);
        return send(200, { name, type, size: b.length });
      }
      if (m === "GET" && /^[0-9a-f]{32}\.\w{3,4}$/.test(p[1] || "")) {
        const type = Object.keys(ASSET).find((k) => ASSET[k] === path.extname(p[1]));
        try {
          const b = await fs.readFile(path.join(dataDir, "assets", p[1]));
          res.writeHead(200, { "Content-Type": type || "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000" });
          return res.end(b);
        } catch {
          throw new PlatformError("NOT_FOUND", "素材文件不见了");
        }
      }
    }
    if (p[0] === "queue") {
      const l = [...tasks].map(([id, t]) => ({ id, t, st: demo(t).status })).filter((x) => ["queued", "running"].includes(x.st)).sort((a, b) => (a.st === b.st ? a.t.createdAt - b.t.createdAt : a.st === "running" ? -1 : 1));
      return send(200, l.map((x) => ({ key: x.id, id: x.id, title: catalog.find((w) => w.id === x.t.pub.workflowId)?.name, output: x.t.pub.output, status: x.st })));
    }
    if (p[0] === "tasks") {
      if (m === "POST" && !p[1]) {
        const b = await json(req);
        const w = catalog.find((x) => x.id === b.workflowId);
        if (!w || w.status !== "ready") throw bad("这条工作流暂不能运行");
        if (typeof b.clientTaskId !== "string" || !b.clientTaskId || b.clientTaskId.length > 64) throw bad("缺少任务编号");
        for (const i of w.inputs) if (i.mask === "required" && !b.masks?.[i.key]) throw bad("还没涂抹要处理的区域");
        last = b;
        // 同一编号不重复提交
        if (!tasks.has(b.clientTaskId)) tasks.set(b.clientTaskId, { createdAt: Date.now(), pub: { id: b.clientTaskId, workflowId: w.id, output: w.output } });
        return send(200, demo(tasks.get(b.clientTaskId)));
      }
      if (p[1] === "last-submit") return send(200, last);
      const t = tasks.get(p[1]);
      if (!t) return send(404, { code: "UNKNOWN_TASK", message: "结果未知：本地服务重启过，请确认后再重新生成" });
      if (m === "GET") return send(200, demo(t));
      if (m === "DELETE") {
        if (demo(t).status !== "done") t.cancelled = true;
        return send(200, demo(t));
      }
    }
    if ((await llm(p, m, req, res, send)) !== false) return;
    throw new PlatformError("NOT_FOUND", "没有这个接口");
  }

  const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    const fail = (c, o) => {
      if (res.headersSent) return res.end();
      res.writeHead(c, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(o));
    };
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'");
    // 防 DNS 重绑定与跨站请求：校验 Host、会话 Cookie，写操作再要求自定义头
    if (!hosts.includes(req.headers.host)) return fail(403, { code: "FORBIDDEN", message: "拒绝访问" });
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith("/api/")) {
        const ok = (req.headers.cookie || "").split(/;\s*/).includes(`canvas_session=${session}`);
        const origin = req.headers.origin;
        const same = !origin || hosts.some((h) => origin === `http://${h}`);
        if (!ok || !same || (req.method !== "GET" && req.headers["x-canvas"] !== "1")) return fail(403, { code: "FORBIDDEN", message: "会话已失效，请刷新窗口" });
        return await api(req, res, url);
      }
      let f = path.join(dist, path.normalize(decodeURIComponent(url.pathname)));
      if (!f.startsWith(path.resolve(dist))) return fail(403, { code: "FORBIDDEN", message: "拒绝访问" });
      if (!path.extname(f)) f = path.join(dist, "index.html");
      const b = await fs.readFile(f);
      const h = { "Content-Type": MIME[path.extname(f)] || "application/octet-stream" };
      if (f.endsWith("index.html")) {
        h["Set-Cookie"] = `canvas_session=${session}; HttpOnly; SameSite=Strict; Path=/`;
        h["Cache-Control"] = "no-store";
      }
      res.writeHead(200, h);
      res.end(b);
    } catch (e) {
      if (e instanceof PlatformError) return fail(STATUS[e.code] || 502, { code: e.code, message: e.message });
      if (e.code === "ENOENT") return fail(404, { code: "NOT_FOUND", message: "找不到文件" });
      fail(500, { code: "INTERNAL", message: "本地服务出错" });
    }
  });
  return { server, session };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = process.env.CANVAS_DATA || path.join(process.env.LOCALAPPDATA || ".", "ComfyCanvasPrototype");
  const { server } = createBridge({ dataDir });
  server.listen(Number(process.env.PORT || 17890), "127.0.0.1", () => console.log(`画布原型：http://127.0.0.1:${server.address().port}`));
}
