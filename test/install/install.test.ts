import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  commandsFor,
  hasInstallRecord,
  planInstall,
  readInstalled,
  REPO,
  runInstall,
  writeInstalled,
} from "#src/install/install";
import { rulesyncRefChange, summarizeResult } from "#src/install/install-ui";
import { isAlive } from "#src/shared/process";
import { exec, exe, fakeBin } from "#test/helpers";

const cli = path.resolve(import.meta.dirname, "../../src/cli.ts");

function bins(t: test.TestContext, names: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-bins-"));
  const log = path.join(dir, "log");
  for (const name of names) {
    fakeBin(
      dir,
      name,
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");\n`,
    );
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, log };
}

const argsOf = (
  id: string,
  action: "install" | "update" | "uninstall",
  opts?: { force?: boolean },
) => commandsFor(id, action, opts).map((step) => step.args);

test("install / update / uninstall commands and specs are consistent for all five agents", () => {
  const id = "baton@speculoai";
  assert.deepEqual(argsOf("claude", "install"), [
    ["plugin", "uninstall", "baton@agent-plugin-agent"],
    ["plugin", "marketplace", "remove", "agent-plugin-agent"],
    ["plugin", "marketplace", "add", REPO],
    ["plugin", "install", id],
  ]);
  assert.deepEqual(argsOf("claude", "update"), [
    ["plugin", "marketplace", "update", "speculoai"],
    ["plugin", "update", id],
  ]);
  assert.deepEqual(argsOf("claude", "uninstall"), [["plugin", "uninstall", id]]);

  assert.deepEqual(argsOf("codex", "install"), [
    ["plugin", "remove", "baton@agent-plugin-agent"],
    ["plugin", "marketplace", "remove", "agent-plugin-agent"],
    ["plugin", "marketplace", "add", REPO],
    ["plugin", "add", id],
  ]);
  assert.deepEqual(argsOf("codex", "update"), [
    ["plugin", "marketplace", "upgrade", "speculoai"],
    ["plugin", "add", id],
  ]);
  assert.deepEqual(argsOf("codex", "uninstall"), [["plugin", "remove", id]]);

  assert.deepEqual(argsOf("cursor", "install"), [
    ["plugin", "marketplace", "remove", "https://github.com/wei292224644/agent-plugin-agent"],
    ["plugin", "marketplace", "add", REPO],
  ]);
  assert.equal(commandsFor("cursor", "install")[0].soft, true);
  assert.equal(commandsFor("cursor", "install")[1].soft, undefined);
  assert.deepEqual(argsOf("cursor", "update"), [["plugin", "marketplace", "update", "speculoai"]]);
  assert.deepEqual(argsOf("cursor", "uninstall"), [
    ["plugin", "marketplace", "remove", "speculoai"],
  ]);

  assert.deepEqual(argsOf("agy", "install"), [["plugin", "install", REPO]]);
  assert.deepEqual(argsOf("agy", "update"), [["plugin", "install", REPO]]);
  assert.deepEqual(argsOf("agy", "uninstall"), [["plugin", "uninstall", "baton"]]);

  assert.deepEqual(argsOf("gemini", "install"), [["extensions", "install", REPO, "--consent"]]);
  assert.deepEqual(argsOf("gemini", "update"), [["extensions", "update", "baton"]]);
  assert.deepEqual(argsOf("gemini", "uninstall"), [["extensions", "uninstall", "baton"]]);
});

test("--force uninstalls the current ID before installing", () => {
  const args = argsOf("gemini", "install", { force: true });
  assert.deepEqual(args, [
    ["extensions", "uninstall", "baton"],
    ["extensions", "install", REPO, "--consent"],
  ]);
});

test("install migration steps are soft failures; the real install is not", () => {
  const steps = commandsFor("claude", "install");
  assert.equal(steps[0].soft, true);
  assert.equal(steps[1].soft, true);
  assert.equal(steps[2].soft, true);
  assert.equal(steps[3].soft, undefined);
});

test("--only with an unknown or undetected agent errors; update uses only the record by default", () => {
  const env = { PATH: "" };
  assert.throws(() => planInstall({ action: "install", only: ["nope"], env }), /unknown/i);
  assert.throws(() => planInstall({ action: "install", only: ["claude"], env }), /not detected/i);
  const update = planInstall({ action: "update", recorded: ["gemini", "claude"], env });
  assert.deepEqual(
    update.hosts.map((host) => host.id),
    [],
  );
  assert.deepEqual(update.missing, ["gemini", "claude"]);
});

