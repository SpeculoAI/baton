import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import crossSpawn from "cross-spawn";

import {
  adapters,
  getAdapter,
  resolveAdapterOptions,
  summarizeCapabilities,
  type CapabilitySummary,
} from "#src/adapters/index";
import {
  ApplyInputSchema,
  parseCommandInput,
  ReplyInputSchema,
  StartInputSchema,
  WriteSafetySchema,
} from "#src/core/command-schemas";
import {
  assertNotNestedWorktree,
  dirtyPaths,
  gitRepoRoot,
  gitSnapshot,
  resolveRepoRoot,
  snapshotToBaseline,
} from "#src/git/git";
import { normalizeScopeInput, scopePromptPrefix } from "#src/git/scope";
import { loadExcerpts, renderExcerpts } from "#src/git/snippets";
import { removeTaskWorktree, resolveWorktreeProvider } from "#src/git/worktree";
import {
  applyTree,
  diffTrees,
  forkPoint,
  formatCommitMessage,
  netTree,
} from "#src/git/worktree-patch";
import {
  buildRulesyncReport,
  discoverRules,
  hasRulesyncSource,
  readRulesyncConfig,
  resolveRulesync,
  rulesGitRoot,
  rulesPointer,
  unseenRules,
} from "#src/rules/rules";
import { applyWorktreeRulesync } from "#src/rules/worktree-rulesync";
import { isAlive, killGroup } from "#src/shared/process";
import { redact } from "#src/shared/redact";
import type {
  Author,
  Effort,
  FailureReason,
  ModelSource,
  RulesMode,
  RulesReport,
  ScopeOnViolation,
  TaskMeta,
  TaskMode,
  TaskStatus,
  Target,
  Turn,
} from "#src/types";

import {
  batonHome,
  readMeta,
  writeMeta,
  writeTurn,
  readTurn,
  readStoredTurn,
  appendEvent,
  hasTurnEnded,
  taskDir,
  cancelRequestPath,
  lockTask,
  listTasks,
} from "./store.ts";

export type StartInput = {
  target: string;
  prompt: string;
  cwd?: string;
  files?: string[];
  reasoningEffort?: Effort;
  model?: string;
  idleTimeout?: number;
  maxDuration?: number;
  scope?: string[];
  scopeOnViolation?: ScopeOnViolation;
  mode?: TaskMode;
  allowWeak?: boolean;
  isolate?: boolean;
  allowDirty?: boolean;
  /** Default check: discover rules without changing the prompt. */
  rules?: RulesMode;
  /** Shell command Baton runs in the task cwd after each successful turn. */
  check?: string;
};

const DIRTY_PATHS_CAP = 50;

/** Validate --isolate / --allow-dirty against mode. Throws on invalid combos. */
export function resolveWriteSafety(
  mode: TaskMode | undefined,
  isolate: boolean | undefined,
  allowDirty: boolean | undefined,
): void {
  parseCommandInput(WriteSafetySchema, { mode, isolate, allowDirty });
}

type DirtyWorktreeResult = {
  status: "dirty_worktree";
  summary: string;
  dirty_paths: string[];
  dirty_paths_truncated?: boolean;
};

export type StartResult =
  | TaskMeta
  | { status: "failed" | "not_installed"; summary: string }
  | DirtyWorktreeResult;

// Node boot + module load takes ~150ms idle but >1s on a busy machine; a slow start is not a failure.
// Stay under the 30s no-supervisor orphan window in orphaned().
const SUPERVISOR_READY_MS = 15_000;

