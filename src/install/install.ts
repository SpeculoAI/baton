import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import spawn from "cross-spawn";

import { which } from "#src/adapters/common";
import { getAdapter } from "#src/adapters/index";
import { batonHome } from "#src/core/store";
import type { RulesyncConfig } from "#src/rules/rules";
import { readGlobalConfig, resolveRulesyncDir, setBatonRef } from "#src/rules/rulesync-channel";
import { killGroup } from "#src/shared/process";
import { packageVersion } from "#src/shared/version";

export const REPO = "https://github.com/SpeculoAI/baton";
const PLUGIN_ID = "baton@speculoai";
const OLD_ID = "baton@agent-plugin-agent";
const OLD_MARKET = "agent-plugin-agent";
const OLD_REPO = "https://github.com/wei292224644/agent-plugin-agent";

export type Action = "install" | "update" | "uninstall";
export type Step = { args: string[]; soft?: boolean };

type Host = {
  id: string;
  label: string;
  bins: string[];
  note?: string;
  refreshOnInstall?: boolean;
  install: Step[];
  update: Step[];
  uninstall: Step[];
  migrate?: Step[];
};

const HOSTS: Host[] = [
  {
    id: "claude",
    label: "Claude Code",
    bins: ["claude"],
    migrate: [
      { args: ["plugin", "uninstall", OLD_ID], soft: true },
      { args: ["plugin", "marketplace", "remove", OLD_MARKET], soft: true },
    ],
    install: [
      { args: ["plugin", "marketplace", "add", REPO], soft: true },
      { args: ["plugin", "install", PLUGIN_ID] },
    ],
    update: [
      { args: ["plugin", "marketplace", "update", "speculoai"] },
      { args: ["plugin", "update", PLUGIN_ID] },
    ],
    uninstall: [{ args: ["plugin", "uninstall", PLUGIN_ID] }],
  },
  {
    id: "codex",
    label: "Codex CLI",
    bins: ["codex"],
    refreshOnInstall: true,
    migrate: [
      { args: ["plugin", "remove", OLD_ID], soft: true },
      { args: ["plugin", "marketplace", "remove", OLD_MARKET], soft: true },
    ],
    install: [
      { args: ["plugin", "marketplace", "add", REPO], soft: true },
      { args: ["plugin", "add", PLUGIN_ID] },
    ],
    update: [
      { args: ["plugin", "marketplace", "upgrade", "speculoai"] },
      { args: ["plugin", "add", PLUGIN_ID] },
    ],
    uninstall: [{ args: ["plugin", "remove", PLUGIN_ID] }],
  },
  {
    id: "cursor",
    label: "Cursor Agent CLI",
    bins: ["agent", "cursor-agent"],
    note: "Run /add-plugin baton in a Cursor chat",
    migrate: [{ args: ["plugin", "marketplace", "remove", OLD_REPO], soft: true }],
    install: [{ args: ["plugin", "marketplace", "add", REPO] }],
    update: [{ args: ["plugin", "marketplace", "update", "speculoai"] }],
    uninstall: [{ args: ["plugin", "marketplace", "remove", "speculoai"] }],
  },
  {
    id: "agy",
    label: "Antigravity",
    bins: ["agy"],
    install: [{ args: ["plugin", "install", REPO] }],
    update: [{ args: ["plugin", "install", REPO] }],
    uninstall: [{ args: ["plugin", "uninstall", "baton"] }],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    bins: ["gemini"],
    install: [{ args: ["extensions", "install", REPO, "--consent"] }],
    update: [{ args: ["extensions", "update", "baton"] }],
    uninstall: [{ args: ["extensions", "uninstall", "baton"] }],
  },
];

export type DetectedHost = { id: string; label: string };
export type ProgressEvent =
  | { type: "global"; phase: "start" | "done"; ok?: boolean; error?: string }
  | {
      type: "host";
      phase: "start" | "done";
      id: string;
      ok?: boolean;
      note?: string;
      error?: string;
    };

export function detectedHosts(env: NodeJS.ProcessEnv = process.env): DetectedHost[] {
  return HOSTS.filter((host) => which(host.bins, env)).map((host) => ({
    id: host.id,
    label: host.label,
  }));
}

