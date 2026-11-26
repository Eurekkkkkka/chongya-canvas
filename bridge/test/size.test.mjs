import test from "node:test";
import assert from "node:assert/strict";
import { calcSize, matchSize, padSize, parseSize } from "../../src/lib/size.ts";
test("尺寸：比例和清晰度换算、反推", () => {
  assert.deepEqual(calcSize("16:9", 1920 * 1080, 8), { w: 1920, h: 1080 });
  assert.deepEqual(calcSize("16:9", 1920 * 1080, 16), { w: 1920, h: 1088 });
  assert.deepEqual(matchSize({ w: 1080, h: 1920 }, 8), { ratio: "9:16", tier: "1080P" });
  assert.deepEqual(matchSize({ w: 904, h: 1600 }, 8), { ratio: "9:16", tier: null });
  assert.deepEqual(matchSize({ w: 300, h: 4000 }, 8), { ratio: null, tier: null });
  assert.equal(parseSize("竖屏 9:16"), null);
});
test("外补：先缩再加边，按 8 取整", () => {
  assert.deepEqual(padSize({ w: 2560, h: 1440 }, 1280, { left: 200, top: 200, right: 200, bottom: 200 }), { bw: 1280, bh: 720, w: 1680, h: 1120 });
});