async function launch(id: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      path.resolve(import.meta.dirname, "..", `cli${path.extname(import.meta.filename)}`),
      "_supervise",
      id,
    ],
    { detached: true, windowsHide: true, stdio: "ignore", env: process.env },
  );
  await once(child, "spawn");
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  child.unref();
  // supervisor_pid is never cleared, so a supervisor that claimed the task and already finished still counts as ready.
  const ready = () => readMeta(id)?.supervisor_pid === child.pid;
  const deadline = Date.now() + SUPERVISOR_READY_MS;
  while (!exited && Date.now() < deadline) {
    if (ready()) return;
    await sleep(10);
  }
  if (ready()) return;
  child.kill("SIGKILL");
  killGroup(readMeta(id)?.child_pid ?? null);
  throw new Error(exited ? "supervisor exited before it was ready." : "supervisor not ready.");
}

function prepareTurnPrompt(
  cwd: string,
  prompt: string,
  files?: string[],
): Pick<Turn, "prompt" | "files" | "excerpts"> {
  const excerpts = loadExcerpts(cwd, files ?? []);
  if (!excerpts.length) return { prompt, files };
  const args = excerpts.map(({ arg }) => arg);
  const excluded = new Set(args);
  const plain = files?.filter((arg) => !excluded.has(arg));
  return {
    prompt: `${prompt}\n\n${renderExcerpts(excerpts)}`,
    files: plain?.length ? plain : undefined,
    excerpts: args,
  };
}