function hostFor(id: string): Host {
  const host = HOSTS.find((item) => item.id === id);
  if (!host) throw new Error(`Unknown agent: ${id}`);
  return host;
}

export function commandsFor(id: string, action: Action, opts: { force?: boolean } = {}): Step[] {
  const host = hostFor(id);
  if (action !== "install") return host[action];
  const forced = opts.force ? host.uninstall.map((step) => ({ ...step, soft: true })) : [];
  return [...(host.migrate ?? []), ...forced, ...host.install];
}

function installUpdateSteps(host: Host): Step[] {
  return isDeepStrictEqual(host.install, host.update) ? [] : host.update;
}

export type PlannedHost = { id: string; bin: string; commands: string[][]; note?: string };

export function planInstall(input: {
  action: Action;
  only?: string[];
  force?: boolean;
  skipGlobal?: boolean;
  env?: NodeJS.ProcessEnv;
  recorded?: string[];
}): { hosts: PlannedHost[]; missing: string[]; global?: { command: string[] } } {
  const env = input.env ?? process.env;
  const known = new Set(HOSTS.map((host) => host.id));
  for (const id of input.only ?? []) if (!known.has(id)) throw new Error(`Unknown agent: ${id}`);
  const ids = input.only?.length
    ? input.only
    : input.action === "install"
      ? HOSTS.filter((host) => which(host.bins, env)).map((host) => host.id)
      : (input.recorded ?? readInstalled());
  const hosts: PlannedHost[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const host = hostFor(id);
    const bin = which(host.bins, env);
    if (!bin) {
      if (input.only?.length) throw new Error(`${id} not detected.`);
      missing.push(id);
      continue;
    }
    const steps = commandsFor(id, input.action, { force: input.force });
    if (input.action === "install") steps.push(...installUpdateSteps(host));
    hosts.push({
      id,
      bin,
      commands: steps.map((step) => step.args),
      ...(host.note && input.action === "install" ? { note: host.note } : {}),
    });
  }
  if (input.action === "uninstall" || input.skipGlobal) return { hosts, missing };
  const spec =
    input.action === "update" ? "@speculoai/baton@latest" : `@speculoai/baton@${packageVersion()}`;
  return { hosts, missing, global: { command: ["npm", "install", "-g", spec] } };
}

type RulesyncSourceRecord = { dir: string; sync_command: string };

function rulesyncSourceRecord(value: unknown): RulesyncSourceRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rec = value as { dir?: unknown; sync_command?: unknown };
  if (typeof rec.dir !== "string" || typeof rec.sync_command !== "string") return undefined;
  return { dir: rec.dir, sync_command: rec.sync_command };
}

function readInstalledFile(home: string): {
  hosts: string[];
  rulesync_source?: RulesyncSourceRecord;
} {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "installed.json"), "utf8")) as {
      hosts?: unknown;
      rulesync_source?: unknown;
    };
    const hosts = Array.isArray(data.hosts)
      ? data.hosts.filter((id): id is string => typeof id === "string")
      : [];
    const rulesync_source = rulesyncSourceRecord(data.rulesync_source);
    return rulesync_source ? { hosts, rulesync_source } : { hosts };
  } catch {
    return { hosts: [] };
  }
}

export function readInstalled(home = batonHome()): string[] {
  return readInstalledFile(home).hosts;
}

/** True when installed.json already has plugin hosts or a rulesync channel. The CLI uses this only to skip the first-install prompt. */
export function hasInstallRecord(home = batonHome()): boolean {
  const recorded = readInstalledFile(home);
  return recorded.hosts.length > 0 || recorded.rulesync_source !== undefined;
}

function writeInstalledFile(
  home: string,
  hosts: string[],
  rulesync_source?: RulesyncSourceRecord,
): void {
  fs.mkdirSync(home, { recursive: true });
  const body: { hosts: string[]; rulesync_source?: RulesyncSourceRecord } = {
    hosts: [...new Set(hosts)],
  };
  if (rulesync_source) body.rulesync_source = rulesync_source;
  fs.writeFileSync(path.join(home, "installed.json"), `${JSON.stringify(body)}\n`);
}