test("--dry-run only lists commands, does not run them, and does not write installed.json", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir, log } = bins(t, ["claude"]);
  const env = { ...process.env, PATH: dir, BATON_HOME: home };
  const out = JSON.parse(
    (
      await exec(
        process.execPath,
        [cli, "install", "--dry-run", "--only", "claude", "--skip-global"],
        { env, timeout: 8000 },
      )
    ).stdout,
  );
  assert.equal(out.dry_run, true);
  assert.equal(out.global, undefined);
  assert.equal(out.note, undefined);
  assert.equal(out.hosts[0].id, "claude");
  assert.deepEqual(out.hosts[0].commands, [
    ...argsOf("claude", "install"),
    ...argsOf("claude", "update"),
  ]);
  assert.equal(out.hosts[0].bin, path.join(dir, exe("claude")));
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.existsSync(path.join(home, "installed.json")), false);
});

test("global install failure still continues; hard failure writes no record; soft failure does not block later agents", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeInstalled(["codex"], home);
  const { dir } = bins(t, ["claude", "gemini"]);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    only: ["claude", "gemini"],
    env: { PATH: dir },
    home,
    spawn(command, args) {
      calls.push(`${path.parse(command).name} ${args.join(" ")}`);
      if (command === "npm") return { status: 1, stderr: "EACCES" };
      if (args.at(-1) === "baton@speculoai") return { status: 1, stderr: "install failed" };
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result.global?.ok, false);
  assert.match(ran.result.global?.error ?? "", /EACCES/);
  assert.equal(ran.result.hosts[0].ok, false);
  assert.equal(ran.result.hosts[1].ok, true);
  assert.ok(calls.some((line) => line.startsWith("gemini ")));
  assert.deepEqual(readInstalled(home), ["codex", "gemini"]);
});