export async function start(raw: StartInput): Promise<StartResult> {
  if (process.env.BATON_DELEGATION === "1")
    return { status: "failed", summary: "BATON_DELEGATION=1; refusing to delegate again." };
  const input = parseCommandInput(StartInputSchema, raw);
  const adapter = getAdapter(input.target);
  if (!adapter) throw new Error(`Unknown target: ${input.target}`);
  const idle = input.idleTimeout ?? 600;
  const max = input.maxDuration ?? null;
  const resolved = resolveAdapterOptions(adapter, {
    model: input.model,
    effort: input.reasoningEffort,
    mode: input.mode,
    allowWeak: input.allowWeak,
  });
  const cwd = path.resolve(input.cwd || process.env.BATON_CWD || process.cwd());
  if (!fs.statSync(cwd).isDirectory()) throw new Error("cwd must be a directory.");
  if (!adapter.resolve(process.env))
    return { status: "not_installed", summary: `${input.target} is not on PATH.` };
  const rulesMode: RulesMode = input.rules ?? "check";
  const scopeFields = normalizeScopeInput(input.scope, input.scopeOnViolation);
  const writeMode = input.mode !== "readonly";
  // Dirty-tree guard: in-place write only. --isolate skips this.
  if (writeMode && !input.isolate && !input.allowDirty) {
    const dirty = dirtyPaths(cwd);
    if (dirty?.length) {
      const truncated = dirty.length > DIRTY_PATHS_CAP;
      return {
        status: "dirty_worktree",
        summary:
          "Working tree has uncommitted changes; refuse in-place write. Use --isolate (starts from HEAD, ignores uncommitted changes) or --allow-dirty to proceed.",
        dirty_paths: truncated ? dirty.slice(0, DIRTY_PATHS_CAP) : dirty,
        ...(truncated ? { dirty_paths_truncated: true } : {}),
      };
    }
  }

  const task_id = randomUUID();
  const repo = input.isolate ? gitRepoRoot(cwd) : null;
  if (input.isolate && !repo) throw new Error("--isolate requires a git repository.");

  let taskCwd = cwd;
  let worktree: TaskMeta["worktree"];
  let prepared: ReturnType<typeof prepareTurnPrompt>;
  try {
    if (repo) {
      try {
        assertNotNestedWorktree(cwd);
      } catch (error) {
        throw new Error(
          `${(error as Error).message} Drop --isolate or run from the main checkout.`,
        );
      }
      const short = task_id.replace(/-/g, "").slice(0, 8);
      const name = `task-${short}`;
      const created = resolveWorktreeProvider().create({
        repo,
        name,
        branch: `baton/${name}`,
        base: "HEAD",
        worktreesDir: path.join(batonHome(), "worktrees"),
      });
      worktree = {
        provider: created.provider,
        path: created.path,
        branch: created.branch,
        source_cwd: cwd,
        base_sha: created.baseSha,
      };
      applyWorktreeRulesync(repo, created.path, { disabled: rulesMode === "off" });

      const realCwd = fs.realpathSync.native(cwd);
      const realRepo = fs.realpathSync.native(repo);
      const rel = path.relative(realRepo, realCwd);
      if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error("--isolate cwd must be inside the repository.");
      }
      taskCwd = path.join(created.path, rel);
      if (!fs.statSync(taskCwd, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`--isolate could not map cwd into worktree: ${rel || "."}`);
      }
    }
    prepared = prepareTurnPrompt(taskCwd, input.prompt, input.files);
  } catch (error) {
    if (repo && worktree) {
      const problem = removeTaskWorktree({ repo, ...worktree });
      if (problem)
        throw new Error(`${(error as Error).message} Worktree cleanup failed: ${problem}`, {
          cause: error,
        });
    }
    throw error;
  }
  const warning = resolved.warnings.join("; ");

  let scope_baseline: TaskMeta["scope_baseline"];
  let readonly_baseline: TaskMeta["readonly_baseline"];
  let prompt = prepared.prompt;
  const needSnap = Boolean(scopeFields.scope?.length) || input.mode === "readonly";
  const snap = needSnap ? gitSnapshot(taskCwd) : null;
  let rules: RulesReport | undefined;
  let pointer = "";
  if (rulesMode !== "off") {
    const found = discoverRules(taskCwd);
    const ruleSupport =
      adapter.capabilities.rules.support === "supported" ? adapter.capabilities.rules : undefined;
    const unseen = unseenRules(found, ruleSupport);
    pointer = rulesMode === "pointer" ? rulesPointer(unseen) : "";
    rules = {
      mode: rulesMode,
      found,
      unseen,
      pointer_injected: Boolean(pointer),
    };
    const repoRoot = rulesGitRoot(taskCwd) ?? taskCwd;
    if (hasRulesyncSource(repoRoot)) {
      const bin = resolveRulesync(repoRoot);
      const config = readRulesyncConfig(repoRoot);
      rules.rulesync = buildRulesyncReport(config, ruleSupport, bin);
    }
  }
  // Prefix order: scope, then rules pointer, then the user prompt (spec 3.5).
  if (pointer) prompt = `${pointer}${prompt}`;
  if (scopeFields.scope?.length) {
    if (!snap?.head)
      throw new Error("With --scope, cwd must be a git repository (HEAD baseline required).");
    scope_baseline = snapshotToBaseline(snap);
    prompt = `${scopePromptPrefix(scopeFields.scope)}${prompt}`;
  }
  if (input.mode === "readonly" && snap?.head) readonly_baseline = snapshotToBaseline(snap);
  const now = new Date().toISOString();
  const meta: TaskMeta = {
    task_id,
    target: adapter.id,
    cwd: taskCwd,
    created_at: now,
    updated_at: now,
    status: "running",
    turn: 1,
    session_id: null,
    reasoning_effort: input.reasoningEffort,
    ...(resolved.model ? { model: resolved.model, model_argv: resolved.model } : {}),
    ...(input.mode === "readonly" && resolved.readonly
      ? { mode: "readonly" as const, enforcement: resolved.readonly }
      : {}),
    readonly_baseline,
    idle_timeout_s: idle,
    max_duration_s: max,
    supervisor_pid: null,
    child_pid: null,
    heartbeat_at: null,
    last_event_at: null,
    ...scopeFields,
    scope_baseline,
    rules,
    ...(input.allowDirty ? { allow_dirty: true } : {}),
    ...(input.check?.trim() ? { check_command: input.check.trim() } : {}),
    ...(worktree ? { worktree } : {}),
    ...(warning ? { warning } : {}),
  };
  writeMeta(meta);
  writeTurn(meta.task_id, {
    turn: 1,
    author: "host",
    prompt,
    files: prepared.files,
    status: "running",
    excerpts: prepared.excerpts,
  });
  return launchTurn(meta);
}