/** Replace recorded hosts. Keeps an existing rulesync_source record. */
export function writeInstalled(ids: string[], home = batonHome()): void {
  writeInstalledFile(home, ids, readInstalledFile(home).rulesync_source);
}

type SpawnResult = { status: number | null; stdout?: string; stderr?: string };
type SpawnOpts = { cwd?: string; shell?: boolean };
type SpawnFn = (
  command: string,
  args: string[],
  opts?: SpawnOpts,
) => SpawnResult | Promise<SpawnResult>;
type HostResult = { id: string; ok: boolean; note?: string; error?: string };
type RulesyncSourceResult = {
  dir: string;
  ref_from: string | null;
  ref_to: string | null;
  sync_command: string;
  ok?: boolean;
  error?: string;
};
type InstallResult = {
  action: Action;
  channel: "plugin" | "rulesync";
  dry_run?: boolean;
  global?: { ok?: boolean; command?: string[]; error?: string };
  hosts: Array<{
    id: string;
    ok?: boolean;
    bin?: string;
    commands?: string[][];
    note?: string;
    error?: string;
  }>;
  missing?: string[];
  note?: string;
  warnings?: string[];
  rulesync_source?: RulesyncSourceResult;
};

// A host command stuck on a prompt nobody can see (Gemini's "install via git clone instead? [Y/n]") must not hang install.
const HOST_STEP_TIMEOUT_MS = 120_000;
/** Shell sync after a rulesync-channel install. Long enough for `rulesync generate`. */
const RULESYNC_SYNC_TIMEOUT_MS = 600_000;
const DEFAULT_SYNC_COMMAND = "rulesync install && rulesync generate";
const RESTART_NOTE = "Restart open agent sessions to load the updated skills and MCP.";

function defaultSpawn(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  quiet = false,
  timeoutMs?: number,
  opts?: SpawnOpts,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    // Host steps run in their own process group (POSIX) so a timeout kills the whole tree; stdin is closed because
    // their output is hidden behind the spinner. shortcut: Ctrl+C on baton does not reach a detached host step.
    const placed = {
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.shell ? { shell: true } : {}),
    };
    const child = timeoutMs
      ? spawn(command, args, {
          env,
          ...placed,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(command, args, { env, ...placed, stdio: ["inherit", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          try {
            killGroup(child.pid ?? null);
          } catch {
            /* already gone */
          }
          finish({
            status: 1,
            stdout,
            stderr: `${stderr}\ntimed out after ${timeoutMs / 1000}s: ${command} ${args.join(" ")}`,
          });
        }, timeoutMs)
      : undefined;
    const finish = (result: SpawnResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    // Soft migrate steps and TTY spinners must not live-tee: expected "Failed to uninstall old id"
    // noise looks like a real install failure, and it desyncs clack cursor redraws.
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk;
      if (!quiet) process.stderr.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk;
      if (!quiet) process.stderr.write(chunk);
    });
    child.on("error", (error) => finish({ status: 1, stderr: error.message }));
    child.on("close", (status) => finish({ status, stdout, stderr }));
  });
}

function failText(ran: SpawnResult): string {
  return `${ran.stderr || ran.stdout || ""}`.trim().slice(-500) || `exit code ${ran.status}`;
}

const RULESYNC_ONLY =
  "--only is not available on the rulesync channel; it syncs every target at once.";

function rulesyncCleanupWarning(dir: string): string {
  return `Remove the SpeculoAI/baton source from ${dir}/rulesync.jsonc, then delete rulesync-generated baton-rescue, baton-orchestrate, and setup skills from each tool's skills directory ("delete": false means rulesync will not delete them).`;
}

function rulesyncCovers(targets: RulesyncConfig["targets"], target: string): boolean {
  if (targets === "*") return true;
  if (Array.isArray(targets)) return targets.includes(target);
  return Object.hasOwn(targets, target);
}

function coverageWarnings(targets: RulesyncConfig["targets"], env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = [];
  for (const host of detectedHosts(env)) {
    const rules = getAdapter(host.id)?.capabilities.rules;
    const target = rules?.support === "supported" ? rules.rulesyncTarget : undefined;
    if (!target) {
      warnings.push(`${host.id} has no rulesync target, so it will not receive the baton skill.`);
      continue;
    }
    if (!rulesyncCovers(targets, target)) {
      warnings.push(
        `${host.id} (${target}) is not in rulesync targets, so it will not receive the baton skill.`,
      );
    }
  }
  return warnings;
}

