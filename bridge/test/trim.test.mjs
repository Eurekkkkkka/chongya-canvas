import test from "node:test";
import assert from "node:assert/strict";
import { trimOf, trimError } from "../../src/lib/trim.ts";
const n = (options) => ({ kind: "asset", options });
test("没填就不截取，只有素材节点才算", () => {
  assert.equal(trimOf(n({}), "audio"), null);
  assert.equal(trimOf(n({ start: " " }), "audio"), null);
  assert.equal(trimOf(n({ start: "1" }), "image"), null);
  assert.equal(trimOf({ kind: "workflow", options: { start: "1" } }, "audio"), null);
  assert.deepEqual(trimOf(n({ start: "1.5", cap: "9" }), "audio"), { start: 1.5 });
  assert.deepEqual(trimOf(n({ cap: "81", rate: "16" }), "video"), { cap: 81, rate: 16 });
});
test("填错会说明哪里错", () => {
  assert.match(trimError("audio", { start: 3, end: 3 }), /结束秒/);
  assert.match(trimError("audio", { start: NaN }), /起始秒/);
  assert.match(trimError("video", { cap: 1.5 }), /整数/);
  assert.match(trimError("video", { rate: 61 }), /60/);
  assert.equal(trimError("audio", { end: 2 }), null);
  assert.equal(trimError("video", { cap: 0, skip: 0, rate: 0 }), null);
});
