import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  maybeInstallWorktrunk,
  worktrunkInstallPlan,
  WORKTRUNK_PROMPT,
} from "#src/install/install-wt";
import { cli, fakeBin, sandbox } from "#test/helpers";

function fixture(t: TestContext) {
  const { home, cwd } = sandbox(t);
  const bin = path.join(home, "bin");
  return {
    bin,
    env: {
      PATH: bin,
      BATON_HOME: cwd,
      HOME: home,
      USERPROFILE: home,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
      ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    },
  };
}

const interactiveInstall = { action: "install", interactive: true, platform: "linux" } as const;

for (const action of ["install", "update"] as const) {
  test(`${action} prompts once for missing wt and never saves a decline`, async (t) => {
    const { bin, env } = fixture(t);
    fakeBin(bin, "brew");
    const confirm = t.mock.fn(async () => false);
    const listing = { recursive: true, encoding: "utf8" } as const;
    const before = new Set(fs.readdirSync(path.dirname(bin), listing));
    const result = await maybeInstallWorktrunk({
      ...interactiveInstall,
      action,
      env,
      confirm,
      run: () => assert.fail("应跳过安装命令"),
    });

    assert.deepEqual(result, { status: "skipped" });
    assert.deepEqual(
      confirm.mock.calls.map((call) => call.arguments),
      [[WORKTRUNK_PROMPT]],
    );
    assert.equal(
      WORKTRUNK_PROMPT,
      "Install Worktrunk (wt) for enhanced --isolate worktrees (CoW copy, .worktreeinclude, hooks)? Without it, Baton falls back to minimal git worktree.",
    );
    assert.deepEqual(new Set(fs.readdirSync(path.dirname(bin), listing)), before);
  });

  test(`interactive CLI ${action} reports Worktrunk failure and preserves exit code`, (t) => {
    const { bin, env } = fixture(t);
    fakeBin(bin, "claude");
    fakeBin(
      bin,
      process.platform === "win32" ? "pwsh" : "brew",
      'console.error("token=fixture-value"); process.exitCode = 1;',
    );
    const terminal = `Object.assign(process.stdin, {
      isTTY: true,
      setRawMode(enabled) {
        if (enabled) queueMicrotask(() => this.emit('keypress', '\\r', { name: 'return' }));
      },
    });`;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(terminal)}`,
        cli,
        action,
        "--only",
        "claude",
        "--skip-global",
      ],
      {
        cwd: env.BATON_HOME,
        env,
        encoding: "utf8",
        timeout: process.platform === "win32" ? 20_000 : 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /Install Worktrunk \(wt\) for enhanced/);
    assert.match(result.stderr, /Worktrunk \(wt\) install failed: token=\[REDACTED\]/);
    assert.doesNotMatch(result.stderr, /fixture-value/);
  });
}

for (const [reason, overrides] of [
  ["uninstall", { action: "uninstall" }],
  ["dry run", { dryRun: true }],
  ["cancelled", { cancelled: true }],
  ["non-interactive", { interactive: false }],
] as const) {
  test(`skips without prompting for ${reason}`, async (t) => {
    const { env } = fixture(t);
    const result = await maybeInstallWorktrunk({
      ...interactiveInstall,
      ...overrides,
      env,
      confirm: () => assert.fail("应跳过询问"),
      run: () => assert.fail("应跳过安装命令"),
    });
    assert.deepEqual(result, { status: "skipped" });
  });
}

test("returns already_installed without prompting when wt is on PATH", async (t) => {
  const { bin, env } = fixture(t);
  fakeBin(bin, "wt");
  const result = await maybeInstallWorktrunk({
    ...interactiveInstall,
    env,
    confirm: () => assert.fail("应跳过询问"),
    run: () => assert.fail("应跳过安装命令"),
  });
  assert.deepEqual(result, { status: "already_installed" });
});

test("skips when no confirmation callback is supplied", async (t) => {
  const { env } = fixture(t);
  assert.deepEqual(await maybeInstallWorktrunk({ ...interactiveInstall, env }), {
    status: "skipped",
  });
});

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform} prefers brew, falls back to cargo, and offers manual installation`, (t) => {
    const { bin, env } = fixture(t);
    assert.equal(worktrunkInstallPlan(platform, env).command, null);
    assert.match(worktrunkInstallPlan(platform, env).manualHint, /https:\/\/worktrunk\.dev/);
    fakeBin(bin, "cargo");
    assert.deepEqual(worktrunkInstallPlan(platform, env).command, [
      "cargo",
      "install",
      "worktrunk",
    ]);
    fakeBin(bin, "brew");
    assert.deepEqual(worktrunkInstallPlan(platform, env).command, ["brew", "install", "worktrunk"]);
  });
}