type RunStep = (
  command: string,
  args: string[],
  quiet: boolean,
  timeoutMs?: number,
  opts?: SpawnOpts,
) => Promise<SpawnResult>;

function makeRun(spawnImpl: SpawnFn | undefined, env: NodeJS.ProcessEnv): RunStep {
  return (command, args, quiet, timeoutMs, opts) =>
    Promise.resolve(
      spawnImpl
        ? spawnImpl(command, args, opts)
        : defaultSpawn(command, args, env, quiet, timeoutMs, opts),
    );
}

function requireRulesyncDir(dir: string | undefined): {
  dir: string;
  targets: RulesyncConfig["targets"];
} {
  if (!dir) throw new Error("--via rulesync needs --rulesync-dir <dir>.");
  const resolved = resolveRulesyncDir(dir);
  const config = readGlobalConfig(resolved);
  if (config === "missing")
    throw new Error(
      `No rulesync.jsonc in ${resolved}. Pass the directory that contains a global rulesync.jsonc.`,
    );
  if (config === "not-global")
    throw new Error(`${resolved}/rulesync.jsonc must set "global": true.`);
  if (config === "error")
    throw new Error(`Could not read ${resolved}/rulesync.jsonc. Fix the JSONC, then retry.`);
  return { dir: resolved, targets: config.targets };
}

async function runNpm(
  run: RunStep,
  command: string[] | undefined,
  report: ((event: ProgressEvent) => void) | undefined,
  quiet: boolean,
): Promise<{ ok: boolean; error?: string } | undefined> {
  if (!command) return undefined;
  report?.({ type: "global", phase: "start" });
  const ran = await run(command[0]!, command.slice(1), quiet);
  const global =
    ran.status === 0 ? { ok: true as const } : { ok: false as const, error: failText(ran) };
  report?.({
    type: "global",
    phase: "done",
    ok: global.ok,
    ...(global.error ? { error: global.error } : {}),
  });
  return global;
}

async function writeRefAndSync(
  run: RunStep,
  file: string,
  text: string,
  dir: string,
  syncCommand: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  fs.writeFileSync(file, text);
  const synced = await run(syncCommand, [], false, RULESYNC_SYNC_TIMEOUT_MS, {
    cwd: dir,
    shell: true,
  });
  return synced.status === 0 ? { ok: true } : { ok: false, error: failText(synced) };
}

function versionFrom(stdout: string | undefined): string {
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(stdout ?? "") as { version?: unknown };
  } catch {
    throw new Error("Could not read a version from `baton version` output.");
  }
  if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version)) {
    throw new Error("Could not read a version from `baton version` output.");
  }
  return parsed.version;
}

async function uninstallRecorded(input: {
  ids: string[];
  env: NodeJS.ProcessEnv;
  run: RunStep;
  quiet?: boolean;
  stepTimeoutMs?: number;
  onProgress?: (event: ProgressEvent) => void;
}): Promise<{ hosts: HostResult[]; missing: string[]; kept: string[] }> {
  const hosts: HostResult[] = [];
  const missing: string[] = [];
  const kept: string[] = [];
  for (const id of input.ids) {
    const known = HOSTS.find((item) => item.id === id);
    const bin = known ? which(known.bins, input.env) : null;
    if (!known || !bin) {
      missing.push(id);
      kept.push(id);
      continue;
    }
    input.onProgress?.({ type: "host", phase: "start", id });
    let error: string | undefined;
    for (const step of commandsFor(id, "uninstall")) {
      const ran = await input.run(
        bin,
        step.args,
        Boolean(input.quiet || step.soft),
        input.stepTimeoutMs ?? HOST_STEP_TIMEOUT_MS,
      );
      if (step.soft || ran.status === 0) continue;
      error = failText(ran);
      break;
    }
    hosts.push({ id, ok: !error, ...(error ? { error } : {}) });
    if (error) kept.push(id);
    input.onProgress?.({
      type: "host",
      phase: "done",
      id,
      ok: !error,
      ...(error ? { error } : {}),
    });
  }
  return { hosts, missing, kept };
}

