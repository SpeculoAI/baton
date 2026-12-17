import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

import spawn from "cross-spawn";

import { getAdapter } from "#src/adapters/index";
import {
  baselineToSnapshot,
  gitChanges,
  gitRepoRoot,
  gitSnapshot,
  pathsSinceBaseline,
} from "#src/git/git";
import {
  applyScopePolicy,
  findScopeViolations,
  isDirUnderCwd,
  relativizeToTaskCwd,
} from "#src/git/scope";
import { resolveRulesync, rulesGitRoot, rulesyncCheck } from "#src/rules/rules";
import { killGroup } from "#src/shared/process";
import { redact } from "#src/shared/redact";
import type { CheckResult, EventData, TaskStatus, TurnUsage } from "#src/types";

import { buildPrompt, interpret } from "./contract.ts";
import { summarizeEvents, turnUsage } from "./metrics.ts";
import {
  appendEvent,
  hasTurnEnded,
  readMeta,
  writeMeta,
  readTurn,
  writeTurn,
  taskDir,
  cancelRequestPath,
  lockTask,
} from "./store.ts";
const CHECK_TAIL = 4000;
const QUOTA_PHRASES = [
  "usage limit",
  "quota exceeded",
  "quota reached",
  "rate limit",
  "resource_exhausted",
];
const MODEL_UNAVAILABLE_PATTERNS = [
  /model\b[^\n]{0,80}\bnot supported/i,
  /not supported when using codex/i,
  /model metadata for\b[^\n]{0,80}\bnot found/i,
  /cannot use this model/i,
  /\b(?:unknown|unsupported|invalid)\s+model\b(?!\s+(?:context|format|type|config|configuration|file|path|weights?|parameters?|options?)\b)/i,
  /\bmodel\s+(?:id\s+|name\s+)?(?:['"`][^'"`\n]+['"`]\s+)?not found\b/i,
  /\bmodel\b[^\n]{0,80}\bis not recognized\b/i,
  /\bno such model\b/i,
];

function withoutHtml(text: string) {
  return String(text || "")
    .replace(/<!doctype[\s\S]*?(?:<\/html>|$)/gi, "")
    .replace(/<html[\s\S]*?(?:<\/html>|$)/gi, "")
    .trim();
}

function terminalReason(text: string) {
  let found = "";
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/turn\.failed/i.test(trimmed)) continue;
    try {
      const obj = JSON.parse(trimmed);
      const msg = obj?.error?.message || obj?.message;
      if (typeof msg === "string" && msg.trim()) {
        found = msg.trim();
        continue;
      }
    } catch {
      // Plain log line, not a JSON event.
    }
    found = trimmed;
  }
  return found;
}

function isQuotaFailure(text: string) {
  const hay = String(text || "").toLowerCase();
  return QUOTA_PHRASES.some((phrase) => hay.includes(phrase));
}

type TerminalErrorInfo = {
  text: string;
  code?: number;
  status?: string;
  retryable?: boolean;
};

function hasStructuredFields(info: TerminalErrorInfo): boolean {
  return info.code !== undefined || info.status !== undefined || info.retryable !== undefined;
}

function mergeTerminalError(
  prev: TerminalErrorInfo | null,
  next: TerminalErrorInfo,
): TerminalErrorInfo {
  if (!prev) return next;
  const preferNextText = hasStructuredFields(next) || !hasStructuredFields(prev);
  const code = next.code ?? prev.code;
  const status = next.status ?? prev.status;
  const retryable = next.retryable ?? prev.retryable;
  return {
    text: preferNextText ? next.text : prev.text,
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(retryable === undefined ? {} : { retryable }),
  };
}

const RESET_UNIT_SECONDS: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };

export function parseQuotaResetAt(text: string, nowMs = Date.now()): string | undefined {
  const match = /\bresets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(String(text || ""));
  if (!match) return undefined;
  let seconds = 0;
  for (const part of match[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    seconds += Number(part[1]) * RESET_UNIT_SECONDS[part[2].toLowerCase()];
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(nowMs + seconds * 1000).toISOString();
}

function isModelUnavailable(text: string) {
  const hay = String(text || "");
  return MODEL_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(hay));
}

function lastMatchingLine(text: string, matches: (line: string) => boolean) {
  return text.split(/\r?\n/).reverse().find(matches)?.trim() || "";
}

// Only POSIX needs a process group (killGroup). On Windows a detached child under a .cmd shim never produces output, and taskkill /T finds the tree through parent pids anyway.
const DETACHED = process.platform !== "win32";

export async function supervise(id: string): Promise<void> {
  // Test hook: simulate a slow ("<ms>") or crashing ("exit") supervisor start.
  const hook = process.env.BATON_TEST_SUPERVISE_START;
  if (hook === "exit") process.exit(1);
  if (hook) await new Promise((resolve) => setTimeout(resolve, Number(hook)));
  const release = lockTask(id);
  if (!release) return;
  const meta = readMeta(id);
  if (!meta || meta.status !== "running" || meta.supervisor_pid !== null) {
    release();
    return;
  }
  let childPid: number | null = null;
  let stopped: "idle" | "max_duration" | "cancelled" | null = null;
  const stopReason = (): "idle" | "max_duration" | "cancelled" | null => stopped;
  const stop = (reason: "idle" | "max_duration" | "cancelled") => {
    if (!stopped) {
      stopped = reason;
      meta.stop_reason = reason;
      meta.updated_at = new Date().toISOString();
      writeMeta(meta);
    }
    try {
      killGroup(childPid);
    } catch {
      /* 决定已落盘；杀进程失败留待孤儿收尾 */
    }
    if (process.env.BATON_CRASH_AFTER_STOP_PERSIST === "1") process.exit(1);
  };
  const cancel = () => stop("cancelled");
  process.on("SIGTERM", cancel);
  // The request file is the portable path (Windows has no signal to send); SIGTERM only makes POSIX react sooner.
  const cancelFile = cancelRequestPath(id, meta.turn);
  const cancelWatch = setInterval(() => {
    if (fs.existsSync(cancelFile)) {
      clearInterval(cancelWatch);
      cancel();
    }
  }, 250);
  cancelWatch.unref();
  try {
    meta.supervisor_pid = process.pid;
    meta.heartbeat_at = new Date().toISOString();
    writeMeta(meta);
  } finally {
    release();
  }
  const turn = readTurn(id, meta.turn);
  const adapter = getAdapter(meta.target);
  if (!adapter) throw new Error("Unknown target.");
  const discovery = adapter.capabilities.modelDiscovery;
  const usageCap = adapter.capabilities.usage;
  const save = () => {
    meta.updated_at = new Date().toISOString();
    writeMeta(meta);
  };
  const emit = (data: EventData) => {
    meta.last_event_at = new Date().toISOString();
    appendEvent(id, { ...data, ts: meta.last_event_at, turn: meta.turn });
    save();
  };
  emit({
    type: "turn_started",
    author: turn.author,
    prompt_preview: redact(turn.prompt).slice(0, 200),
  });
  const heartbeat = setInterval(() => {
    meta.heartbeat_at = new Date().toISOString();
    save();
  }, 10_000);
  // Run the --check command in its own process group. Cancel reaches it through childPid; the idle limit only kills the check.
  const runCheck = async (command: string): Promise<CheckResult> => {
    const startedCheck = Date.now();
    const file = path.join(taskDir(id), "raw", `${meta.turn}.check.log`);
    fs.writeFileSync(file, "", { mode: 0o600 });
    let output = "";
    let lastOutput = startedCheck;
    let idle = false;
    let code: number | null = null;
    // The worker's heartbeat has already stopped; without this a check longer than 30s looks orphaned and gets killed.
    const beat = setInterval(() => {
      meta.heartbeat_at = new Date().toISOString();
      save();
    }, 10_000);
    let idleTimer: NodeJS.Timeout | undefined;
    try {
      const child = spawn(command, {
        shell: true,
        cwd: meta.cwd,
        env: { ...process.env, BATON_DELEGATION: "1" },
        detached: DETACHED,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      childPid = child.pid ?? null;
      meta.child_pid = childPid;
      save();
      if (stopped) killGroup(childPid);
      const onData = (chunk: Buffer) => {
        lastOutput = Date.now();
        fs.appendFileSync(file, chunk);
        output = (output + chunk.toString()).slice(-200_000);
      };
      child.stdout!.on("data", onData);
      child.stderr!.on("data", onData);
      idleTimer = setInterval(() => {
        if (Date.now() - lastOutput < meta.idle_timeout_s * 1000) return;
        idle = true;
        try {
          killGroup(childPid);
        } catch {
          /* already gone */
        }
      }, 50);
      code = await new Promise<number | null>((resolve) => {
        child.once("error", (error) => {
          output += `\n${error.message}`;
          resolve(null);
        });
        child.once("close", resolve);
      });
    } finally {
      clearInterval(beat);
      clearInterval(idleTimer);
    }
    const result: CheckResult = {
      command,
      exit_code: code,
      duration_ms: Date.now() - startedCheck,
      output_tail: redact(output).slice(-CHECK_TAIL),
    };
    if (!stopped) result.status = idle ? "timed_out" : code === 0 ? "passed" : "failed";
    return result;
  };
  // rulesync --check before the idle timer so its duration does not count against the worker.
  if (meta.turn === 1 && meta.rules?.rulesync?.status === "pending") {
    const repoRoot = rulesGitRoot(meta.cwd) ?? meta.cwd;
    const rulesyncBin = resolveRulesync(repoRoot);
    if (rulesyncBin) {
      const checked = await rulesyncCheck(rulesyncBin, repoRoot);
      meta.rules.rulesync = {
        ...meta.rules.rulesync,
        status: checked.status,
        detail: checked.detail,
      };
      save();
    } else {
      meta.rules.rulesync = {
        ...meta.rules.rulesync,
        status: "skipped",
        detail: "rulesync not found in node_modules/.bin or PATH",
      };
      save();
    }
  }
  const before = gitSnapshot(meta.cwd);
  const metricEvents: EventData[] = [];
  let rawStdout = "";
  let stderr = "";
  let lastErrorText = "";
  const terminalErrorState: { current: TerminalErrorInfo | null } = { current: null };
  let message = "";
  let streamModel: string | null = null;
  let code: number | null = null;
  let spec;
  let lastMessageCreated = false;
  const startedAt = Date.now();
  let lastByteAt = startedAt;
  const timeout = setInterval(() => {
    if (Date.now() - lastByteAt >= meta.idle_timeout_s * 1000) stop("idle");
    else if (meta.max_duration_s !== null && Date.now() - startedAt >= meta.max_duration_s * 1000)
      stop("max_duration");
  }, 50);
  try {
    const bin = adapter.resolve(process.env);
    if (!bin) throw new Error(`${meta.target} is not on PATH.`);
    spec = adapter.build({
      bin,
      cwd: meta.cwd,
      prompt: buildPrompt(turn.prompt, turn.files, {
        mode: meta.mode,
        checkCommand: meta.check_command,
        hasExcerpts: Boolean(turn.excerpts?.length),
      }),
      sessionId: meta.session_id,
      reasoningEffort: meta.reasoning_effort ?? null,
      model: meta.model ?? null,
      mode: meta.mode ?? null,
    });
    if (spec.warning)
      meta.warning = meta.warning ? `${meta.warning}; ${spec.warning}` : spec.warning;
    if (meta.mode !== "readonly" && !gitRepoRoot(meta.cwd)) {
      const note = "cwd is not a git repository; changes cannot be tracked or reverted.";
      meta.warning = meta.warning ? `${meta.warning}; ${note}` : note;
    }
    if (spec.modelArg !== undefined) meta.model_argv = spec.modelArg;
    else delete meta.model_argv;
    if (spec.lastMessagePath) {
      fs.writeFileSync(spec.lastMessagePath, "", { mode: 0o600, flag: "wx" });
      lastMessageCreated = true;
    }
    const child = spawn(spec.command, spec.args, {
      cwd: meta.cwd,
      env: { ...process.env, BATON_DELEGATION: "1" },
      detached: DETACHED,
      windowsHide: true,
      stdio: [spec.stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    childPid = child.pid ?? null;
    meta.child_pid = childPid;
    if (stopped) killGroup(childPid);
    save();
    const readerClosed: Promise<void>[] = [];
    for (const stream of ["stdout", "stderr"] as const) {
      const file = path.join(taskDir(id), "raw", `${meta.turn}.${stream}.log`);
      fs.writeFileSync(file, "", { mode: 0o600 });
      const output = child[stream]!;
      output.on("data", (chunk: Buffer) => {
        lastByteAt = Date.now();
        fs.appendFileSync(file, chunk);
        // shortcut: Only the most recent 2MB is kept for interpretation; full output always stays in raw; extend parsing if markers must span windows.
        if (stream === "stderr") stderr = (stderr + chunk.toString()).slice(-2_000_000);
      });
      const reader = createInterface({ input: output, crlfDelay: Infinity });
      readerClosed.push(new Promise<void>((resolve) => reader.once("close", resolve)));
      reader.on("line", (line) => {
        const session = stream === "stdout" ? adapter.sessionIdFrom(line) : null;
        if (session) meta.session_id = session;
        const modelFromLine =
          stream === "stdout" && discovery.support === "supported" && discovery.source === "stream"
            ? discovery.read(line)
            : null;
        if (modelFromLine) streamModel = modelFromLine;
        const events =
          stream === "stdout" ? adapter.parseLine(line) : (adapter.parseStderrLine?.(line) ?? null);
        if (events === null) {
          if (stream === "stdout") rawStdout = `${rawStdout}${line}\n`.slice(-2_000_000);
          emit({ type: "raw", stream, line });
        } else
          for (const event of events) {
            if (event.type === "message") message = event.text;
            if (event.type === "error" && event.text.trim()) {
              const text = event.text.trim();
              lastErrorText = text;
              if (event.terminal) {
                terminalErrorState.current = mergeTerminalError(terminalErrorState.current, {
                  text,
                  ...(event.code === undefined ? {} : { code: event.code }),
                  ...(event.status === undefined ? {} : { status: event.status }),
                  ...(event.retryable === undefined ? {} : { retryable: event.retryable }),
                });
              }
            }
            if (event.type === "tool_call" || event.type === "usage") metricEvents.push(event);
            emit(event);
          }
      });
    }
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin?.on("error", () => {}); // the child CLI may exit before reading stdin; close will deliver the final result.
    child.stdin?.end(spec.stdin ?? undefined);
    [code] = await Promise.all([exited, ...readerClosed]);
    if (spec.lastMessagePath) {
      try {
        const last = fs.readFileSync(spec.lastMessagePath, "utf8").trim();
        if (last) message = last;
      } catch {
        /* keep legacy behavior: use stream messages when the CLI wrote no file. */
      }
    }
  } catch (error) {
    killGroup(childPid);
    stderr += (error as Error).message;
    emit({ type: "error", text: (error as Error).message });
    code = 1;
  } finally {
    clearInterval(heartbeat);
    clearInterval(timeout);
    if (lastMessageCreated && spec?.lastMessagePath)
      fs.rmSync(spec.lastMessagePath, { force: true });
  }
  const raw = `${rawStdout}\n${stderr}`;
  const terminalErr = terminalErrorState.current;
  const errText = terminalErr?.text || lastErrorText;
  const isStructuredQuota =
    terminalErr?.code === 429 || terminalErr?.status === "RESOURCE_EXHAUSTED";
  const marker = interpret(message || rawStdout);
  let final: TaskStatus = "failed";
  let summary =
    errText ||
    terminalReason(raw) ||
    withoutHtml(stderr) ||
    withoutHtml(rawStdout) ||
    (code !== 0 ? `CLI exited with code ${code ?? "unknown"}.` : "");
  const stoppedBy = stopReason();
  if (stoppedBy) {
    final = stoppedBy === "cancelled" ? "cancelled" : "timed_out";
    summary = stoppedBy === "cancelled" ? "Cancelled." : `Timed out: ${stoppedBy}.`;
  } else if (isStructuredQuota || isQuotaFailure(errText)) {
    final = "quota_exceeded";
    summary = errText;
  } else if ((terminalErr || code !== 0) && adapter.isAuthFailure(errText)) {
    final = "not_authenticated";
    summary = errText;
  } else if (code !== 0 && isQuotaFailure(raw)) {
    final = "quota_exceeded";
    const quotaLine = lastMatchingLine(raw, isQuotaFailure);
    summary = terminalReason(quotaLine) || quotaLine;
  } else if (code === 0 && !message.trim() && isQuotaFailure(stderr)) {
    final = "quota_exceeded";
    summary = lastMatchingLine(stderr, isQuotaFailure);
  } else if (code !== 0 && adapter.isAuthFailure(raw)) {
    final = "not_authenticated";
    summary =
      lastMatchingLine(raw, (line) => adapter.isAuthFailure(line)) ||
      withoutHtml(stderr) ||
      withoutHtml(rawStdout);
  } else if ((terminalErr || code !== 0) && isModelUnavailable(errText)) {
    final = "failed";
    summary = errText;
    meta.failure_reason = "model_unavailable";
  } else if (code !== 0 && isModelUnavailable(raw)) {
    final = "failed";
    const modelLine = lastMatchingLine(raw, isModelUnavailable);
    summary = terminalReason(modelLine) || modelLine || summary;
    meta.failure_reason = "model_unavailable";
  } else if (terminalErr) {
    final = "failed";
    summary = terminalErr.text;
  } else if (marker?.kind === "decision") {
    final = "needs_input";
    meta.decision = { question: marker.question, options: marker.options };
    summary = marker.question;
  } else if (code === 0) {
    final = "success";
    summary =
      marker?.kind === "result"
        ? marker.summary
        : message || withoutHtml(rawStdout) || "Agent exited cleanly without a final message.";
  }
  if (final === "quota_exceeded") {
    const resetsAt = parseQuotaResetAt(`${summary}\n${stderr}`);
    if (resetsAt) meta.quota_resets_at = resetsAt;
    const resetNote = resetsAt ? ` (resets at ${resetsAt})` : "";
    meta.hint = meta.session_id
      ? `Quota or rate limit reached${resetNote}; retry with reply after quota resets, or switch target.`
      : `Quota or rate limit reached${resetNote}; start a new task after quota resets, or switch target.`;
  } else if (final === "not_authenticated") {
    meta.hint = meta.session_id
      ? `CLI is not authenticated; log in to ${meta.target}, then resume with reply.`
      : `CLI is not authenticated; log in to ${meta.target}, then start a new task.`;
  } else if (meta.failure_reason === "model_unavailable") {
    const listHint =
      adapter.capabilities.model.support === "supported" && adapter.capabilities.model.listHint
        ? ` (${adapter.capabilities.model.listHint})`
        : "";
    meta.hint = meta.session_id
      ? `Model unavailable${listHint}; retry with reply --model <id> (or --model "" for CLI default), or switch target.`
      : `Model unavailable${listHint}; start a new task with a different --model or --target.`;
  }
  if (final === "failed" && terminalErr?.retryable !== undefined) {
    meta.retryable = terminalErr.retryable;
    turn.retryable = terminalErr.retryable;
    if (!meta.hint) {
      meta.hint = terminalErr.retryable
        ? meta.session_id
          ? "Transient error (retryable); retry with reply or switch target."
          : "Transient error (retryable); start a new task or switch target."
        : "Error is not retryable; check the error details or switch target.";
    }
  }
  meta.summary = redact(summary).slice(-8192);
  meta.status = final;
  const after = gitSnapshot(meta.cwd);
  turn.git_changes = gitChanges(meta.cwd, before, after);
  const { activity, usage } = summarizeEvents(metricEvents);
  let previousRaw: TurnUsage["raw"] | null | undefined = meta.turn === 1 ? null : undefined;
  if (meta.turn > 1 && usageCap.support === "supported" && usageCap.cumulative && usage) {
    try {
      previousRaw = readTurn(id, meta.turn - 1).usage?.raw;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  turn.activity = activity;
  turn.usage = turnUsage(adapter, usage, previousRaw);
  const argModel = spec?.modelArg || meta.model_argv || null;
  const configModel =
    !streamModel && !argModel && discovery.support === "supported" && discovery.source === "config"
      ? (discovery.read(process.env) ?? null)
      : null;
  if (streamModel) {
    turn.model = streamModel;
    turn.model_source = "stream";
  } else if (argModel) {
    turn.model = argModel;
    turn.model_source = "arg";
  } else if (configModel) {
    turn.model = configModel;
    turn.model_source = "config";
  }
  const noGitChanges =
    !before ||
    !after ||
    (before.head === after.head && (turn.git_changes?.files_changed ?? 0) === 0);
  if (
    final === "failed" &&
    !meta.failure_reason &&
    meta.retryable !== false &&
    !stopped &&
    meta.turn > 1 &&
    meta.session_id &&
    activity.tool_calls === 0 &&
    noGitChanges
  ) {
    meta.failure_reason = "pre_work_failed";
    meta.hint =
      "Turn failed before making tool calls or file changes; the previous session is still intact and can be resumed with reply.";
  }
  if (meta.mode === "readonly" && final === "success") {
    if (!meta.readonly_baseline) {
      const note = "readonly: not a git directory; skipping post-run check";
      meta.warning = meta.warning ? `${meta.warning}; ${note}` : note;
    } else if (!after) {
      final = "readonly_violation";
      meta.status = final;
      meta.readonly_violations = ["<snapshot-unavailable>"];
      meta.summary = `readonly_violation: git snapshot failed\n${meta.summary ?? ""}`;
    } else {
      const dirty = pathsSinceBaseline(meta.cwd, baselineToSnapshot(meta.readonly_baseline), after);
      if (dirty.length) {
        final = "readonly_violation";
        meta.status = final;
        meta.readonly_violations = dirty;
        meta.summary = `readonly_violation: ${dirty.length} file(s)\n${meta.summary ?? ""}`;
      }
    }
  }
  if (meta.scope?.length && meta.scope_baseline && final !== "readonly_violation") {
    if (!after) {
      const note = "scope_violation: git snapshot failed; cannot verify scope";
      meta.warning = meta.warning ? `${meta.warning}; ${note}` : note;
      meta.scope_violations = ["<snapshot-unavailable>"];
      if ((meta.scope_on_violation ?? "warn") === "fail" && final === "success") {
        final = "scope_violation";
        meta.status = final;
        meta.summary = `scope_violation: see scope_violations\n${meta.summary ?? ""}`;
      }
    } else {
      try {
        const repoRoot = gitRepoRoot(meta.cwd) ?? meta.cwd;
        const relPaths = relativizeToTaskCwd(
          pathsSinceBaseline(meta.cwd, baselineToSnapshot(meta.scope_baseline), after),
          repoRoot,
          meta.cwd,
        );
        const violations = findScopeViolations(relPaths, meta.scope, {
          isDir: (pattern) => isDirUnderCwd(meta.cwd, pattern),
        });
        const applied = applyScopePolicy({
          final,
          policy: meta.scope_on_violation ?? "warn",
          violations,
          summary: meta.summary,
          warning: meta.warning,
        });
        final = applied.status;
        meta.status = final;
        meta.summary = applied.summary;
        meta.warning = applied.warning;
        meta.scope_violations = applied.scope_violations;
      } catch (error) {
        const note = `scope_violation: ${(error as Error).message}`;
        meta.warning = meta.warning ? `${meta.warning}; ${note}` : note;
        meta.scope_violations = ["<diff-unavailable>"];
        if ((meta.scope_on_violation ?? "warn") === "fail" && final === "success") {
          final = "scope_violation";
          meta.status = final;
          meta.summary = `scope_violation: see scope_violations\n${meta.summary ?? ""}`;
        }
      }
    }
  }
  if (final === "success" && meta.check_command && !stopped) {
    // Keep waiters blocked: the turn is not decided until the check ends.
    meta.status = "running";
    emit({ type: "check_started", command: redact(meta.check_command).slice(0, 200) });
    const check = await runCheck(meta.check_command);
    emit({ type: "check_ended", status: check.status ?? "cancelled", exit_code: check.exit_code });
    turn.check = check;
    meta.check = check;
    if (stopped === "cancelled") {
      final = "cancelled";
      meta.summary = "Cancelled.";
    } else if (check.status !== "passed") {
      final = "check_failed";
      meta.summary =
        `check_failed: ${check.status === "timed_out" ? "timed out" : `exit ${check.exit_code}`}\n${check.output_tail}`.slice(
          0,
          8192,
        );
    }
    meta.status = final;
  }
  delete meta.stop_reason;
  turn.status = final;
  turn.summary = meta.summary;
  if (message.trim()) turn.final_message = redact(message.trim());
  writeTurn(id, turn);
  if (hasTurnEnded(id, meta.turn)) save();
  else emit({ type: "turn_ended", status: final, exit_code: code });
  process.off("SIGTERM", cancel);
  clearInterval(cancelWatch);
}
