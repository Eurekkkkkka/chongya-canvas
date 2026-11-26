import test from "node:test";
import assert from "node:assert/strict";
import { order, upstream, affected } from "../../src/lib/plan.ts";
const E = [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "x", to: "c" }];
test("按连线排序，与摆放先后无关", () => { const o = order(["c", "b", "x", "a"], E); assert.ok(o.indexOf("a") < o.indexOf("b") && o.indexOf("b") < o.indexOf("c") && o.indexOf("x") < o.indexOf("c")); });
test("运行到这里只含上游", () => assert.deepEqual(upstream("b", E).sort(), ["a", "b"]));
test("只跑需要的，连带下游", () => { assert.deepEqual(affected(["a", "b", "c", "x"], E, (i) => i === "b"), ["b", "c"]); assert.deepEqual(affected(["a", "b"], E, () => false), []); });