type RulesyncRunInput = {
  dryRun?: boolean;
  skipGlobal?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  rulesyncDir?: string;
  syncCommand?: string;
  onProgress?: (event: ProgressEvent) => void;
  spawn?: SpawnFn;
  quiet?: boolean;
  stepTimeoutMs?: number;
};

async function runRulesyncInstall(
  input: RulesyncRunInput,
): Promise<{ exitCode: number; result: InstallResult }> {
  const { dir, targets } = requireRulesyncDir(input.rulesyncDir);
  const syncCommand = input.syncCommand?.trim() || DEFAULT_SYNC_COMMAND;
  const env = input.env ?? process.env;
  const home = input.home ?? batonHome();
  const uncovered = coverageWarnings(targets, env);
  const version = packageVersion();
  const refTo = `v${version}`;
  const file = path.join(dir, "rulesync.jsonc");
  // Pure edit first, so a broken sources list fails before npm. The file is written only after npm succeeds.
  const edited = setBatonRef(fs.readFileSync(file, "utf8"), refTo);
  const source: RulesyncSourceResult = {
    dir,
    ref_from: edited.from,
    ref_to: refTo,
    sync_command: syncCommand,
  };
  const globalCommand = input.skipGlobal
    ? undefined
    : ["npm", "install", "-g", `@speculoai/baton@${version}`];
  if (input.dryRun) {
    return {
      exitCode: 0,
      result: {
        action: "install",
        channel: "rulesync",
        dry_run: true,
        hosts: [],
        ...(globalCommand ? { global: { command: globalCommand } } : {}),
        ...(uncovered.length ? { warnings: uncovered } : {}),
        rulesync_source: source,
      },
    };
  }
  const run = makeRun(input.spawn, env);
  const report = input.onProgress;
  const global = await runNpm(run, globalCommand, report, Boolean(input.quiet));
  if (global && !global.ok) {
    return {
      exitCode: 1,
      result: {
        action: "install",
        channel: "rulesync",
        global,
        hosts: [],
        ...(uncovered.length ? { warnings: uncovered } : {}),
      },
    };
  }
  const synced = await writeRefAndSync(run, file, edited.text, dir, syncCommand);
  if (!synced.ok) {
    return {
      exitCode: 1,
      result: {
        action: "install",
        channel: "rulesync",
        ...(global ? { global } : {}),
        hosts: [],
        rulesync_source: { ...source, ok: false, error: synced.error },
        warnings: [...uncovered, `rulesync sync failed: ${synced.error}`],
      },
    };
  }
  const prev = readInstalledFile(home);
  const undone = await uninstallRecorded({
    ids: prev.hosts,
    env,
    run,
    quiet: input.quiet,
    stepTimeoutMs: input.stepTimeoutMs,
    onProgress: report,
  });
  writeInstalledFile(home, undone.kept, { dir, sync_command: syncCommand });
  const warnings = [...uncovered];
  return {
    exitCode: undone.hosts.some((host) => !host.ok) ? 1 : 0,
    result: {
      action: "install",
      channel: "rulesync",
      ...(global ? { global } : {}),
      hosts: undone.hosts,
      ...(undone.missing.length ? { missing: undone.missing } : {}),
      ...(warnings.length ? { warnings } : {}),
      rulesync_source: { ...source, ok: true },
      note: RESTART_NOTE,
    },
  };
}