async function launchTurn(meta: TaskMeta): Promise<TaskMeta> {
  try {
    await launch(meta.task_id);
  } catch (error) {
    const failed: TaskMeta = {
      ...(readMeta(meta.task_id) ?? meta),
      status: "failed",
      updated_at: new Date().toISOString(),
      summary: redact(`supervisor failed to start: ${(error as Error).message}`),
    };
    writeTurn(meta.task_id, {
      ...readTurn(meta.task_id, meta.turn),
      status: "failed",
      summary: failed.summary,
    });
    appendEvent(meta.task_id, {
      ts: failed.updated_at,
      turn: meta.turn,
      type: "turn_ended",
      status: "failed",
      exit_code: null,
    });
    writeMeta(failed);
    return failed;
  }
  return meta;
}

export type TaskView = TaskMeta &
  Pick<Turn, "git_changes" | "activity" | "usage"> & {
    effective_model?: string;
    effective_model_source?: ModelSource;
    liveness?: "active" | "quiet" | "orphaned";
    quiet_for_s?: number;
  };

// Let hosts read the terminal view without opening turns/<n>.json.
function finished(meta: TaskMeta): TaskView {
  try {
    const { git_changes, activity, usage, model, model_source } = readTurn(meta.task_id, meta.turn);
    return {
      ...meta,
      git_changes,
      activity,
      usage,
      ...(model
        ? {
            effective_model: model,
            ...(model_source ? { effective_model_source: model_source } : {}),
          }
        : {}),
    };
  } catch {
    return meta;
  }
}

function orphaned(meta: TaskMeta): boolean {
  if (!meta.supervisor_pid) return Date.now() - Date.parse(meta.updated_at) > 30_000;
  return (
    !isAlive(meta.supervisor_pid) ||
    !meta.heartbeat_at ||
    Date.now() - Date.parse(meta.heartbeat_at) > 30_000
  );
}

export function status(id: string): TaskView {
  let meta = readMeta(id);
  if (!meta) throw new Error("No such task.");
  if (meta.status !== "running") return finished(meta);
  const quiet = Math.max(
    0,
    (Date.now() - Date.parse(meta.last_event_at || meta.updated_at)) / 1000,
  );
  if (!orphaned(meta))
    return { ...meta, liveness: quiet <= 60 ? "active" : "quiet", quiet_for_s: quiet };
  const release = lockTask(id);
  if (!release) return { ...meta, liveness: "orphaned", quiet_for_s: quiet };
  try {
    meta = readMeta(id)!;
    if (meta.status !== "running" || !orphaned(meta)) return meta;
    // The heartbeat may just be a slow write; check the pid again. If the heartbeat is stale and the process is still alive, stop the writer first, then take over.
    if (isAlive(meta.supervisor_pid)) {
      try {
        process.kill(meta.supervisor_pid!, "SIGKILL");
      } catch (error) {
        // EPERM: the pid now belongs to another user's process (reuse); it is not our writer, so recovery goes on.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "EPERM") throw error;
      }
    }
    killGroup(meta.child_pid);
    const reason =
      meta.stop_reason ??
      (fs.existsSync(cancelRequestPath(id, meta.turn)) ? "cancelled" : undefined);
    const decided = reason === "idle" || reason === "max_duration" || reason === "cancelled";
    meta.status = decided ? (reason === "cancelled" ? "cancelled" : "timed_out") : "failed";
    meta.summary = decided
      ? reason === "cancelled"
        ? "Cancelled."
        : `Timed out: ${reason}.`
      : "supervisor exited unexpectedly";
    if (!decided) meta.failure_reason = "supervisor_exit";
    delete meta.stop_reason;
    meta.updated_at = new Date().toISOString();
    try {
      const turn = readTurn(id, meta.turn);
      writeTurn(id, { ...turn, status: meta.status, summary: meta.summary });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!hasTurnEnded(id, meta.turn))
      appendEvent(id, {
        ts: meta.updated_at,
        turn: meta.turn,
        type: "turn_ended",
        status: meta.status,
        exit_code: null,
      });
    writeMeta(meta);
    if (decided) return finished(meta);
    return { ...meta, liveness: "orphaned", quiet_for_s: quiet };
  } finally {
    release();
  }
}