test("win32 prefers pwsh, falls back to powershell, and offers manual installation", (t) => {
  const { bin, env } = fixture(t);
  const args = [
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    "irm https://github.com/max-sixty/worktrunk/releases/latest/download/worktrunk-installer.ps1 | iex",
  ];
  const manual = worktrunkInstallPlan("win32", env);
  assert.equal(manual.command, null);
  assert.match(manual.manualHint, /https:\/\/worktrunk\.dev/);
  fakeBin(bin, "powershell");
  assert.deepEqual(worktrunkInstallPlan("win32", env).command, ["powershell", ...args]);
  fakeBin(bin, "pwsh");
  assert.deepEqual(worktrunkInstallPlan("win32", env).command, ["pwsh", ...args]);
});

test("confirmed installation without a supported installer gives the manual hint", async (t) => {
  const { env } = fixture(t);
  const result = await maybeInstallWorktrunk({
    ...interactiveInstall,
    env,
    confirm: async () => true,
    run: () => assert.fail("没有可运行的安装器"),
  });
  assert.deepEqual(result, {
    status: "skipped",
    detail: worktrunkInstallPlan("linux", env).manualHint,
  });
});

test("default runner executes the planned command in the supplied environment", async (t) => {
  const { bin, env } = fixture(t);
  fakeBin(
    bin,
    "brew",
    'process.exitCode = process.argv.slice(2).join(" ") === "install worktrunk" && process.env.WT_TEST === "yes" ? 0 : 1;',
  );
  const result = await maybeInstallWorktrunk({
    ...interactiveInstall,
    env: { ...env, WT_TEST: "yes" },
    confirm: async () => true,
  });
  assert.deepEqual(result, { status: "installed", command: ["brew", "install", "worktrunk"] });
});

for (const [reason, run] of [
  ["runner failure", () => ({ ok: false, error: "token=fixture-value" })],
  [
    "runner throw",
    () => {
      throw new Error("token=fixture-value");
    },
  ],
  ["subprocess failure", undefined],
] as const) {
  test(`${reason} returns a redacted error and manual hint`, async (t) => {
    const { bin, env } = fixture(t);
    fakeBin(bin, "brew", 'console.error("token=fixture-value"); process.exitCode = 1;');
    const result = await maybeInstallWorktrunk({
      ...interactiveInstall,
      env,
      confirm: async () => true,
      run,
    });
    assert.equal(result.status, "failed");
    assert.deepEqual(result.command, ["brew", "install", "worktrunk"]);
    assert.match(result.detail ?? "", /token=\[REDACTED\]/);
    assert.match(result.detail ?? "", /https:\/\/worktrunk\.dev/);
    assert.doesNotMatch(result.detail ?? "", /fixture-value/);
  });
}

test("a rejected confirmation reports a redacted failure without running an installer", async (t) => {
  const { env } = fixture(t);
  const result = await maybeInstallWorktrunk({
    ...interactiveInstall,
    env,
    confirm: async () => {
      throw new Error("token=fixture-value");
    },
    run: () => assert.fail("应跳过安装命令"),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.command, undefined);
  assert.match(result.detail ?? "", /token=\[REDACTED\]/);
  assert.match(result.detail ?? "", /https:\/\/worktrunk\.dev/);
});

test("runner failure still returns a manual hint when the thrown value has no string conversion", async (t) => {
  const { bin, env } = fixture(t);
  fakeBin(bin, "brew");
  const result = await maybeInstallWorktrunk({
    ...interactiveInstall,
    env,
    confirm: async () => true,
    run: () => {
      throw Object.create(null);
    },
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.command, ["brew", "install", "worktrunk"]);
  assert.match(result.detail ?? "", /https:\/\/worktrunk\.dev/);
});