async function runRulesyncUpdate(
  input: RulesyncRunInput,
): Promise<{ exitCode: number; result: InstallResult }> {
  const { dir } = requireRulesyncDir(input.rulesyncDir);
  const syncCommand = input.syncCommand?.trim() || DEFAULT_SYNC_COMMAND;
  const env = input.env ?? process.env;
  const home = input.home ?? batonHome();
  const file = path.join(dir, "rulesync.jsonc");
  const text = fs.readFileSync(file, "utf8");
  const globalCommand = input.skipGlobal
    ? undefined
    : ["npm", "install", "-g", "@speculoai/baton@latest"];
  if (input.dryRun) {
    const refTo = input.skipGlobal ? `v${packageVersion()}` : null;
    const edited = setBatonRef(text, refTo ?? "v0.0.0");
    return {
      exitCode: 0,
      result: {
        action: "update",
        channel: "rulesync",
        dry_run: true,
        hosts: [],
        ...(globalCommand ? { global: { command: globalCommand } } : {}),
        rulesync_source: { dir, ref_from: edited.from, ref_to: refTo, sync_command: syncCommand },
      },
    };
  }
  const run = makeRun(input.spawn, env);
  const report = input.onProgress;
  const global = await runNpm(run, globalCommand, report, Boolean(input.quiet));
  if (global && !global.ok)
    return { exitCode: 1, result: { action: "update", channel: "rulesync", global, hosts: [] } };
  let refTo: string;
  if (input.skipGlobal) refTo = `v${packageVersion()}`;
  else {
    const ran = await run("baton", ["version"], true);
    if (ran.status !== 0) throw new Error(`baton version failed: ${failText(ran)}`);
    refTo = `v${versionFrom(ran.stdout)}`;
  }
  const edited = setBatonRef(text, refTo);
  const source: RulesyncSourceResult = {
    dir,
    ref_from: edited.from,
    ref_to: refTo,
    sync_command: syncCommand,
  };
  const synced = await writeRefAndSync(run, file, edited.text, dir, syncCommand);
  if (!synced.ok) {
    return {
      exitCode: 1,
      result: {
        action: "update",
        channel: "rulesync",
        ...(global ? { global } : {}),
        hosts: [],
        rulesync_source: { ...source, ok: false, error: synced.error },
        warnings: [`rulesync sync failed: ${synced.error}`],
      },
    };
  }
  const prev = readInstalledFile(home);
  writeInstalledFile(home, prev.hosts, { dir, sync_command: syncCommand });
  return {
    exitCode: 0,
    result: {
      action: "update",
      channel: "rulesync",
      ...(global ? { global } : {}),
      hosts: [],
      rulesync_source: { ...source, ok: true },
      note: RESTART_NOTE,
    },
  };
}