// The supervisor polls for the request every 250ms; past this it is treated as stuck and killed, and the orphan path records the cancel.
const CANCEL_FORCE_MS = 5000;

export async function cancel(id: string): Promise<TaskView> {
  let meta = status(id);
  if (meta.status !== "running") return meta;
  fs.writeFileSync(cancelRequestPath(id, meta.turn), "", { flag: "a", mode: 0o600 });
  const start = Date.now();
  let signalled: number | null = null;
  let forced = false;
  while (Date.now() - start < CANCEL_FORCE_MS + 2000) {
    meta = status(id);
    if (meta.status !== "running") return meta;
    // POSIX also signals so the supervisor reacts at once; Windows has no signal that reaches its handler.
    if (
      process.platform !== "win32" &&
      meta.supervisor_pid !== signalled &&
      isAlive(meta.supervisor_pid)
    ) {
      try {
        process.kill(meta.supervisor_pid!, "SIGTERM");
        signalled = meta.supervisor_pid;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (!forced && Date.now() - start > CANCEL_FORCE_MS && isAlive(meta.supervisor_pid)) {
      forced = true;
      try {
        process.kill(meta.supervisor_pid!, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await sleep(20);
  }
  throw new Error("Cancellation not yet confirmed; retry status.");
}

/** The agent's full last message of a finished turn (default: the latest turn). */
export function result(
  id: string,
  turnNo?: number,
): { task_id: string; turn: number; status: TaskStatus; final_message: string } {
  const meta = status(id);
  const n = turnNo ?? meta.turn;
  if (!Number.isInteger(n) || n < 1 || n > meta.turn)
    throw new Error(`turn must be an integer from 1 to ${meta.turn}.`);
  const turn = readTurn(id, n);
  if (turn.status === "running") throw new Error(`Turn ${n} is still running; wait for it first.`);
  if (!turn.final_message) {
    if (turn.status !== "success") {
      throw new Error(
        `Turn ${n} ended with status ${turn.status} and has no recorded final message; use baton status or baton tail.`,
      );
    }
    throw new Error(
      `Turn ${n} has no recorded final message (older baton, or the agent sent none); use baton tail.`,
    );
  }
  return { task_id: id, turn: n, status: turn.status, final_message: turn.final_message };
}

function isolatedWorktree(meta: TaskMeta): NonNullable<TaskMeta["worktree"]> {
  if (!meta.worktree) throw new Error(`Task ${meta.task_id} was not started with --isolate.`);
  return meta.worktree;
}

/** Fork point and net tree of an --isolate task; the temp index lives in the task dir, never in the worktree. */
function netChange(meta: TaskMeta): {
  worktree: NonNullable<TaskMeta["worktree"]>;
  base: string;
  tree: string;
} {
  const worktree = isolatedWorktree(meta);
  if (!fs.existsSync(worktree.path))
    throw new Error(
      `Worktree ${worktree.path} no longer exists (applied with --remove, or removed by hand).`,
    );
  const base = forkPoint(resolveRepoRoot(worktree.source_cwd), worktree.branch, worktree.base_sha);
  const tree = netTree(
    worktree.path,
    path.join(taskDir(meta.task_id), `net.${randomUUID()}.index`),
  );
  return { worktree, base, tree };
}

export function diff(id: string, options: { stat?: boolean } = {}): string {
  const { worktree, base, tree } = netChange(status(id));
  return diffTrees(worktree.path, base, tree, options.stat);
}

export type ApplyResult = {
  task_id: string;
  status: "applied" | "nothing_to_apply";
  repo: string;
  commit?: string;
  files?: string[];
  removed: boolean;
  warning?: string;
};

function defaultApplyMessage(meta: TaskMeta): string {
  const id = meta.task_id;
  let summary: string | undefined;
  for (let n = meta.turn; n >= 1; n--) {
    const turn = readStoredTurn(id, n);
    if (turn?.status === "success") {
      summary = turn.summary?.split(/\r\n?|\n/, 1)[0]?.trim();
      break;
    }
  }
  const subject = redact(
    summary ||
      readStoredTurn(id, 1)
        ?.prompt?.split(/\r\n?|\n/, 1)[0]
        ?.trim() ||
      `apply task ${id.slice(0, 8)}`,
  ).slice(0, 72);
  return `baton(${meta.target}): ${subject}`;
}

/** One squash commit of the task's net change, cherry-picked onto the source repo's current branch. Never pushes. */
export function apply(
  id: string,
  options: {
    remove?: boolean;
    message?: string;
    trailers?: string[];
    env?: Record<string, string>;
  } = {},
): ApplyResult {
  const parsed = parseCommandInput(ApplyInputSchema, {
    taskId: id,
    remove: options.remove,
    message: options.message,
    trailers: options.trailers,
    env: options.env,
  });
  const running = new Error("Task is running; wait for it to finish.");
  if (status(id).status === "running") throw running;
  const release = lockTask(id);
  if (!release) throw running;
  try {
    const meta = readMeta(id)!;
    if (meta.status === "running") throw running;
    if (parsed.message !== undefined && !parsed.message.trim())
      throw new Error("Commit message is empty.");
    const { worktree, base, tree } = netChange(meta);
    const repo = resolveRepoRoot(worktree.source_cwd);
    const body = parsed.message ?? defaultApplyMessage(meta);
    const message = formatCommitMessage(repo, body, [
      ...(parsed.trailers ?? []),
      `Baton-Task: ${id}`,
      `Baton-Target: ${meta.target}`,
    ]);
    const applied = applyTree(repo, base, tree, message, { env: parsed.env });
    const result: ApplyResult = applied
      ? {
          task_id: id,
          status: "applied",
          repo,
          commit: applied.commit,
          files: applied.files,
          removed: false,
        }
      : { task_id: id, status: "nothing_to_apply", repo, removed: false };
    if (parsed.remove) {
      const problem = removeTaskWorktree({
        repo,
        path: worktree.path,
        branch: worktree.branch,
        provider: worktree.provider,
      });
      result.removed = problem === null;
      if (problem)
        result.warning = `Applied, but could not fully remove ${worktree.path} or branch ${worktree.branch}: ${redact(problem)}`;
    }
    return result;
  } finally {
    release();
  }
}

export async function wait(
  ids: string[],
  seconds = 50,
): Promise<TaskView | { status: "running"; tasks: TaskView[] }> {
  if (!ids.length) throw new Error("task_ids is missing.");
  ids.forEach(taskDir);
  if (seconds !== Infinity && (!Number.isFinite(seconds) || seconds < 0))
    throw new Error("for must be a non-negative number of seconds.");
  const deadline = seconds === Infinity ? Infinity : Date.now() + seconds * 1000;
  for (;;) {
    const views = ids.map(status);
    const done = views.find((view) => view.status !== "running");
    if (done) return done;
    if (Date.now() >= deadline)
      return views.length === 1 ? views[0] : { status: "running", tasks: views };
    await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  }
}

const RECOVERABLE_FAILURES = new Set<FailureReason>([
  "supervisor_exit",
  "model_unavailable",
  "pre_work_failed",
]);

export async function reply(
  id: string,
  prompt: string,
  author: Author = "host",
  files?: string[],
  options?: {
    scope?: string[];
    addScope?: string[];
    scopeOnViolation?: ScopeOnViolation;
    check?: string;
    model?: string;
    effort?: Effort | "";
  },
): Promise<TaskMeta | { task_id: string; status: "busy"; summary: string }> {
  taskDir(id);
  if (process.env.BATON_DELEGATION === "1")
    throw new Error("BATON_DELEGATION=1; refusing to delegate again.");
  const { addScope } = parseCommandInput(ReplyInputSchema, {
    taskId: id,
    prompt,
    author,
    files,
    scope: options?.scope,
    addScope: options?.addScope,
    scopeOnViolation: options?.scopeOnViolation,
    check: options?.check,
    model: options?.model,
  });
  const current = status(id);
  const busy = { task_id: id, status: "busy" as const, summary: "This task is running." };
  if (current.status === "running") return busy;
  const release = lockTask(id);
  if (!release) return busy;
  let next: TaskMeta;
  try {
    const meta = readMeta(id)!;
    if (meta.status === "running") return busy;
    const recoverableFailure =
      meta.status === "failed" &&
      (meta.retryable === true ||
        Boolean(meta.failure_reason && RECOVERABLE_FAILURES.has(meta.failure_reason)));
    if (
      !recoverableFailure &&
      ![
        "success",
        "needs_input",
        "scope_violation",
        "readonly_violation",
        "check_failed",
        "quota_exceeded",
        "not_authenticated",
      ].includes(meta.status)
    )
      throw new Error(`Cannot continue a task in status ${meta.status}.`);
    if (!meta.session_id) throw new Error("No session_id; cannot resume the session.");
    const adapter = getAdapter(meta.target);
    if (!adapter?.resolve(process.env)) throw new Error(`${meta.target} is not on PATH.`);
    const resolved = resolveAdapterOptions(adapter, {
      model: options?.model !== undefined ? options.model : meta.model,
      effort: options?.effort !== undefined ? options.effort || undefined : meta.reasoning_effort,
      mode: meta.mode,
      allowWeak: meta.mode === "readonly" && meta.enforcement === "none",
    });
    const prepared = prepareTurnPrompt(meta.cwd, prompt, files);
    next = {
      ...meta,
      status: "running",
      turn: meta.turn + 1,
      updated_at: new Date().toISOString(),
      supervisor_pid: null,
      child_pid: null,
      heartbeat_at: null,
      last_event_at: null,
    };
    delete next.decision;
    delete next.summary;
    delete next.failure_reason;
    delete next.retryable;
    delete next.quota_resets_at;
    delete next.hint;
    delete next.warning;
    if (resolved.warnings.length) next.warning = resolved.warnings.join("; ");
    delete next.scope_violations;
    delete next.readonly_violations;
    delete next.check;

    if (options?.model !== undefined) {
      if (resolved.model) {
        next.model = resolved.model;
        next.model_argv = resolved.model;
      } else {
        delete next.model;
        delete next.model_argv;
      }
    }
    if (options?.effort !== undefined) {
      if (options.effort) next.reasoning_effort = options.effort;
      else delete next.reasoning_effort;
    }

    const requestedScope = options?.scope;
    if (requestedScope && (!requestedScope.length || requestedScope.some((glob) => !glob.trim()))) {
      throw new Error("scope must not be empty.");
    }
    const scope =
      requestedScope && normalizeScopeInput(requestedScope, options?.scopeOnViolation).scope;
    const snap = scope || meta.mode === "readonly" ? gitSnapshot(meta.cwd) : undefined;
    let added: string[] | undefined;
    if (scope) {
      if (!snap?.head)
        throw new Error("With --scope, cwd must be a git repository (HEAD baseline required).");
      next.scope = scope;
      next.scope_on_violation = options?.scopeOnViolation ?? meta.scope_on_violation ?? "warn";
      next.scope_baseline = snapshotToBaseline(snap);
      prepared.prompt = `${scopePromptPrefix(scope)}${prepared.prompt}`;
    } else if (addScope !== undefined) {
      if (!meta.scope?.length || !meta.scope_baseline)
        throw new Error("Cannot use --add-scope without an existing scope; use --scope instead.");
      const additions = new Set(addScope.map((glob) => glob.trim()));
      for (const glob of meta.scope) additions.delete(glob);
      added = [...additions];
      next.scope = [...meta.scope, ...added];
      if (options?.scopeOnViolation !== undefined)
        next.scope_on_violation = options.scopeOnViolation;
      prepared.prompt = `${scopePromptPrefix(next.scope)}${prepared.prompt}`;
    } else if (options?.scopeOnViolation !== undefined) {
      if (options.scopeOnViolation !== "warn" && options.scopeOnViolation !== "fail")
        throw new Error("scope-on-violation must be warn or fail.");
      if (!meta.scope?.length)
        throw new Error("--scope-on-violation cannot be used without --scope.");
      next.scope_on_violation = options.scopeOnViolation;
    }
    if (options?.check !== undefined) {
      const check = options.check.trim();
      if (check) next.check_command = check;
      else delete next.check_command;
    }
    if (meta.mode === "readonly") {
      if (snap?.head) next.readonly_baseline = snapshotToBaseline(snap);
      else delete next.readonly_baseline;
    }
    writeTurn(id, {
      turn: next.turn,
      author,
      prompt: prepared.prompt,
      status: "running",
      files: prepared.files?.length ? prepared.files : undefined,
      excerpts: prepared.excerpts,
      scope_added: added?.length ? added : undefined,
    });
    writeMeta(next);
  } finally {
    release();
  }
  return launchTurn(next);
}

export function taskCwdFilter(cwd = process.cwd()): (meta: TaskMeta) => boolean {
  const here = path.resolve(cwd);
  let hereReal = here;
  try {
    hereReal = fs.realpathSync.native(here);
  } catch {
    /* keep resolved */
  }
  return (meta) => {
    if (meta.cwd === here || meta.worktree?.source_cwd === here) return true;
    try {
      if (fs.realpathSync.native(meta.cwd) === hereReal) return true;
      if (
        meta.worktree?.source_cwd &&
        fs.realpathSync.native(meta.worktree.source_cwd) === hereReal
      )
        return true;
    } catch {
      /* missing path */
    }
    return false;
  };
}

export function ls(all = false, cwd = process.cwd()): TaskView[] {
  const tasks = listTasks();
  return (all ? tasks : tasks.filter(taskCwdFilter(cwd)))
    .map((meta) => status(meta.task_id))
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

export function prune(older: number): string[] {
  const cutoff = Date.now() - older * 86_400_000;
  if (!Number.isFinite(older) || older < 0 || !Number.isFinite(cutoff))
    throw new Error("older must be a non-negative number of days.");
  const deleted: string[] = [];
  for (const candidate of listTasks()) {
    if (candidate.status === "running" || Date.parse(candidate.updated_at) >= cutoff) continue;
    let release: (() => void) | null;
    try {
      release = lockTask(candidate.task_id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!release) continue;
    try {
      const meta = readMeta(candidate.task_id);
      if (!meta || meta.status === "running" || !(Date.parse(meta.updated_at) < cutoff)) continue;
      fs.rmSync(taskDir(meta.task_id), { recursive: true });
      deleted.push(meta.task_id);
    } finally {
      release();
    }
  }
  return deleted;
}

export function agents(env: NodeJS.ProcessEnv = process.env): {
  id: Target;
  installed: boolean;
  bin: string | null;
  version: string | null;
  capabilities: CapabilitySummary;
}[] {
  return Object.values(adapters).map((adapter) => {
    const capabilities = summarizeCapabilities(adapter);
    const bin = adapter.resolve(env);
    if (!bin) return { id: adapter.id, installed: false, bin: null, version: null, capabilities };
    const ran = crossSpawn.sync(bin, ["--version"], { encoding: "utf8", timeout: 5000, env });
    const version =
      `${ran.stdout || ""}\n${ran.stderr || ""}`.trim().split("\n").filter(Boolean)[0] || null;
    return { id: adapter.id, installed: true, bin, version, capabilities };
  });
}
