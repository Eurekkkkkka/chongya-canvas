import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { aigate, xiangong, PlatformError } from "../platforms.mjs";
import { createBridge } from "../server.mjs";
import { vault } from "../vault.mjs";

const mk = (routes, log = []) => async (u, o) => {
  const url = new URL(u);
  log.push({ p: url.pathname, m: o.method, h: o.headers, b: o.body });
  const r = routes[url.pathname];
  const v = typeof r === "function" ? r(o) : r;
  return { status: v?.status ?? 200, text: async () => v?.raw ?? JSON.stringify(v?.json ?? v) };
};
const memory = () => {
  const m = new Map();
  return { m, has: async (k) => m.has(k), get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v), del: async (k) => void m.delete(k) };
};
async function run(opts, fn) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "cc-"));
  const { server, session } = createBridge({ dataDir, demoDelay: 10, secrets: memory(), ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const H = { cookie: `canvas_session=${session}`, "x-canvas": "1", "content-type": "application/json" };
  try {
    await fn({ b: `http://127.0.0.1:${port}`, H, port });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test("云扉：SSH 端口取 instancePort，长 ID 不丢精度，不返回密码", async () => {
  const log = [];
  const raw = '{"code":0,"data":{"instanceId":1096749550260588544,"operationStatus":"2","instanceUtilList":[{"name":"ssh","port":22,"instancePort":"42429","host":"h.example","userAccount":"root","password":"SECRET"}]},"ok":true}';
  const i = await aigate("tok123", { fetchImpl: mk({ "/api/openapi/instance/get": { raw } }, log) }).instance("1");
  assert.equal(i.id, "1096749550260588544");
  assert.equal(i.ssh.port, 42429);
  assert.equal(i.state, "running");
  assert.ok(!JSON.stringify(i).includes("SECRET"));
  assert.equal(log[0].h.Authorization, "Bearer tok123");
});
test("云扉：424 视为令牌失效", async () => {
  const f = mk({ "/api/openapi/user/balance": { status: 424, json: { code: 1, msg: "用户凭证已过期" } } });
  await assert.rejects(aigate("x", { fetchImpl: f }).balance(), (e) => e.code === "AUTH");
});
test("云扉：闲时关机参数符合文档", async () => {
  const log = [];
  await aigate("x", { fetchImpl: mk({ "/api/openapi/instance/setTimerStop": { code: 0, data: true } }, log) }).idleStop("9");
  assert.deepEqual(JSON.parse(log[0].b), { instanceId: "9", stopType: "2", utilizationRate: 10, leisureTime: 30 });
});
test("仙宫云：Bearer 不行时改试裸令牌，之后沿用", async () => {
  const log = [];
  const f = mk({ "/open/balance": (o) => (o.headers.Authorization === "abc" ? { success: true, data: { balance: 12.5 } } : { success: false, code: 1000, msg: "未找到访问令牌" }) }, log);
  const c = xiangong("abc", { fetchImpl: f });
  assert.equal((await c.balance()).amount, 12.5);
  await c.balance();
  assert.equal(log.length, 3);
});
test("仙宫云：关机走释放 GPU", async () => {
  const log = [];
  await xiangong("a", { fetchImpl: mk({ "/open/instance/shutdown_release_gpu": { success: true, data: null } }, log) }).shutdown("z");
  assert.equal(JSON.parse(log[0].b).id, "z");
});
test("适配器没有部署、开机、销毁等能力", () => {
  for (const f of [aigate, xiangong]) for (const k of Object.keys(f("a"))) assert.ok(["balance", "instances", "instance", "shutdown", "idleStop"].includes(k), k);
});
test("没有会话、跨站来源、伪造 Host 都被拒绝", () =>
  run({}, async ({ b, H, port }) => {
    assert.equal((await fetch(b + "/api/accounts")).status, 403);
    assert.equal((await fetch(b + "/api/accounts", { headers: { ...H, origin: "http://evil.test" } })).status, 403);
    assert.equal((await fetch(b + "/api/projects", { method: "PUT", headers: { cookie: H.cookie }, body: "{}" })).status, 403);
    const s = await new Promise((r) => http.get({ port, host: "127.0.0.1", path: "/api/accounts", headers: { ...H, host: "evil.test" } }, (x) => r(x.statusCode)));
    assert.equal(s, 403);
  }));
test("令牌先验证后保存，失败不落盘，响应里没有令牌", () => {
  const sec = memory();
  let good = false;
  const fake = () => ({
    balance: async () => {
      if (!good) throw new PlatformError("AUTH", "令牌无效");
      return { amount: 1, unit: "元" };
    },
  });
  return run({ secrets: sec, platforms: { aigate: fake } }, async ({ b, H }) => {
    const put = () => fetch(b + "/api/accounts/aigate/token", { method: "PUT", headers: H, body: JSON.stringify({ token: "Bearer topsecret123" }) });
    assert.equal((await put()).status, 401);
    assert.equal(sec.m.size, 0);
    good = true;
    const r = await put();
    assert.equal(r.status, 200);
    assert.equal(sec.m.get("aigate"), "topsecret123");
    assert.ok(!(await r.text()).includes("topsecret"));
    assert.ok(!(await (await fetch(b + "/api/accounts", { headers: H })).text()).includes("topsecret"));
  });
});
test("关机必须带确认", () =>
  run({ secrets: { ...memory(), get: async () => "t" }, platforms: { aigate: () => ({ shutdown: async () => {} }) } }, async ({ b, H }) => {
    const u = b + "/api/accounts/aigate/instances/1/shutdown";
    assert.equal((await fetch(u, { method: "POST", headers: H, body: "{}" })).status, 400);
    assert.equal((await fetch(u, { method: "POST", headers: H, body: '{"confirm":true}' })).status, 200);
  }));
test("同一任务编号不重复提交，未知任务返回 404", () =>
  run({}, async ({ b, H }) => {
    const w = (await (await fetch(b + "/api/workflows", { headers: H })).json()).workflows.find((x) => x.status === "ready");
    const p = () => fetch(b + "/api/tasks", { method: "POST", headers: H, body: JSON.stringify({ clientTaskId: "t1", workflowId: w.id }) }).then((r) => r.json());
    await p();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await p()).status, "done");
    assert.equal((await fetch(b + "/api/tasks/none", { headers: H })).status, 404);
  }));
test("目录里没有工作流 JSON", () => {
  const t = readFileSync(new URL("../data/catalog.json", import.meta.url), "utf8");
  assert.ok(!/class_type|widgets_values|safetensors/.test(t));
});
test("素材按内容去重，路径穿越无效", () =>
  run({}, async ({ b, H }) => {
    const up = () => fetch(b + "/api/assets", { method: "POST", headers: { ...H, "content-type": "image/png" }, body: Buffer.from("abc") }).then((r) => r.json());
    assert.equal((await up()).name, (await up()).name);
    assert.equal((await fetch(b + "/api/assets/..%2Ftokens.json", { headers: H })).status, 404);
  }));
test("DPAPI 加密往返，磁盘上没有明文", { skip: process.platform !== "win32", timeout: 60000 }, async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "cv-"));
  await vault(d).set("aigate", "plain-token-值");
  assert.ok(!readFileSync(path.join(d, "tokens.json"), "utf8").includes("plain-token"));
  assert.equal(await vault(d).get("aigate"), "plain-token-值");
  await vault(d).del("aigate");
  assert.equal(await vault(d).has("aigate"), false);
});
test("本机麒扉连接：仅允许 127.0.0.1，拒绝局域网和 https", () =>
  run({}, async ({ b, H }) => {
    const post = (body) => fetch(b + "/api/local/connect", { method: "POST", headers: H, body: JSON.stringify(body) });
    assert.equal((await post({ url: "http://192.168.1.5:8188" })).status, 400);
    assert.equal((await post({ url: "https://127.0.0.1:8188" })).status, 400);
    assert.equal((await post({ url: "http://example.com:8188" })).status, 400);
    const ok = await (await post({ url: "http://127.0.0.1:18188", name: "图片编辑丨Krea2" })).json();
    assert.equal(ok.connected, true);
    assert.equal(ok.local, true);
    assert.equal(ok.key, "local:18188");
    const list = await fetch(b + "/api/local/instances", { headers: H });
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(await list.json()));
  }));
test("项目：新建、保存、列表、删除进已删除文件夹，坏内容拒绝", () =>
  run({}, async ({ b, H }) => {
    const call = (m, p, o) => fetch(b + "/api/projects" + p, { method: m, headers: H, body: o && JSON.stringify(o) });
    const file = { version: 1, name: "甲", nodes: [], edges: [], viewport: { x: 0, y: 0, k: 1 } };
    const { id } = await (await call("POST", "", file)).json();
    assert.equal((await call("PUT", "/" + id, { ...file, name: "乙" })).status, 200);
    assert.equal((await call("PUT", "/" + id, { name: "坏" })).status, 400);
    assert.equal((await (await call("GET", "")).json())[0].name, "乙");
    assert.equal((await call("GET", "/..%2F..%2Ftokens")).status, 404);
    assert.equal((await call("DELETE", "/" + id)).status, 200);
    assert.equal((await call("PUT", "/" + id, file)).status, 404);
  }));