export async function runInstall(input: {
  action: Action;
  only?: string[];
  force?: boolean;
  dryRun?: boolean;
  skipGlobal?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** When set (typically TTY install without `--only`), ask which detected hosts to use. Empty/null cancels. */
  selectHosts?: (detected: DetectedHost[]) => Promise<string[] | null>;
  onProgress?: (event: ProgressEvent) => void;
  spawn?: SpawnFn;
  /** Suppress live child logs (TTY spinner). Soft migrate steps are always quiet. */
  quiet?: boolean;
  /** Per host step; tests shorten it. */
  stepTimeoutMs?: number;
  channel?: "plugin" | "rulesync";
  rulesyncDir?: string;
  syncCommand?: string;
}): Promise<{ exitCode: number; result: InstallResult }> {
  const env = input.env ?? process.env;
  const home = input.home ?? batonHome();
  const recordedFile = readInstalledFile(home);
  const channel: "plugin" | "rulesync" =
    input.channel ?? (recordedFile.rulesync_source ? "rulesync" : "plugin");
  if (input.only?.length && channel === "rulesync" && input.action !== "uninstall")
    throw new Error(RULESYNC_ONLY);
  if (channel === "rulesync" && input.action !== "uninstall") {
    const rulesync = {
      ...input,
      env,
      home,
      rulesyncDir: input.rulesyncDir ?? recordedFile.rulesync_source?.dir,
      syncCommand: input.syncCommand ?? recordedFile.rulesync_source?.sync_command,
    };
    return input.action === "install" ? runRulesyncInstall(rulesync) : runRulesyncUpdate(rulesync);
  }
  let only = input.only;
  if (input.action === "install" && !only?.length && input.selectHosts) {
    const detected = detectedHosts(env);
    if (!detected.length)
      return { exitCode: 0, result: { action: input.action, channel: "plugin", hosts: [] } };
    const picked = await input.selectHosts(detected);
    if (!picked?.length)
      return { exitCode: 0, result: { action: input.action, channel: "plugin", hosts: [] } };
    only = picked;
  }
  const recorded = recordedFile.hosts;
  const planned = planInstall({
    action: input.action,
    only,
    force: input.force,
    skipGlobal: input.skipGlobal,
    env,
    recorded,
  });
  const cleanup = recordedFile.rulesync_source
    ? rulesyncCleanupWarning(recordedFile.rulesync_source.dir)
    : undefined;
  const resultBase = {
    action: input.action,
    channel: "plugin" as const,
    ...(planned.missing.length ? { missing: planned.missing } : {}),
    ...(input.action === "update" && !only?.length && !recorded.length
      ? {
          warnings: [
            "no recorded hosts; run `baton install` to install the plugin into agent CLIs",
          ],
        }
      : {}),
    ...(input.action === "uninstall" && cleanup ? { warnings: [cleanup] } : {}),
  };
  if (input.dryRun) {
    return {
      exitCode: 0,
      result: {
        ...resultBase,
        dry_run: true,
        ...(planned.global ? { global: planned.global } : {}),
        hosts: planned.hosts,
      },
    };
  }
  const run = makeRun(input.spawn, env);
  const report = input.onProgress;
  const global = await runNpm(run, planned.global?.command, report, Boolean(input.quiet));
  const hosts: HostResult[] = [];
  const installed: string[] = [];
  for (const host of planned.hosts) {
    report?.({ type: "host", phase: "start", id: host.id });
    let error: string | undefined;
    let alreadyInstalled = false;
    const runStep = (step: Step) =>
      run(
        host.bin,
        step.args,
        Boolean(input.quiet || step.soft),
        input.stepTimeoutMs ?? HOST_STEP_TIMEOUT_MS,
      );
    for (const step of commandsFor(host.id, input.action, { force: input.force })) {
      // Soft steps (old-id migrate) often print "Failed to uninstall…" — hide that when overall install is fine.
      const ran = await runStep(step);
      if (step.soft) continue;
      if (
        (input.action === "install" || ran.status !== 0) &&
        /already installed/i.test(`${ran.stdout || ""}\n${ran.stderr || ""}`)
      ) {
        alreadyInstalled = true;
        continue;
      }
      if (ran.status === 0) continue;
      error = failText(ran);
      break;
    }
    let note = alreadyInstalled ? "already installed, skipped" : host.note;
    if (input.action === "install" && !error) {
      installed.push(host.id);
      const target = hostFor(host.id);
      if (alreadyInstalled || target.refreshOnInstall) {
        const steps = installUpdateSteps(target);
        for (const step of steps) {
          const ran = await runStep(step);
          if (ran.status === 0 || step.soft) continue;
          error = failText(ran);
          break;
        }
        if (steps.length && alreadyInstalled)
          note = error ? undefined : "already installed, updated";
      }
    }
    const row: HostResult = {
      id: host.id,
      ok: !error,
      ...(note ? { note } : {}),
      ...(error ? { error } : {}),
    };
    hosts.push(row);
    report?.({
      type: "host",
      phase: "done",
      id: host.id,
      ok: row.ok,
      ...(note ? { note } : {}),
      ...(error ? { error } : {}),
    });
  }
  const hostsFailed = hosts.some((host) => !host.ok);
  const dropSource =
    Boolean(recordedFile.rulesync_source) &&
    (input.action === "uninstall" ||
      (input.action === "install" && channel === "plugin" && hosts.length > 0 && !hostsFailed));
  if (input.action !== "update") {
    const current = new Set(readInstalled(home));
    if (input.action === "install") {
      for (const id of installed) current.add(id);
    } else {
      for (const host of hosts) if (host.ok) current.delete(host.id);
    }
    if (dropSource) writeInstalledFile(home, [...current]);
    else writeInstalled([...current], home);
  }
  const note =
    input.action !== "uninstall" && hosts.some((host) => host.ok) ? RESTART_NOTE : undefined;
  const warnings = [
    ...(resultBase.warnings ?? []),
    ...(dropSource && input.action === "install" && cleanup ? [cleanup] : []),
  ];
  return {
    exitCode: hostsFailed ? 1 : 0,
    result: {
      ...resultBase,
      ...(global ? { global } : {}),
      hosts,
      ...(warnings.length ? { warnings } : {}),
      ...(note ? { note } : {}),
    },
  };
}
