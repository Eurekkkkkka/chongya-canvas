import test from "node:test";
import assert from "node:assert/strict";
import { isShotPort, modeOf, shotError, shotSeconds, slotsOf, totalSeconds } from "../../src/lib/shots.ts";

const m = (x) => ({ label: x.key, hint: "", start: null, end: null, images: 0, videos: 0, audios: 0, need: false, source: false, ports: [], ...x });
const d = { mode: "i2v", maxSeconds: 10, maxTotal: 20, modes: [m({ key: "i2v", start: "required" }), m({ key: "t2v" }), m({ key: "fl2v", start: "optional", end: "optional", need: true }), m({ key: "r2v", images: 3, videos: 2, audios: 1, need: true }), m({ key: "v2v", source: true, ports: [{ key: "in_source", type: "video", label: "源视频" }] }), m({ key: "x", missing: "缺模型" })] };
const n = (o) => ({ refs: ["a", "b"], options: o });
const all = { "shot.a.text": "甲", "shot.b.text": "乙" };

test("秒数默认 5，超出按上限", () => {
  assert.equal(shotSeconds(n({}), "a", d), 5);
  assert.equal(shotSeconds(n({ "shot.a.sec": "99" }), "a", d), 10);
  assert.equal(totalSeconds(n({ "shot.a.sec": "3" }), d), 8);
});
test("模式：默认、选过的、旧数据", () => {
  assert.equal(modeOf(n({}), d).key, "i2v");
  assert.equal(modeOf(n({ mode: "r2v" }), d).key, "r2v");
  assert.equal(modeOf(n({}), { maxSeconds: 10, maxTotal: 20 }).key, "i2v");
});
test("素材口：首帧和第一张参考图共用", () => {
  assert.deepEqual(slotsOf(d.modes[2], "a").map((s) => s.port), ["a", "a:end"]);
  assert.deepEqual(slotsOf(d.modes[3], "a").map((s) => s.port), ["a", "a:i1", "a:i2", "a:v0", "a:v1", "a:a0"]);
  assert.ok(isShotPort(n({}), "a:v0") && isShotPort(n({}), "b") && !isShotPort(n({}), "in_source"));
});
test("依次指出缺图、缺内容、太长", () => {
  assert.match(shotError(n(all), d, (k) => k === "a"), /镜头 2 还没连首帧/);
  assert.match(shotError(n({ "shot.a.text": " " }), d, () => true), /镜头 1 还没写/);
  assert.match(shotError(n({ ...all, "shot.a.sec": "10", "shot.b.sec": "10" }), { ...d, maxTotal: 15 }, () => true), /最长 15 秒/);
  assert.equal(shotError(n(all), d, () => true), null);
});
test("各模式的素材要求", () => {
  const go = (mode, linked) => shotError(n({ ...all, mode }), d, linked);
  assert.equal(go("t2v", () => false), null);
  assert.match(go("v2v", () => false), /源视频/);
  assert.equal(go("v2v", (k) => k === "in_source"), null);
  assert.match(go("fl2v", (k) => k === "a:end"), /镜头 2 至少接一个/);
  assert.equal(go("r2v", (k) => k === "a:a0" || k === "b:i2"), null);
  assert.match(go("x", () => true), /缺模型/);
});
