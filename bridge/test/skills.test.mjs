import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { skillRoutes, front } from "../skills.mjs";

const setup = async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "sk-"));
  const write = async (f, d) => { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, d); };
  let body = null;
  const route = skillRoutes({ dataDir, json: async () => body, write });
  const call = async (m, p, b) => { body = b; let out; await route(p, m, null, (c, o) => { out = { c, o }; }); return out.o; };
  return { dataDir, call };
};

test("内置技能：官方 H3 带参考文件，不能卸载", async () => {
  const { call } = await setup();
  const l = await call("GET", ["skills"]);
  const h3 = l.find((s) => s.id === "builtin:h3-prompt-writing");
  assert.equal(h3.official, true);
  assert.deepEqual(h3.files, ["references/base-en.txt", "references/ref-en.txt"]);
  assert.ok((await call("GET", ["skills", "builtin:h3-prompt-writing"])).content.includes("冲呀AI画布"));
  assert.ok((await call("GET", ["skills", "builtin:h3-prompt-writing", "files", "references", "ref-en.txt"])).content.length > 1000);
  await assert.rejects(call("DELETE", ["skills", "builtin:分镜脚本"]));
});

test("安装文件夹、单个 md，卸载", async () => {
  const { call, dataDir } = await setup();
  const r = await call("POST", ["skills", "install"], { files: [
    { path: "repo/skills/a/SKILL.md", text: "---\nname: 技能A\n---\n做法" },
    { path: "repo/skills/a/references/x.txt", data: Buffer.from("你好").toString("base64") },
    { path: "repo/../evil.txt", text: "x" },
  ] });
  assert.deepEqual(r.installed, ["技能A"]);
  assert.equal((await call("GET", ["skills", "技能A", "files", "references", "x.txt"])).content, "你好");
  assert.deepEqual((await call("POST", ["skills", "install"], { files: [{ path: "笔记.md", text: "内容" }] })).installed, ["笔记"]);
  await call("DELETE", ["skills", "技能A"]);
  await assert.rejects(fs.access(path.join(dataDir, "skills", "技能A")));
});

test("description 多行写法", () => {
  assert.equal(front("---\nname: x\ndescription: >\n  一\n  二\n---\nb").description, "一 二");
});
