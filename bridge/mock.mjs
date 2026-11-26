// 仅供开发：用假平台启动，任何令牌都能通过，不访问外网。node bridge/mock.mjs
import os from "node:os";
import path from "node:path";
import { createBridge } from "./server.mjs";
let state = "running";
const inst = (id) => ({ id, name: "漫剧课程实例", state, gpu: "RTX 5090", region: "华东一区", imageId: "1", pricePerHour: 2.69 });
const fake = (idle) => () => ({
  balance: async () => ({ amount: 128.5, unit: idle ? "算力点" : "元" }),
  instances: async () => (state === "destroyed" ? [] : [inst("1001")]),
  release: async () => { state = "stopping"; setTimeout(() => (state = "destroyed"), 4000); },
  instance: async (id) => ({ ...inst(id), ssh: { host: "demo.example", port: 42429, user: "root", hasPassword: true } }),
  shutdown: async () => { state = "stopping"; setTimeout(() => (state = "stopped"), 4000); },
  ...(idle ? { idleStop: async () => {} } : {}),
});
const m = new Map();
const secrets = { has: async (k) => m.has(k), get: async (k) => m.get(k) ?? null, set: async (k, v) => void m.set(k, v), del: async (k) => void m.delete(k) };
const { server } = createBridge({ dataDir: path.join(os.tmpdir(), "canvas-mock"), platforms: { aigate: fake(true), xiangong: fake(false) }, secrets, demoDelay: Number(process.env.CANVAS_DELAY || 900) });
server.listen(17891, "127.0.0.1", () => console.log("模拟平台：http://127.0.0.1:17891"));