test("install calls global npm and the agent, and writes the record on success", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir, log } = bins(t, ["gemini", "npm"]);
  const env = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH || ""}`,
    BATON_HOME: home,
  };
  const out = JSON.parse(
    (await exec(process.execPath, [cli, "install", "--only", "gemini"], { env, timeout: 8000 }))
      .stdout,
  );
  assert.equal(out.hosts[0].ok, true);
  assert.equal(out.global.ok, true);
  assert.equal(out.note, "Restart open agent sessions to load the updated skills and MCP.");
  assert.deepEqual(readInstalled(home), ["gemini"]);
  const text = fs.readFileSync(log, "utf8");
  const version = JSON.parse(
    fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  ).version;
  assert.match(
    text,
    new RegExp(`npm install -g @speculoai/baton@${version.replaceAll(".", "\\.")}`),
  );
  assert.match(text, /extensions install https:\/\/github.com\/SpeculoAI\/baton/);
  assert.doesNotMatch(text, /extensions update/);
});

test("install updates and records an already-installed target", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude", "gemini"]);
  for (const [id, status] of [
    ["claude", 0],
    ["gemini", 1],
  ] as const) {
    const calls: string[][] = [];
    const ran = await runInstall({
      action: "install",
      only: [id],
      skipGlobal: true,
      env: { PATH: dir },
      home,
      spawn(_command, args) {
        calls.push(args);
        return args[1] === "install"
          ? { status, stdout: "Plugin is already installed." }
          : { status: 0 };
      },
    });
    assert.deepEqual(calls, [...argsOf(id, "install"), ...argsOf(id, "update")]);
    assert.equal(ran.exitCode, 0);
    assert.deepEqual(ran.result.hosts, [{ id, ok: true, note: "already installed, updated" }]);
  }
  assert.deepEqual(readInstalled(home), ["claude", "gemini"]);
});

test("a failed follow-up update fails install but preserves the host record", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude"]);
  const calls: string[][] = [];
  const ran = await runInstall({
    action: "install",
    only: ["claude"],
    skipGlobal: true,
    env: { PATH: dir },
    home,
    spawn(_command, args) {
      calls.push(args);
      if (args[1] === "install") return { status: 0, stdout: "Plugin is already installed." };
      if (args[2] === "update") return { status: 1, stderr: "marketplace update failed" };
      return { status: 0 };
    },
  });
  assert.deepEqual(calls, [...argsOf("claude", "install"), argsOf("claude", "update")[0]]);
  assert.equal(ran.exitCode, 1);
  assert.deepEqual(ran.result.hosts, [
    { id: "claude", ok: false, error: "marketplace update failed" },
  ]);
  assert.equal(ran.result.note, undefined);
  assert.deepEqual(readInstalled(home), ["claude"]);
});

test("Codex refreshes after a silent install and Antigravity does not repeat install", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["codex", "agy"]);
  const calls: string[][] = [];
  const ran = await runInstall({
    action: "install",
    only: ["codex", "agy"],
    skipGlobal: true,
    env: { PATH: dir },
    home,
    spawn(command, args) {
      calls.push(args);
      return path.basename(command) === exe("agy")
        ? { status: 1, stderr: "already installed" }
        : { status: 0 };
    },
  });
  const expected = [
    ...argsOf("codex", "install"),
    ...argsOf("codex", "update"),
    ...argsOf("agy", "install"),
  ];
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, expected);
  assert.deepEqual(
    planInstall({ action: "install", only: ["codex", "agy"], env: { PATH: dir } }).hosts.flatMap(
      (host) => host.commands,
    ),
    expected,
  );
});

test("cancelling host selection does not run the install", async (t) => {
  const { dir } = bins(t, ["claude"]);
  const ran = await runInstall({
    action: "install",
    selectHosts: async () => null,
    env: { PATH: dir },
    spawn() {
      throw new Error("should not run");
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(ran.result.hosts, []);
});

test("update with no recorded hosts warns and still runs global npm", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude"]);
  const calls: string[][] = [];
  const input = {
    action: "update" as const,
    env: { PATH: dir },
    home,
    spawn(command: string, args: string[]) {
      calls.push([command, ...args]);
      return { status: 0 };
    },
  };
  const dry = await runInstall({ ...input, dryRun: true });
  assert.deepEqual(calls, []);
  assert.equal(dry.result.note, undefined);
  const ran = await runInstall(input);
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, [["npm", "install", "-g", "@speculoai/baton@latest"]]);
  assert.deepEqual(ran.result.hosts, []);
  assert.equal(ran.result.note, undefined);
  const warning = ["no recorded hosts; run `baton install` to install the plugin into agent CLIs"];
  assert.deepEqual(ran.result.warnings, warning);
  assert.deepEqual(dry.result.warnings, warning);
});

test("update of selected or recorded hosts includes a restart note without warnings", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude"]);
  for (const only of [["claude"], undefined]) {
    if (!only) writeInstalled(["claude"], home);
    const ran = await runInstall({
      action: "update",
      only,
      skipGlobal: true,
      env: { PATH: dir },
      home,
      spawn: () => ({ status: 0 }),
    });
    assert.deepEqual(ran.result.hosts, [{ id: "claude", ok: true }]);
    assert.equal(ran.result.warnings, undefined);
    assert.equal(
      ran.result.note,
      "Restart open agent sessions to load the updated skills and MCP.",
    );
  }
});

test("soft migrate failures stay quiet on stderr when the host still succeeds", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-bins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fakeBin(
    dir,
    "claude",
    `if (process.argv.slice(2).join(" ").includes("agent-plugin-agent")) {
  process.stderr.write("Failed to uninstall old plugin\\n");
  process.exit(1);
}
`,
  );
  let leaked = "";
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as NodeJS.WriteStream).write = ((
    chunk: string | Uint8Array,
    ...rest: unknown[]
  ) => {
    leaked += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return (original as (chunk: string | Uint8Array, ...args: unknown[]) => boolean)(
      chunk,
      ...rest,
    );
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = original as typeof process.stderr.write;
  });
  const ran = await runInstall({
    action: "install",
    only: ["claude"],
    skipGlobal: true,
    home,
    env: { PATH: dir },
  });
  assert.equal(ran.exitCode, 0);
  assert.equal(ran.result.hosts[0]?.ok, true);
  assert.equal(leaked.includes("Failed to uninstall"), false);
});

test("selectHosts picks a subset; onProgress reports global and host phases", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude", "gemini"]);
  const events: string[] = [];
  const ran = await runInstall({
    action: "install",
    skipGlobal: true,
    home,
    env: { PATH: dir },
    selectHosts: async (detected) => {
      assert.deepEqual(detected.map((host) => host.id).sort(), ["claude", "gemini"]);
      return ["gemini"];
    },
    onProgress: (event) => {
      events.push(
        `${event.type}:${event.phase}:${"id" in event ? event.id : ""}${event.phase === "done" ? `:${event.ok}` : ""}`,
      );
    },
    spawn: () => ({ status: 0 }),
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(
    ran.result.hosts.map((host) => host.id),
    ["gemini"],
  );
  assert.deepEqual(events, ["host:start:gemini", "host:done:gemini:true"]);
});

test("a hung host step times out and its process tree is killed", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-install-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-bins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "grandchild.pid");
  // Like Gemini: a re-exec'd child waits on a prompt forever.
  fakeBin(
    dir,
    "gemini",
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(kid.pid));
setInterval(() => {}, 1000);
`,
  );
  const started = Date.now();
  const ran = await runInstall({
    action: "install",
    only: ["gemini"],
    skipGlobal: true,
    env: { PATH: dir },
    home,
    quiet: true,
    stepTimeoutMs: 4000,
  });
  assert.ok(Date.now() - started < 15_000);
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result.hosts[0].ok, false);
  assert.match(ran.result.hosts[0].error ?? "", /timed out after 4s: .*extensions install/);
  assert.ok(fs.existsSync(pidFile), JSON.stringify(ran.result.hosts));
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  const deadline = Date.now() + 3000;
  while (isAlive(grandchild) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isAlive(grandchild), false);
});

