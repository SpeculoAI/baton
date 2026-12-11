import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import { COMMANDS, wantsHelp } from "#src/install/usage";
import { cli, exec } from "#test/helpers";

const run = (...args: string[]) =>
  exec(process.execPath, [cli, ...args], { cwd: os.tmpdir(), timeout: 8000 });

test("every command prints help with exit 0, listing each option it parses", async () => {
  for (const [name, def] of Object.entries(COMMANDS)) {
    const { stdout } = await run(name, "--help");
    assert.ok(stdout.startsWith(`Usage: baton ${name}`), name);
    for (const key of Object.keys("options" in def ? def.options : {}))
      assert.ok(stdout.includes(`--${key}`), `${name} --${key}`);
    assert.ok(stdout.includes("-h, --help"), name);
  }
});

test("旧 worktree 命令提示迁移，顶层帮助不再列出它", async () => {
  for (const args of [[], ["add"], ["ls"], ["rm"], ["add", "--help"]]) {
    await assert.rejects(run("worktree", ...args), (error: { stdout: string; code: number }) => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), {
        status: "failed",
        summary:
          "baton worktree has been removed; use --isolate for task worktrees, or wt / git worktree directly.",
      });
      return true;
    });
  }
  assert.doesNotMatch((await run("--help")).stdout, /^  worktree\b/m);
});

test("-h works after other flags and on nested actions; start does not read stdin", async () => {
  assert.match((await run("start", "--target", "codex", "-h")).stdout, /^Usage: baton start/);
  assert.equal((await run("stats", "-h")).stdout, (await run("stats", "--help")).stdout);
  assert.match((await run("rules", "init", "--help")).stdout, /^Usage: baton rules init/);
});

test("reply -h documents file arguments and settings updates", async () => {
  const { stdout } = await run("reply", "-h");
  assert.match(stdout.split("\n")[0], /\[--file <path>\[:N\[-M\]\]\]\.\.\./);
  assert.match(stdout, /--file <path>.*repeatable.*path:N.*path:N-M.*Sensitive files/);
  assert.match(
    stdout.split("\n")[0],
    /\[--scope <glob>\]\.\.\. \[--scope-on-violation warn\|fail\] \[--check <cmd>\] \[--model <id>\]/,
  );
  assert.match(stdout, /--scope <glob>.*baseline/);
  assert.match(stdout.split("\n")[0], /\[--add-scope <glob>\]\.\.\./);
  assert.match(stdout, /--add-scope <glob>.*Append allowed paths.*repeatable.*keep its baseline/);
  assert.match(stdout, /--check <cmd>.*clear/i);
  assert.match(stdout, /--model <id>.*clear/i);
  assert.match(stdout, /model_unavailable.*pre_work_failed/);
});

test("apply -h 说明可重复传入的 trailer 和 hook 环境变量", async () => {
  const { stdout } = await run("apply", "-h");
  assert.match(stdout.split("\n")[0], /\[--trailer <Key: Value>\]\.\.\. \[--env <KEY=VAL>\]\.\.\./);
  assert.match(stdout, /--trailer <Key: Value>.*commit trailer.*repeatable/);
  assert.match(stdout, /--env <KEY=VAL>.*Git commit hooks.*repeatable/);
});

test("global help: no command, --help, -h and help <command>", async () => {
  for (const args of [[], ["--help"], ["-h"], ["help"]]) {
    const { stdout } = await run(...args);
    assert.match(stdout, /^Usage: baton <command>/);
    for (const name of Object.keys(COMMANDS)) assert.ok(stdout.includes(`  ${name} `), name);
  }
  assert.match((await run("help", "wait")).stdout, /^Usage: baton wait/);
  await assert.rejects(
    run("help", "nope"),
    (error: { stdout: string }) => JSON.parse(error.stdout).status === "failed",
  );
});

test("wantsHelp ignores anything after --", () => {
  assert.equal(wantsHelp(["--prompt", "x", "--", "--help"]), false);
  assert.equal(wantsHelp(["--prompt=--help"]), false);
  assert.equal(wantsHelp(["x", "-h"]), true);
});

test("update and uninstall reject install-only flags", async () => {
  await assert.rejects(run("update", "--force"), (error: { stdout: string }) =>
    /--force/.test(JSON.parse(error.stdout).summary),
  );
  await assert.rejects(run("uninstall", "--skip-global"), (error: { stdout: string }) =>
    /--skip-global/.test(JSON.parse(error.stdout).summary),
  );
});

test("install help separates --via from --rulesync", async () => {
  const stdout = (await run("install", "--help")).stdout;
  assert.match(stdout, /--via <plugin\|rulesync>/);
  assert.match(stdout, /--rulesync-dir <dir>/);
  assert.match(stdout, /Not --rulesync/);
  assert.match(stdout, /--via and --rulesync-dir select the rulesync install channel/);
  await assert.rejects(run("update", "--via", "rulesync"), (error: { stdout: string }) =>
    /--via/.test(JSON.parse(error.stdout).summary),
  );
});
