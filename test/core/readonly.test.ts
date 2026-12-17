import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { getAdapter, resolveAdapterOptions } from "#src/adapters/index";
import { sandbox } from "#test/helpers";

function gitInit(cwd: string) {
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  fs.writeFileSync(path.join(cwd, "keep.txt"), "keep\n");
  git(["add", "keep.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
}

test("resolveAdapterOptions: write is the default; degraded readonly needs --allow-weak", () => {
  const codex = getAdapter("codex");
  const kimi = getAdapter("kimi");
  if (!codex || !kimi) throw new Error("missing adapter");
  assert.deepEqual(resolveAdapterOptions(codex, {}), { warnings: [] });
  assert.deepEqual(resolveAdapterOptions(codex, { mode: "write" }), { warnings: [] });
  assert.deepEqual(resolveAdapterOptions(codex, { mode: "readonly" }), {
    readonly: "os-sandbox",
    warnings: [],
  });
  assert.throws(
    () => resolveAdapterOptions(kimi, { mode: "readonly" }),
    /cannot natively enforce --readonly:.*--allow-weak/,
  );
  const weak = resolveAdapterOptions(kimi, { mode: "readonly", allowWeak: true });
  assert.equal(weak.readonly, "none");
  assert.ok(weak.warnings.length > 0);
  assert.throws(
    () => resolveAdapterOptions(codex, { mode: "readonly", allowWeak: true }),
    /does not need --allow-weak/,
  );
  assert.throws(
    () => resolveAdapterOptions(codex, { mode: "write", allowWeak: true }),
    /does not need --allow-weak/,
  );
});

test("readonly dirty → readonly_violation; clean still succeeds; reply allowed", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  s.env.FAKE_WRITE = "leak.txt";
  const dirty = await s.run("start", "--target", "codex", "--prompt", "hi", "--mode", "readonly");
  assert.equal(dirty.status, "running");
  assert.equal(dirty.mode, "readonly");
  assert.equal(dirty.enforcement, "os-sandbox");
  const violated = await s.until(dirty.task_id);
  assert.equal(violated.status, "readonly_violation");
  assert.match(violated.summary || "", /readonly_violation/);
  assert.deepEqual(violated.readonly_violations, ["leak.txt"]);

  fs.rmSync(path.join(s.cwd, "leak.txt"), { force: true });
  delete s.env.FAKE_WRITE;
  const again = await s.run("reply", dirty.task_id, "--prompt", "restore");
  assert.equal(again.status, "running");
  assert.equal(s.meta(dirty.task_id).mode, "readonly");
  const restored = await s.until(dirty.task_id);
  assert.equal(restored.status, "success");
  assert.equal(Object.hasOwn(restored, "readonly_violations"), false);

  const clean = await s.run(
    "start",
    "--target",
    "codex",
    "--prompt",
    "clean",
    "--mode",
    "readonly",
  );
  const ok = await s.until(clean.task_id);
  assert.equal(ok.status, "success");
});

test("readonly + scope: readonly violation takes precedence", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  s.env.FAKE_WRITE = "leak.txt";
  const started = await s.run(
    "start",
    "--target",
    "codex",
    "--prompt",
    "hi",
    "--mode",
    "readonly",
    "--scope",
    "keep.txt",
    "--scope-on-violation",
    "fail",
  );
  const done = await s.until(started.task_id);
  assert.equal(done.status, "readonly_violation");
});

test("readonly: reply uses a fresh baseline that includes changes made between turns", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  s.env.FAKE_WRITE = "leak.txt";
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--mode", "readonly");
  assert.ok(started.readonly_baseline?.head);
  const first = await s.until(started.task_id);
  assert.equal(first.status, "readonly_violation");
  delete s.env.FAKE_WRITE;
  fs.writeFileSync(path.join(s.cwd, "host.txt"), "host edit between turns\n");
  const again = await s.run("reply", started.task_id, "--prompt", "again");
  assert.equal(again.status, "running");
  const second = await s.until(started.task_id);
  assert.equal(second.status, "success");
});

test("readonly skips source-tag trust rules in worker stdin even with tags and excerpts", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const inputFile = path.join(s.home, "input.txt");
  s.env.FAKE_INPUT_FILE = inputFile;
  const started = await s.run(
    "start",
    "--target",
    "codex",
    "--mode",
    "readonly",
    "--prompt",
    "[read keep.txt:1] Independent review.",
    "--file",
    "keep.txt:1",
  );
  assert.equal((await s.until(started.task_id)).status, "success");
  const sent = fs.readFileSync(inputFile, "utf8");
  assert.doesNotMatch(sent, /\[Baton handoff\]/);
  assert.doesNotMatch(sent, /use them directly/);
});