const packageVersion = JSON.parse(
  fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version as string;
const DEFAULT_SYNC = "rulesync install && rulesync generate";

function rulesyncDirs(t: test.TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-rulesync-"));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    home,
    dir,
    file: path.join(dir, "rulesync.jsonc"),
    installed: path.join(home, "installed.json"),
  };
}

const globalConfig = `{
  // SpeculoAI/baton in a comment
  "global": true,
  "targets": ["cursor",],
  "sources": [
    { "source": "https://example.com/other", "ref": "main", },
    {
      "source": "https://github.com/SpeculoAI/baton.git",
      "ref": "old",
      "skills": ["*"],
    },
  ],
}
`;

test("rulesync install runs global npm, then the sync shell in dir, and only changes the baton ref", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const calls: { command: string; args: string[]; opts?: { cwd?: string; shell?: boolean } }[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    home,
    spawn(command, args, opts) {
      calls.push(opts ? { command, args, opts } : { command, args });
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, [
    { command: "npm", args: ["install", "-g", `@speculoai/baton@${packageVersion}`] },
    { command: DEFAULT_SYNC, args: [], opts: { cwd: dir, shell: true } },
  ]);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    globalConfig.replace('"ref": "old"', `"ref": "v${packageVersion}"`),
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: [],
    rulesync_source: { dir, sync_command: DEFAULT_SYNC },
  });
  assert.equal(ran.result.channel, "rulesync");
  assert.equal(ran.result.rulesync_source?.ok, true);
  assert.equal(ran.result.rulesync_source?.ref_from, "old");
  assert.equal(ran.result.rulesync_source?.ref_to, `v${packageVersion}`);
  assert.equal(ran.result.note, "Restart open agent sessions to load the updated skills and MCP.");
});

test("rulesync install keeps recorded hosts and honors --sync-command and --skip-global", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  writeInstalled(["codex"], home);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    syncCommand: "rulesync install && rulesync generate --target claude",
    skipGlobal: true,
    home,
    env: { PATH: home },
    spawn(command, args) {
      calls.push(`${command} ${args.join(" ")}`.trim());
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, ["rulesync install && rulesync generate --target claude"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: ["codex"],
    rulesync_source: { dir, sync_command: "rulesync install && rulesync generate --target claude" },
  });
});

test("rulesync sync failure exits 1, reports the error, and does not record rulesync_source", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    home,
    spawn(command) {
      return command === "npm" ? { status: 0 } : { status: 1, stderr: "generate failed" };
    },
  });
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result.rulesync_source?.ok, false);
  assert.match(ran.result.rulesync_source?.error ?? "", /generate failed/);
  assert.equal(fs.existsSync(installed), false);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    globalConfig.replace('"ref": "old"', `"ref": "v${packageVersion}"`),
  );
});

test("rulesync global npm failure does not edit the file or run sync", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    home,
    spawn(command) {
      calls.push(command);
      return { status: 1, stderr: "EACCES" };
    },
  });
  assert.equal(ran.exitCode, 1);
  assert.deepEqual(calls, ["npm"]);
  assert.equal(ran.result.global?.ok, false);
  assert.equal(ran.result.rulesync_source, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  assert.equal(fs.existsSync(installed), false);
});

test("rulesync install errors before any command when dir, file, or global is wrong", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  const calls: string[] = [];
  const spawn = () => {
    calls.push("ran");
    return { status: 0 };
  };
  await assert.rejects(
    () => runInstall({ action: "install", channel: "rulesync", home, spawn }),
    /--rulesync-dir/,
  );
  await assert.rejects(
    () => runInstall({ action: "install", channel: "rulesync", rulesyncDir: dir, home, spawn }),
    /No rulesync.jsonc/,
  );
  fs.writeFileSync(file, `{ "global": false, "sources": [] }\n`);
  await assert.rejects(
    () => runInstall({ action: "install", channel: "rulesync", rulesyncDir: dir, home, spawn }),
    /"global": true/,
  );
  assert.deepEqual(calls, []);
});

