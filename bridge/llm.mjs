// 浏览器开发用：语言模型、聊天会话、技能。接口和桌面端 Rust 那边一致。
import { promises as fs } from "node:fs";
import path from "node:path";
import { PlatformError } from "./platforms.mjs";
import { skillRoutes } from "./skills.mjs";

const bad = (m) => new PlatformError("BAD_REQUEST", m);
const NO_MODEL = "还没有设置语言模型。到右上角“连接云平台”→“语言模型”里添加";
export const baseOf = (u) => {
  const s = String(u || "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "").replace(/\/+$/, "");
  if (!/^https?:\/\/\S{3,}$/.test(s)) throw bad("Base URL 要以 http:// 或 https:// 开头，例如 https://api.deepseek.com/v1");
  return s;
};
const cleanKey = (k) => String(k || "").trim().replace(/^Bearer\s+/, "").trim();
const explain = (status, body) => {
  let msg = "";
  try { const v = JSON.parse(body); msg = v.error?.message ?? v.message ?? (typeof v.error === "string" ? v.error : ""); } catch { msg = String(body).slice(0, 160); }
  const why = { 401: "API 密钥不对，或者没有这个模型的权限", 403: "API 密钥不对，或者没有这个模型的权限", 404: "地址或模型名不对（404）。Base URL 一般以 /v1 结尾", 402: "账户余额不足", 429: "请求太频繁或额度用完了，稍后再试", 400: "请求被拒绝（400）" }[status] ?? (status >= 500 ? "模型服务那边出错了，稍后再试" : "请求失败");
  return msg.trim() ? `${why}：${msg.trim()}` : `${why}（${status}）`;
};
const validId = (id) => /^[\w-]{4,40}$/.test(id || "");

export function llmRoutes({ dataDir, secrets, json, write }) {
  const file = path.join(dataDir, "llm.json"), chats = path.join(dataDir, "chats");
  const read = async () => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return { models: [], default: null }; } };
  const list = async () => { const v = await read(); for (const m of v.models) m.hasKey = await secrets.has("llm:" + m.id); return v; };
  const pick = async (id) => {
    const v = await read();
    const m = id ? v.models.find((x) => x.id === id) : v.models.find((x) => x.id === v.default) ?? v.models[0];
    if (!m) throw new PlatformError("NO_MODEL", NO_MODEL);
    return m;
  };
  const target = async (b) => {
    const saved = b.id ? (await read()).models.find((m) => m.id === b.id) : null;
    const base = baseOf(String(b.baseUrl || "").trim() || saved?.baseUrl), model = String(b.model || "").trim() || saved?.model;
    if (!model) throw bad("请填写模型名");
    const key = cleanKey(b.key) || (b.id ? await secrets.get("llm:" + b.id) : "");
    if (!key) throw bad("请填写 API 密钥");
    return { base, model, key };
  };
  const stops = new Map();
  const skills = skillRoutes({ dataDir, json, write });

  return async function route(p, m, req, res, send) {
    if (p[0] === "llm") {
      if (!p[1] && m === "GET") return send(200, await list());
      if (p[1] === "models" && m === "PUT") {
        if (!validId(p[2])) throw bad("编号不对");
        const b = await json(req), base = baseOf(b.baseUrl), model = String(b.model || "").trim();
        if (!model) throw bad("请填写模型名，例如 deepseek-chat");
        const key = cleanKey(b.key);
        if (key) await secrets.set("llm:" + p[2], key);
        else if (!(await secrets.has("llm:" + p[2]))) throw bad("请填写 API 密钥");
        const v = await read(), item = { id: p[2], name: String(b.name || "").trim().slice(0, 40) || model, baseUrl: base, model, context: Math.min(2000, Math.max(4, Number(b.context) || 64)) };
        const i = v.models.findIndex((x) => x.id === p[2]);
        if (i >= 0) v.models[i] = item; else v.models.push(item);
        if (!v.models.some((x) => x.id === v.default)) v.default = p[2];
        await write(file, JSON.stringify(v, null, 1));
        return send(200, await list());
      }
      if (p[1] === "models" && m === "DELETE") {
        const v = await read();
        v.models = v.models.filter((x) => x.id !== p[2]);
        if (v.default === p[2]) v.default = v.models[0]?.id ?? null;
        await write(file, JSON.stringify(v, null, 1));
        await secrets.del("llm:" + p[2]);
        return send(200, await list());
      }
      if (p[1] === "default") {
        const v = await read(), id = (await json(req)).id;
        if (!v.models.some((x) => x.id === id)) throw new PlatformError("NO_MODEL", NO_MODEL);
        v.default = id;
        await write(file, JSON.stringify(v, null, 1));
        return send(200, await list());
      }
      if (p[1] === "test") {
        const { base, model, key } = await target(await json(req)), t0 = Date.now();
        let r;
        try {
          r = await fetch(base + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "只回复两个字：可用" }], max_tokens: 16, stream: false }), signal: AbortSignal.timeout(60000) });
        } catch (e) {
          throw new PlatformError("NETWORK", e.name === "TimeoutError" ? "等了 60 秒没有回应，检查地址或网络" : "连不上这个地址，检查 Base URL 和网络");
        }
        const body = await r.text();
        if (!r.ok) throw new PlatformError("LLM", explain(r.status, body));
        let v;
        try { v = JSON.parse(body); } catch { throw new PlatformError("LLM", "地址能连上，但返回的不是 OpenAI 兼容格式。检查 Base URL 是否以 /v1 结尾"); }
        if (!v.choices?.length) throw new PlatformError("LLM", "地址能连上，但没有返回内容。检查模型名");
        const msg = v.choices[0].message ?? {};
        return send(200, { ok: true, ms: Date.now() - t0, reply: String(msg.content?.trim() || msg.reasoning_content || "").trim().slice(0, 60), model: v.model ?? model });
      }
      if (p[1] === "stop") {
        stops.get((await json(req)).rid)?.abort();
        return send(200, { ok: true });
      }
      if (p[1] === "chat" && m === "POST") {
        // 一行一个 JSON：{t:"text"|"think"|"tool"} 片段，最后 {t:"end", result} 或 {t:"error"}
        const b = await json(req), mo = await pick(b.model), key = await secrets.get("llm:" + mo.id);
        if (!key) throw new PlatformError("NO_MODEL", "这个模型还没有填 API 密钥");
        const ac = new AbortController();
        stops.set(b.rid, ac);
        res.on("close", () => ac.abort());
        res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
        const out = (o) => res.write(JSON.stringify(o) + "\n");
        const acc = { text: "", think: "", calls: [], finish: null };
        const take = (v) => {
          const c = v.choices?.[0];
          if (!c) return;
          if (c.finish_reason) acc.finish = c.finish_reason;
          const d = c.delta ?? c.message ?? {};
          for (const [k, f] of [["think", "reasoning_content"], ["think", "reasoning"], ["text", "content"]]) if (typeof d[f] === "string" && d[f]) { if (k === "text") acc.text += d[f]; else acc.think += d[f]; out({ t: k, v: d[f] }); }
          (d.tool_calls ?? []).forEach((t, n) => {
            const i = t.index ?? n, e = (acc.calls[i] ??= { id: "", name: "", arguments: "" });
            if (t.id) e.id = t.id;
            if (t.function?.name) e.name += t.function.name;
            if (typeof t.function?.arguments === "string") e.arguments += t.function.arguments;
            out({ t: "tool", i, name: e.name });
          });
        };
        const done = () => ({ content: acc.text, reasoning: acc.think, toolCalls: acc.calls.filter((c) => c?.name).map((c, i) => ({ id: c.id || "call_" + i, name: c.name, arguments: c.arguments.trim() || "{}" })), finish: acc.finish });
        try {
          const r = await fetch(baseOf(mo.baseUrl) + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ ...b.body, model: mo.model, stream: true }), signal: ac.signal });
          if (!r.ok) { const t = await r.text(); return res.end(JSON.stringify({ t: "error", code: r.status === 400 && /tool/i.test(t) ? "NO_TOOLS" : "LLM", message: explain(r.status, t) }) + "\n"); }
          if (!(r.headers.get("content-type") || "").includes("event-stream")) { take(await r.json()); return res.end(JSON.stringify({ t: "end", result: done() }) + "\n"); }
          const dec = new TextDecoder();
          let buf = "";
          for await (const c of r.body) {
            buf += dec.decode(c, { stream: true });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line.startsWith("data:")) continue;
              const d = line.slice(5).trim();
              if (d === "[DONE]") return res.end(JSON.stringify({ t: "end", result: done() }) + "\n");
              try { const v = JSON.parse(d); if (v.error?.message) return res.end(JSON.stringify({ t: "error", code: "LLM", message: "模型服务报错：" + v.error.message }) + "\n"); take(v); } catch { /* 不是 JSON 的行跳过 */ }
            }
          }
          res.end(JSON.stringify({ t: "end", result: done() }) + "\n");
        } catch (e) {
          if (ac.signal.aborted) return res.end(JSON.stringify({ t: "end", result: { ...done(), stopped: true } }) + "\n");
          res.end(JSON.stringify({ t: "error", code: "NETWORK", message: "连不上模型服务，检查网络和 Base URL" }) + "\n");
        } finally {
          stops.delete(b.rid);
        }
        return;
      }
    }
    if (p[0] === "chats") {
      if (!p[1]) {
        const l = [];
        for (const n of await fs.readdir(chats).catch(() => [])) {
          try { const v = JSON.parse(await fs.readFile(path.join(chats, n), "utf8")); l.push({ id: v.id, title: v.title, updatedAt: v.updatedAt, count: v.messages?.length ?? 0 }); } catch { /* 坏文件跳过 */ }
        }
        return send(200, l.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)));
      }
      if (!validId(p[1])) throw bad("会话编号不对");
      const f = path.join(chats, p[1] + ".json");
      if (m === "GET") { try { return send(200, JSON.parse(await fs.readFile(f, "utf8"))); } catch { throw new PlatformError("NOT_FOUND", "这个会话不见了"); } }
      if (m === "PUT") { const v = await json(req); if (v.id !== p[1] || !Array.isArray(v.messages)) throw bad("会话内容不完整"); await write(f, JSON.stringify(v)); return send(200, { ok: true }); }
      if (m === "DELETE") { await fs.rm(f, { force: true }); return send(200, { ok: true }); }
    }
    if (p[0] === "skills") return skills(p, m, req, send);
    return false;
  };
}