test("rulesync dry-run lists the ref change and sync command without writing or spawning", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    syncCommand: "echo sync",
    dryRun: true,
    home,
    spawn() {
      calls.push("ran");
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.equal(ran.result.dry_run, true);
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  assert.equal(fs.existsSync(installed), false);
  assert.equal(ran.result.rulesync_source?.ref_from, "old");
  assert.equal(ran.result.rulesync_source?.ref_to, `v${packageVersion}`);
  assert.equal(ran.result.rulesync_source?.sync_command, "echo sync");
  assert.deepEqual(ran.result.global?.command, [
    "npm",
    "install",
    "-g",
    `@speculoai/baton@${packageVersion}`,
  ]);
});

test("writeInstalled keeps an existing rulesync_source", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const record = { dir: "/rules", sync_command: DEFAULT_SYNC };
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "installed.json"),
    `${JSON.stringify({ hosts: ["codex"], rulesync_source: record })}\n`,
  );
  writeInstalled(["claude"], home);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "installed.json"), "utf8")), {
    hosts: ["claude"],
    rulesync_source: record,
  });
});

test("hasInstallRecord is true for plugin hosts or a rulesync source", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "installed.json");
  assert.equal(hasInstallRecord(home), false);
  const rows: { name: string; body: unknown; want: boolean }[] = [
    { name: "empty hosts", body: { hosts: [] }, want: false },
    { name: "已有插件宿主记录", body: { hosts: ["claude"] }, want: true },
    {
      name: "rulesync_source",
      body: { hosts: [], rulesync_source: { dir: "/r", sync_command: "s" } },
      want: true,
    },
  ];
  for (const row of rows) {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(row.body)}\n`);
    assert.equal(hasInstallRecord(home), row.want, row.name);
  }
});

test("rulesync install records a relative --rulesync-dir as an absolute path", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  // Windows CI keeps the checkout and the temp dir on different drives, where path.relative returns an absolute path.
  const prevCwd = process.cwd();
  process.chdir(path.dirname(dir));
  t.after(() => process.chdir(prevCwd));
  const rel = path.basename(dir);
  assert.equal(path.isAbsolute(rel), false);
  const abs = path.resolve(rel);
  const dry = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: rel,
    dryRun: true,
    home,
    spawn() {
      throw new Error("should not run");
    },
  });
  assert.equal(dry.result.rulesync_source?.dir, abs);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  const calls: { command: string; cwd?: string }[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: rel,
    skipGlobal: true,
    home,
    env: { PATH: home },
    spawn(command, _args, opts) {
      calls.push({ command, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.equal(ran.result.rulesync_source?.dir, abs);
  assert.equal(calls.find((call) => call.command === DEFAULT_SYNC)?.cwd, abs);
  assert.equal(JSON.parse(fs.readFileSync(installed, "utf8")).rulesync_source.dir, abs);
});

test("CLI rulesync dry-run prints the ref plan and rejects a missing directory", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const env = { ...process.env, BATON_HOME: home };
  const out = JSON.parse(
    (
      await exec(
        process.execPath,
        [
          cli,
          "install",
          "--via",
          "rulesync",
          "--rulesync-dir",
          dir,
          "--sync-command",
          "echo sync",
          "--dry-run",
        ],
        { env, timeout: 8000 },
      )
    ).stdout,
  );
  assert.equal(out.channel, "rulesync");
  assert.equal(out.dry_run, true);
  assert.equal(out.rulesync_source.ref_from, "old");
  assert.equal(out.rulesync_source.ref_to, `v${packageVersion}`);
  assert.equal(out.rulesync_source.sync_command, "echo sync");
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  await assert.rejects(
    exec(process.execPath, [cli, "install", "--via", "rulesync"], { env, timeout: 8000 }),
    (error: { stdout: string }) => /--rulesync-dir/.test(JSON.parse(error.stdout).summary),
  );
});

test("summarizeResult reports rulesync sync and counts ref plus sync in a dry run", () => {
  const hosts = [{ id: "claude", ok: true }];
  assert.equal(
    summarizeResult({
      action: "install",
      hosts,
      global: { ok: true },
      rulesync_source: { ref_to: "v0.8.3", ok: true },
    }),
    "install complete · 1 ok · global ok · ref v0.8.3 synced",
  );
  assert.equal(
    summarizeResult({
      action: "install",
      hosts,
      global: { ok: true },
      rulesync_source: { ref_to: "v0.8.3", ok: false },
    }),
    "install complete · 1 ok · global ok · rulesync sync failed",
  );
  assert.equal(
    summarizeResult({
      action: "install",
      dry_run: true,
      hosts,
      global: { command: ["npm", "install", "-g", "x"] },
      rulesync_source: { ref_to: "v0.8.3" },
    }),
    "Dry run: 4 step(s) planned.",
  );
  assert.equal(
    summarizeResult({ action: "install", dry_run: true, hosts: [], global: { command: ["npm"] } }),
    "Dry run: 1 step(s) planned.",
  );
});

function recordSource(home: string, dir: string, hosts: string[] = [], sync = DEFAULT_SYNC) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, "installed.json"),
    `${JSON.stringify({ hosts, rulesync_source: { dir, sync_command: sync } })}\n`,
  );
}

function assertCleanup(warnings: string[] | undefined, dir: string) {
  const text = (warnings ?? []).join("\n");
  assert.ok(text.includes(`${dir}/rulesync.jsonc`), text);
  assert.match(text, /SpeculoAI\/baton/);
  assert.match(text, /baton-rescue/);
  assert.match(text, /baton-orchestrate/);
  assert.match(text, /setup/);
  assert.match(text, /"delete": false/);
}

test("rulesync install uninstalls recorded plugins and reports hosts that have no binary", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  writeInstalled(["claude", "codex"], home);
  const { dir: binDir } = bins(t, ["claude"]);
  const calls: { command: string; args: string[] }[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env: { PATH: binDir },
    spawn(command, args) {
      calls.push({ command, args });
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(
    calls.map((call) => call.command),
    [DEFAULT_SYNC, path.join(binDir, exe("claude"))],
  );
  assert.deepEqual(calls[1]?.args, commandsFor("claude", "uninstall")[0]?.args);
  assert.deepEqual(ran.result.hosts, [{ id: "claude", ok: true }]);
  assert.deepEqual(ran.result.missing, ["codex"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: ["codex"],
    rulesync_source: { dir, sync_command: DEFAULT_SYNC },
  });
});

test("rulesync sync failure does not uninstall recorded plugins", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  writeInstalled(["claude"], home);
  const { dir: binDir } = bins(t, ["claude"]);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env: { PATH: binDir },
    spawn(command) {
      calls.push(command);
      return { status: 1, stderr: "generate failed" };
    },
  });
  assert.equal(ran.exitCode, 1);
  assert.deepEqual(calls, [DEFAULT_SYNC]);
  assert.equal(ran.result.rulesync_source?.ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), { hosts: ["claude"] });
});

test("a failed plugin uninstall still records rulesync_source and keeps that host", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  writeInstalled(["claude"], home);
  const { dir: binDir } = bins(t, ["claude"]);
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env: { PATH: binDir },
    spawn(command) {
      return command === DEFAULT_SYNC ? { status: 0 } : { status: 1, stderr: "uninstall failed" };
    },
  });
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result.rulesync_source?.ok, true);
  assert.equal(ran.result.hosts[0]?.ok, false);
  assert.match(ran.result.hosts[0]?.error ?? "", /uninstall failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: ["claude"],
    rulesync_source: { dir, sync_command: DEFAULT_SYNC },
  });
});

test("rulesync install warns when a detected host is outside targets", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  const withTargets = (targets: string) =>
    globalConfig.replace('"targets": ["cursor",],', `"targets": ${targets},`);
  fs.writeFileSync(file, withTargets('["cursor"]'));
  writeInstalled(["agy"], home);
  const { dir: binDir } = bins(t, ["claude", "gemini"]);
  const env = { PATH: binDir };
  const ran = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env,
    spawn: () => ({ status: 0 }),
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(ran.result.missing, ["agy"]);
  const warnings = ran.result.warnings ?? [];
  assert.ok(warnings.some((line) => line.includes("claude") && line.includes("claudecode")));
  assert.ok(
    warnings.some((line) => line.includes("gemini") && line.includes("no rulesync target")),
  );
  fs.writeFileSync(file, withTargets('"*"'));
  const star = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env,
    spawn: () => ({ status: 0 }),
  });
  assert.equal(
    (star.result.warnings ?? []).some((line) => line.includes("claude")),
    false,
  );
  assert.ok((star.result.warnings ?? []).some((line) => line.includes("gemini")));
  fs.writeFileSync(file, withTargets('{ "claudecode": ["*"] }'));
  const keyed = await runInstall({
    action: "install",
    channel: "rulesync",
    rulesyncDir: dir,
    skipGlobal: true,
    home,
    env,
    spawn: () => ({ status: 0 }),
  });
  assert.equal(
    (keyed.result.warnings ?? []).some((line) => line.includes("claude")),
    false,
  );
  assert.ok((keyed.result.warnings ?? []).some((line) => line.includes("gemini")));
});

test("rulesync update installs latest, reads baton version, then syncs that ref", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir, ["codex"]);
  const calls: { command: string; args: string[]; opts?: { cwd?: string; shell?: boolean } }[] = [];
  const ran = await runInstall({
    action: "update",
    home,
    env: { PATH: home },
    spawn(command, args, opts) {
      calls.push(opts ? { command, args, opts } : { command, args });
      return command === "baton" ? { status: 0, stdout: '{"version":"9.9.9"}\n' } : { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, [
    { command: "npm", args: ["install", "-g", "@speculoai/baton@latest"] },
    { command: "baton", args: ["version"] },
    { command: DEFAULT_SYNC, args: [], opts: { cwd: dir, shell: true } },
  ]);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    globalConfig.replace('"ref": "old"', '"ref": "v9.9.9"'),
  );
  assert.equal(ran.result.rulesync_source?.ok, true);
  assert.equal(ran.result.rulesync_source?.ref_to, "v9.9.9");
  assert.equal(ran.result.note, "Restart open agent sessions to load the updated skills and MCP.");
  assert.deepEqual(ran.result.hosts, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: ["codex"],
    rulesync_source: { dir, sync_command: DEFAULT_SYNC },
  });
});

test("rulesync update stops before writing when npm or baton version fails", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir);
  const npmCalls: string[] = [];
  const npm = await runInstall({
    action: "update",
    home,
    spawn(command) {
      npmCalls.push(command);
      return { status: 1, stderr: "EACCES" };
    },
  });
  assert.equal(npm.exitCode, 1);
  assert.deepEqual(npmCalls, ["npm"]);
  assert.equal(npm.result.rulesync_source, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  for (const stdout of ["", "not-json", '{"version":"9.9"}']) {
    fs.writeFileSync(file, globalConfig);
    const calls: string[] = [];
    await assert.rejects(
      () =>
        runInstall({
          action: "update",
          home,
          spawn(command) {
            calls.push(command);
            return command === "npm"
              ? { status: 0 }
              : { status: stdout ? 0 : 1, stdout, stderr: "version failed" };
          },
        }),
      /baton version/,
    );
    assert.deepEqual(calls, ["npm", "baton"]);
    assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  }
});

test("rulesync update --skip-global uses the current package version", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir);
  const calls: string[] = [];
  const ran = await runInstall({
    action: "update",
    skipGlobal: true,
    home,
    spawn(command) {
      calls.push(command);
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, [DEFAULT_SYNC]);
  assert.equal(ran.result.rulesync_source?.ref_to, `v${packageVersion}`);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    globalConfig.replace('"ref": "old"', `"ref": "v${packageVersion}"`),
  );
});

test("rulesync channel rejects --only", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir);
  const spawn = () => {
    throw new Error("should not run");
  };
  const message =
    /--only is not available on the rulesync channel; it syncs every target at once\./;
  await assert.rejects(
    () => runInstall({ action: "install", only: ["claude"], home, spawn }),
    message,
  );
  await assert.rejects(
    () =>
      runInstall({
        action: "update",
        only: ["claude"],
        channel: "rulesync",
        rulesyncDir: dir,
        home,
        spawn,
      }),
    message,
  );
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
});

test("rulesync update dry-run leaves ref_to null until npm install", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir, ["codex"]);
  const before = fs.readFileSync(installed, "utf8");
  const ran = await runInstall({
    action: "update",
    dryRun: true,
    home,
    spawn() {
      throw new Error("should not run");
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.equal(ran.result.rulesync_source?.ref_from, "old");
  assert.equal(ran.result.rulesync_source?.ref_to, null);
  assert.deepEqual(ran.result.global?.command, ["npm", "install", "-g", "@speculoai/baton@latest"]);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
  assert.equal(fs.readFileSync(installed, "utf8"), before);
  assert.equal(
    rulesyncRefChange({ ref_from: "old", ref_to: null }),
    "ref: old -> (after npm install)",
  );
  assert.equal(
    summarizeResult({
      action: "update",
      dry_run: true,
      hosts: [],
      global: { command: ["npm", "install", "-g", "@speculoai/baton@latest"] },
      rulesync_source: { ref_to: null },
    }),
    "Dry run: 3 step(s) planned.",
  );
  const skipped = await runInstall({
    action: "update",
    dryRun: true,
    skipGlobal: true,
    home,
    spawn() {
      throw new Error("should not run");
    },
  });
  assert.equal(skipped.result.rulesync_source?.ref_to, `v${packageVersion}`);
  assert.equal(skipped.result.global, undefined);
});

test("install without --via follows a recorded rulesync source", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const custom = "echo sync-recorded";
  recordSource(home, dir, [], custom);
  let asked = false;
  const calls: string[] = [];
  const ran = await runInstall({
    action: "install",
    skipGlobal: true,
    home,
    env: { PATH: home },
    selectHosts: async () => {
      asked = true;
      return ["claude"];
    },
    spawn(command) {
      calls.push(command);
      return { status: 0 };
    },
  });
  assert.equal(asked, false);
  assert.equal(ran.result.channel, "rulesync");
  assert.deepEqual(calls, [custom]);
  const other = rulesyncDirs(t);
  fs.writeFileSync(other.file, globalConfig);
  const override = "echo sync-flag";
  const again = await runInstall({
    action: "install",
    skipGlobal: true,
    home,
    rulesyncDir: other.dir,
    syncCommand: override,
    spawn(command) {
      calls.push(command);
      return { status: 0 };
    },
  });
  assert.equal(again.result.rulesync_source?.dir, other.dir);
  assert.equal(again.result.rulesync_source?.sync_command, override);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(home, "installed.json"), "utf8")).rulesync_source,
    {
      dir: other.dir,
      sync_command: override,
    },
  );
  assert.equal(fs.readFileSync(file, "utf8").includes('"ref": "old"'), false);
});

test("install without a record stays on the plugin channel", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir } = bins(t, ["claude"]);
  const calls: string[][] = [];
  const ran = await runInstall({
    action: "install",
    only: ["claude"],
    skipGlobal: true,
    home,
    env: { PATH: dir },
    spawn(_command, args) {
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(ran.result.channel, "plugin");
  assert.deepEqual(calls, argsOf("claude", "install"));
});

test("CLI install without --via follows a recorded rulesync source", async (t) => {
  const { home, dir, file } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir, [], "echo sync");
  const env = { ...process.env, BATON_HOME: home };
  const out = JSON.parse(
    (
      await exec(process.execPath, [cli, "install", "--dry-run", "--skip-global"], {
        env,
        timeout: 8000,
      })
    ).stdout,
  );
  assert.equal(out.channel, "rulesync");
  assert.equal(out.rulesync_source.dir, dir);
  assert.equal(out.rulesync_source.sync_command, "echo sync");
  assert.equal(out.rulesync_source.ref_to, `v${packageVersion}`);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
});

test("install --via plugin drops rulesync_source after every host succeeds", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const before = fs.readFileSync(file, "utf8");
  recordSource(home, dir);
  const { dir: binDir } = bins(t, ["claude"]);
  const ran = await runInstall({
    action: "install",
    channel: "plugin",
    only: ["claude"],
    skipGlobal: true,
    home,
    env: { PATH: binDir },
    spawn: () => ({ status: 0 }),
  });
  assert.equal(ran.exitCode, 0);
  assertCleanup(ran.result.warnings, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), { hosts: ["claude"] });
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("install --via plugin keeps rulesync_source when no host is available", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  recordSource(home, dir, ["codex"]);
  const before = fs.readFileSync(installed, "utf8");
  const ran = await runInstall({
    action: "install",
    channel: "plugin",
    skipGlobal: true,
    home,
    env: { PATH: home },
    spawn() {
      throw new Error("should not run");
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(ran.result.hosts, []);
  assert.equal(ran.result.warnings, undefined);
  assert.equal(fs.readFileSync(installed, "utf8"), before);
  assert.equal(fs.readFileSync(file, "utf8"), globalConfig);
});

test("install --via plugin keeps rulesync_source when a host fails", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const before = fs.readFileSync(file, "utf8");
  recordSource(home, dir, ["codex"]);
  const { dir: binDir } = bins(t, ["claude"]);
  const ran = await runInstall({
    action: "install",
    channel: "plugin",
    only: ["claude"],
    skipGlobal: true,
    home,
    env: { PATH: binDir },
    spawn: () => ({ status: 1, stderr: "install failed" }),
  });
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.result.warnings, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), {
    hosts: ["codex"],
    rulesync_source: { dir, sync_command: DEFAULT_SYNC },
  });
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("uninstall drops rulesync_source without editing rulesync.jsonc", async (t) => {
  const { home, dir, file, installed } = rulesyncDirs(t);
  fs.writeFileSync(file, globalConfig);
  const before = fs.readFileSync(file, "utf8");
  recordSource(home, dir, ["claude"]);
  const { dir: binDir } = bins(t, ["claude"]);
  const calls: string[][] = [];
  const ran = await runInstall({
    action: "uninstall",
    home,
    env: { PATH: binDir },
    spawn(_command, args) {
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(ran.exitCode, 0);
  assert.deepEqual(calls, argsOf("claude", "uninstall"));
  assertCleanup(ran.result.warnings, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")), { hosts: [] });
  assert.equal(fs.readFileSync(file, "utf8"), before);
  recordSource(home, dir);
  const dry = await runInstall({
    action: "uninstall",
    dryRun: true,
    home,
    spawn() {
      throw new Error("should not run");
    },
  });
  assertCleanup(dry.result.warnings, dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(installed, "utf8")).rulesync_source.dir, dir);
});
