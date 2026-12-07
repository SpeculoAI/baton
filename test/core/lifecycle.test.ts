import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { parseQuotaResetAt } from "#src/core/supervisor";
import type { TaskMeta } from "#src/types";
import { sandbox, exec, cli, sleep, fakeBin } from "#test/helpers";

test("start returns before the worker finishes; supervisor still writes success after the parent process is SIGKILLed", async (t) => {
  const s = sandbox(t);
  // Worker sleeps 2s; start must return before it finishes (proves it does not await the worker).
  // Checked by the task state on disk, not wall-clock time: cold starts take >1s on a busy machine.
  s.env.FAKE_SLEEP = "2";
  const parent = spawn(
    process.execPath,
    [path.resolve(import.meta.dirname, "..", "fake-cli/start-parent.ts")],
    { cwd: s.cwd, env: s.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => parent.kill("SIGKILL"));
  let text = "";
  const started = await new Promise<TaskMeta>((resolve, reject) => {
    parent.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(JSON.parse(text.trim()));
    });
    parent.stderr.on("data", (chunk) => reject(new Error(String(chunk))));
    parent.on("error", reject);
    parent.on("exit", (code) => {
      if (!text) reject(new Error(`parent exited ${code}`));
    });
  });
  assert.equal(started.status, "running");
  assert.equal(s.meta(started.task_id).status, "running"); // the 2s worker has not finished yet
  parent.kill("SIGKILL");
  await once(parent, "exit");
  const done = await s.until(started.task_id);
  assert.equal(done.status, "success");
  assert.equal(done.summary, "ok");
  assert.equal(done.session_id, "thread-fake-1");
  assert.ok(done.heartbeat_at);
  assert.equal(s.turn(done.task_id).author, "host");
  assert.equal(s.turn(done.task_id).prompt, "parent lifetime");
  assert.deepEqual(
    s.events(done.task_id).map((event) => event.type),
    ["turn_started", "message", "turn_ended"],
  );
  assert.match(
    fs.readFileSync(path.join(s.dir(done.task_id), "raw/1.stdout.log"), "utf8"),
    /thread.started/,
  );
  if (process.platform !== "win32")
    assert.equal(
      fs.statSync(path.join(s.dir(done.task_id), "raw/1.stdout.log")).mode & 0o777,
      0o600,
    );
  assert.equal((await s.run("status", done.task_id)).status, "success");
});

test("start rejects recursion, missing arguments and uninstalled CLIs; stdout errors are a single JSON", async (t) => {
  const s = sandbox(t);
  for (const args of [
    ["start"],
    ["start", "--target", "codex", "--prompt", "hi", "--idle-timeout", "0"],
    ["status", "../x"],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, ...args], { cwd: s.cwd, env: s.env }),
      (error: unknown) => {
        const e = error as { stdout: string; code: number };
        assert.ok(e.code !== 0);
        assert.equal(JSON.parse(e.stdout).status, "failed");
        return true;
      },
    );
  }
  s.env.BATON_DELEGATION = "1";
  await assert.rejects(s.run("start", "--target", "codex", "--prompt", "hi"), /Command failed/);
  s.env.BATON_DELEGATION = "0";
  s.env.PATH = s.cwd;
  await assert.rejects(
    exec(process.execPath, [cli, "start", "--target", "codex", "--prompt", "hi"], {
      cwd: s.cwd,
      env: s.env,
    }),
    (error: unknown) => {
      assert.equal(JSON.parse((error as { stdout: string }).stdout).status, "not_installed");
      return true;
    },
  );
  assert.ok(!fs.existsSync(path.join(s.home, "tasks")));
});

test("auth, quota, terminal error and normal exit keep the legacy classification", async (t) => {
  const s = sandbox(t);
  for (const [text, exit, status] of [
    ["codex login", "1", "not_authenticated"],
    ["turn.failed: usage limit", "1", "quota_exceeded"],
    ["turn.failed: disk full", "1", "failed"],
    ["plain text", "0", "success"],
  ]) {
    fs.writeFileSync(s.fixture, text);
    s.env.FAKE_EXIT = exit;
    const started = await s.run("start", "--target", "codex", "--prompt", "hi");
    assert.equal((await s.until(started.task_id)).status, status);
  }
});

test("CLI failures use terminal errors or stderr instead of parsed tool output", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  fakeBin(
    bin,
    "codex",
    `
    import fs from "node:fs";
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.stderr.write(process.env.FAKE_STDERR);
    process.exitCode = 1;
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  const toolResult = {
    type: "item.completed",
    item: {
      type: "command_execution",
      command: "gh auth status",
      aggregated_output: "not logged in",
      exit_code: 1,
    },
  };
  const usageLimit = "You've hit your usage limit. Try again later.";
  const authError = "Please log in to Codex.";
  const quotaAndAuth = `${usageLimit} ${authError}`;
  const nonFatalError = {
    type: "item.completed",
    item: { type: "error", message: "Reconnecting..." },
  };
  const noise = "codex_models_manager: request timed out";
  for (const { name, summary, status, events, stderr } of [
    {
      summary: usageLimit,
      status: "quota_exceeded",
      stderr: noise,
      events: [
        { type: "error", message: usageLimit },
        { type: "turn.failed", error: { message: usageLimit } },
      ],
    },
    {
      name: "stderr quota after a non-fatal error",
      summary: usageLimit,
      status: "quota_exceeded",
      stderr: `${noise}\n${usageLimit}\n`,
      events: [nonFatalError],
    },
    {
      name: "quota takes precedence over auth in a terminal error",
      summary: quotaAndAuth,
      status: "quota_exceeded",
      stderr: noise,
      events: [{ type: "turn.failed", error: { message: quotaAndAuth } }],
    },
    {
      name: "quota takes precedence over auth in stderr",
      summary: quotaAndAuth,
      status: "quota_exceeded",
      stderr: `${noise}\n${quotaAndAuth}\n`,
      events: [nonFatalError],
    },
    {
      summary: "disk full",
      status: "failed",
      stderr: noise,
      events: [{ type: "turn.failed", error: { message: "disk full" } }],
    },
    {
      summary: "Please log in to Codex.",
      status: "not_authenticated",
      stderr: noise,
      events: [{ type: "turn.failed", error: { message: "Please log in to Codex." } }],
    },
    {
      summary: "Please log in to Codex.",
      status: "not_authenticated",
      stderr: `${noise}\nPlease log in to Codex.\n`,
      events: [],
    },
    {
      name: "stderr auth after a non-fatal error",
      summary: authError,
      status: "not_authenticated",
      stderr: `${noise}\n${authError}\n`,
      events: [nonFatalError],
    },
  ]) {
    await t.test(name ?? `${status} from ${events.length ? summary : "stderr"}`, async () => {
      fs.writeFileSync(
        s.fixture,
        [toolResult, ...events].map((event) => JSON.stringify(event)).join("\n"),
      );
      s.env.FAKE_STDERR = stderr;
      const started = await s.run("start", "--target", "codex", "--prompt", "hi");
      const done = await s.until(started.task_id);
      assert.equal(done.status, status);
      assert.equal(done.summary, summary);
    });
  }
});

test("idle and max_duration kill the whole process group; cancel also terminates grandchild processes", async (t) => {
  const s = sandbox(t);
  for (const mode of ["idle", "max_duration", "cancel"] as const) {
    const pidFile = path.join(s.home, `${mode}.pid`);
    s.env.FAKE_CHILD_PID_FILE = pidFile;
    s.env.FAKE_HANG = "1";
    // 2s, not less: the worker shell must spawn the grandchild and write pidFile before the timer fires, even on a busy machine.
    const args =
      mode === "idle"
        ? ["--idle-timeout", "2"]
        : mode === "max_duration"
          ? ["--max-duration", "2"]
          : [];
    const started = await s.run("start", "--target", "codex", "--prompt", "hi", ...args);
    await s.until(started.task_id, (m) => !!m.child_pid && fs.existsSync(pidFile));
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(grandchild > 1);
    if (mode === "cancel") {
      // Only cancel mode is guaranteed still running here; a 0.4s timeout can fire before a cold `status` process starts.
      const active = await s.run("status", started.task_id);
      assert.equal(active.liveness, "active");
      assert.equal(typeof active.quiet_for_s, "number");
      assert.equal((await s.run("cancel", started.task_id)).status, "cancelled");
    }
    const done = await s.until(started.task_id);
    assert.equal(done.status, mode === "cancel" ? "cancelled" : "timed_out");
    assert.equal(done.summary, mode === "cancel" ? "Cancelled." : `Timed out: ${mode}.`);
    assert.equal(done.stop_reason, undefined);
    await assertProcessGone(grandchild);
    assert.equal(
      s.events(started.task_id).filter((event) => event.type === "turn_ended").length,
      1,
    );
  }
});

test("supervisor exit after stop_reason still finalizes as that stop, once", async (t) => {
  const s = sandbox(t);
  s.env.BATON_CRASH_AFTER_STOP_PERSIST = "1";
  s.env.FAKE_HANG = "1";
  for (const mode of ["idle", "max_duration", "cancel"] as const) {
    const pidFile = path.join(s.home, `${mode}-crash.pid`);
    s.env.FAKE_CHILD_PID_FILE = pidFile;
    // 2s, not less: the worker shell must spawn the grandchild and write pidFile before the timer fires, even on a busy machine.
    const args =
      mode === "idle"
        ? ["--idle-timeout", "2"]
        : mode === "max_duration"
          ? ["--max-duration", "2"]
          : [];
    const started = await s.run("start", "--target", "codex", "--prompt", "hi", ...args);
    await s.until(started.task_id, (m) => !!m.child_pid && fs.existsSync(pidFile));
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    const done =
      mode === "cancel"
        ? await s.run("cancel", started.task_id)
        : await s.run("wait", started.task_id, "--until-done");
    const terminal = mode === "cancel" ? "cancelled" : "timed_out";
    assert.equal(done.status, terminal);
    assert.equal(done.summary, mode === "cancel" ? "Cancelled." : `Timed out: ${mode}.`);
    assert.equal(done.liveness, undefined);
    assert.equal(s.meta(started.task_id).stop_reason, undefined);
    const ended = s.events(started.task_id).filter((event) => event.type === "turn_ended");
    assert.equal(ended.length, 1);
    assert.equal(ended[0].status, terminal);
    assert.equal(ended[0].exit_code, null);
    assert.equal((await s.run("status", started.task_id)).status, terminal);
    assert.equal(
      s.events(started.task_id).filter((event) => event.type === "turn_ended").length,
      1,
    );
    await assertProcessGone(grandchild);
  }
});

test("a cancel request file alone cancels the task: no signal needed (the Windows path)", async (t) => {
  const s = sandbox(t);
  const pidFile = path.join(s.home, "request.pid");
  s.env.FAKE_CHILD_PID_FILE = pidFile;
  s.env.FAKE_HANG = "1";
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  await s.until(started.task_id, (m) => !!m.child_pid && fs.existsSync(pidFile));
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  fs.writeFileSync(path.join(s.dir(started.task_id), "cancel_requested.1"), "");
  const done = await s.until(started.task_id);
  assert.equal(done.status, "cancelled");
  assert.equal(done.summary, "Cancelled.");
  await assertProcessGone(grandchild);
  assert.equal(s.events(started.task_id).filter((event) => event.type === "turn_ended").length, 1);
});

test("a supervisor that dies after a cancel request leaves the task cancelled, not failed", async (t) => {
  const s = sandbox(t);
  const pidFile = path.join(s.home, "stuck.pid");
  s.env.FAKE_CHILD_PID_FILE = pidFile;
  s.env.FAKE_HANG = "1";
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  const running = await s.until(started.task_id, (m) => !!m.child_pid && fs.existsSync(pidFile));
  const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
  process.kill(running.supervisor_pid!, "SIGKILL");
  await assertProcessGone(running.supervisor_pid!);
  fs.writeFileSync(path.join(s.dir(started.task_id), "cancel_requested.1"), "");
  const done = await s.run("status", started.task_id);
  assert.equal(done.status, "cancelled");
  assert.equal(done.summary, "Cancelled.");
  await assertProcessGone(grandchild);
});

test(
  "cancel kills a supervisor that never reacts and still records cancelled",
  { skip: process.platform === "win32" },
  async (t) => {
    const s = sandbox(t);
    const pidFile = path.join(s.home, "frozen.pid");
    s.env.FAKE_CHILD_PID_FILE = pidFile;
    s.env.FAKE_HANG = "1";
    const started = await s.run("start", "--target", "codex", "--prompt", "hi");
    const running = await s.until(started.task_id, (m) => !!m.child_pid && fs.existsSync(pidFile));
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    process.kill(running.supervisor_pid!, "SIGSTOP"); // frozen: neither SIGTERM nor the request file is seen
    const done = await s.run("cancel", started.task_id);
    assert.equal(done.status, "cancelled");
    await assertProcessGone(running.supervisor_pid!);
    await assertProcessGone(grandchild);
  },
);

test("a cancel request from an earlier turn does not touch the next turn", async (t) => {
  const s = sandbox(t);
  const first = await s.run("start", "--target", "codex", "--prompt", "hi");
  assert.equal((await s.until(first.task_id)).status, "success");
  fs.writeFileSync(path.join(s.dir(first.task_id), "cancel_requested.1"), "");
  await s.run("reply", first.task_id, "--prompt", "again");
  const done = await s.until(first.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(done.status, "success");
});

async function assertProcessGone(pid: number) {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(20);
  }
  assert.fail(`process ${pid} did not exit${describeProcess(pid)}`);
}

// On Windows say what is still holding the pid; a bare "did not exit" cannot be debugged from CI logs.
function describeProcess(pid: number): string {
  if (process.platform !== "win32") return "";
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Format-List ProcessId,ParentProcessId,Name,CreationDate,CommandLine`,
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    return `\n${out.trim()}`;
  } catch (error) {
    return ` (could not describe it: ${(error as Error).message})`;
  }
}

test("after supervisor is killed, status reports orphaned, kills leftover processes and writes the terminal state only once", async (t) => {
  const s = sandbox(t);
  execFileSync("git", ["init"], { cwd: s.cwd });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: s.cwd },
  );
  s.env.FAKE_HANG = "1";
  s.env.FAKE_CHILD_PID_FILE = path.join(s.home, "orphan.pid");
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--isolate");
  const running = await s.until(
    started.task_id,
    (m) => !!m.child_pid && !!m.session_id && fs.existsSync(s.env.FAKE_CHILD_PID_FILE!),
  );
  process.kill(running.supervisor_pid!, "SIGKILL");
  await sleep(50);
  const recovered = await s.run("status", started.task_id);
  assert.equal(recovered.liveness, "orphaned");
  assert.equal(recovered.status, "failed");
  assert.equal(recovered.summary, "supervisor exited unexpectedly");
  assert.equal(recovered.failure_reason, "supervisor_exit");
  await assertProcessGone(Number(fs.readFileSync(s.env.FAKE_CHILD_PID_FILE!, "utf8")));
  const count = s.events(started.task_id).length;
  assert.equal((await s.run("status", started.task_id)).status, "failed");
  assert.equal(s.events(started.task_id).length, count);
  assert.equal(s.turn(started.task_id).status, "failed");
  assert.equal(Object.hasOwn(s.turn(started.task_id), "activity"), false);
  assert.equal(Object.hasOwn(s.turn(started.task_id), "usage"), false);

  s.env.FAKE_HANG = "0";
  delete s.env.FAKE_CHILD_PID_FILE;
  s.env.FAKE_ARGS_FILE = path.join(s.home, "argv.txt");
  s.env.FAKE_WRITE = "resumed.txt";
  fs.writeFileSync(s.fixture, '{"type":"turn.completed"}\n');
  const next = await s.run("reply", started.task_id, "--prompt", "continue");
  assert.equal(next.status, "running");
  assert.equal(next.turn, 2);
  assert.equal(next.session_id, running.session_id);
  assert.equal(next.failure_reason, undefined);
  assert.equal((await s.until(started.task_id)).status, "success");
  assert.deepEqual(next.worktree, started.worktree);
  assert.equal(fs.readFileSync(path.join(started.worktree!.path, "resumed.txt"), "utf8"), "x");
  const args = fs.readFileSync(s.env.FAKE_ARGS_FILE, "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
  assert.equal(args.at(-2), running.session_id);
});

test("without max_duration, continuous output is not killed; idle timer counts bytes, not whole lines", async (t) => {
  const s = sandbox(t);
  // Ticks arrive every 0.1s, the idle limit is 1s, and the run lasts 3s: wide margins on a slow runner, but a line-based timer would still fire.
  s.env.FAKE_TICKS = "30";
  s.env.FAKE_TICK_SLEEP = "0.1";
  const started = await s.run(
    "start",
    "--target",
    "codex",
    "--prompt",
    "hi",
    "--idle-timeout",
    "1",
  );
  const done = await s.until(started.task_id);
  assert.equal(done.status, "success");
  assert.equal(done.max_duration_s, null);
});

test("heartbeat updates every 10s; reading status does not rewrite live tasks", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_HANG = "1";
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  const running = await s.until(started.task_id, (m) => !!m.child_pid && !!m.session_id);
  await sleep(50);
  const before = fs.readFileSync(path.join(s.dir(started.task_id), "meta.json"), "utf8");
  await s.run("status", started.task_id);
  assert.equal(fs.readFileSync(path.join(s.dir(started.task_id), "meta.json"), "utf8"), before);
  const beat = await s.until(
    started.task_id,
    (m) => m.heartbeat_at !== running.heartbeat_at,
    12_000,
  );
  assert.ok(Date.parse(beat.heartbeat_at!) - Date.parse(running.heartbeat_at!) >= 9_500);
  await s.run("cancel", started.task_id);
});

test("alive but long without events is quiet; expired heartbeat is treated as orphaned", async (t) => {
  const s = sandbox(t);
  const { status } = await import("#src/core/tasks");
  const oldHome = process.env.BATON_HOME;
  process.env.BATON_HOME = s.home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.BATON_HOME;
    else process.env.BATON_HOME = oldHome;
  });
  const { writeMeta } = await import("#src/core/store");
  const now = new Date().toISOString();
  const id = "11111111-1111-4111-8111-111111111111";
  const meta: TaskMeta = {
    task_id: id,
    target: "codex",
    cwd: s.cwd,
    created_at: now,
    updated_at: now,
    status: "running",
    turn: 1,
    session_id: null,
    idle_timeout_s: 600,
    max_duration_s: null,
    supervisor_pid: process.pid,
    child_pid: null,
    heartbeat_at: now,
    last_event_at: new Date(Date.now() - 61_000).toISOString(),
  };
  writeMeta(meta);
  assert.equal(status(id).liveness, "quiet");
  assert.ok(status(id).quiet_for_s! >= 60);
  // Use an already-exited pid to avoid terminating the test process.
  meta.supervisor_pid = 2147483000;
  meta.heartbeat_at = new Date(Date.now() - 31_000).toISOString();
  writeMeta(meta);
  assert.equal(status(id).liveness, "orphaned");
  await assert.rejects(s.run("reply", id, "--prompt", "continue"), (error: unknown) => {
    assert.equal(
      JSON.parse((error as { stdout: string }).stdout).summary,
      "No session_id; cannot resume the session.",
    );
    return true;
  });
  assert.equal(s.meta(id).turn, 1);
});

test("orphaned task with stop_reason finalizes as that stop, once, and without liveness", async (t) => {
  const s = sandbox(t);
  const { status } = await import("#src/core/tasks");
  const oldHome = process.env.BATON_HOME;
  process.env.BATON_HOME = s.home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.BATON_HOME;
    else process.env.BATON_HOME = oldHome;
  });
  const { writeMeta } = await import("#src/core/store");
  const cases = [
    ["idle", "timed_out", "Timed out: idle.", "11111111-1111-4111-8111-111111111112"],
    [
      "max_duration",
      "timed_out",
      "Timed out: max_duration.",
      "11111111-1111-4111-8111-111111111113",
    ],
    ["cancelled", "cancelled", "Cancelled.", "11111111-1111-4111-8111-111111111114"],
  ] as const;
  for (const [reason, terminal, summary, id] of cases) {
    const now = new Date().toISOString();
    const meta: TaskMeta = {
      task_id: id,
      target: "codex",
      cwd: s.cwd,
      created_at: now,
      updated_at: now,
      status: "running",
      turn: 1,
      session_id: null,
      idle_timeout_s: 600,
      max_duration_s: null,
      supervisor_pid: 2147483000,
      child_pid: null,
      heartbeat_at: new Date(Date.now() - 31_000).toISOString(),
      last_event_at: now,
      stop_reason: reason,
    };
    writeMeta(meta);
    const view = status(id);
    assert.equal(view.status, terminal);
    assert.equal(view.summary, summary);
    assert.equal(view.liveness, undefined);
    assert.equal(view.stop_reason, undefined);
    const ended = s.events(id).filter((event) => event.type === "turn_ended");
    assert.equal(ended.length, 1);
    assert.equal(ended[0].status, terminal);
    assert.equal(ended[0].exit_code, null);
    assert.equal(status(id).status, terminal);
    assert.equal(s.events(id).filter((event) => event.type === "turn_ended").length, 1);
  }
});

test("needs_input → reply continues the same session, records human/host author and raw input, and restarts the timeout", async (t) => {
  const s = sandbox(t);
  const decision = {
    type: "item.completed",
    item: {
      type: "agent_message",
      text: "BATON_DECISION\nquestion: Which one?\noptions: A | B\nBATON_END",
    },
  };
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "thread.started", thread_id: "thread-fake-1" })}\n${JSON.stringify(decision)}\n`,
  );
  const first = await s.run("start", "--target", "codex", "--prompt", "ask", "--max-duration", "2");
  const pending = await s.until(first.task_id);
  assert.equal(pending.status, "needs_input");
  assert.deepEqual(pending.decision, { question: "Which one?", options: ["A", "B"] });
  await sleep(2100);
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "BATON_RESULT\nsummary: continued\nBATON_END" } })}\n`,
  );
  s.env.FAKE_ARGS_FILE = path.join(s.home, "argv.txt");
  s.env.FAKE_INPUT_FILE = path.join(s.home, "stdin.txt");
  s.env.FAKE_SLEEP = "0.2";
  const next = await s.run("reply", first.task_id, "--prompt", "A", "--as", "human");
  assert.equal(next.status, "running");
  assert.equal(next.turn, 2);
  const done = await s.until(first.task_id);
  assert.equal(done.status, "success");
  assert.equal(done.decision, undefined);
  assert.equal(s.turn(first.task_id, 2).author, "human");
  assert.equal(s.turn(first.task_id, 2).prompt, "A");
  assert.equal(s.turn(first.task_id, 1).status, "needs_input");
  const args = fs.readFileSync(s.env.FAKE_ARGS_FILE, "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 3), ["exec", "resume", "--json"]);
  assert.equal(args.at(-2), "thread-fake-1");
  assert.match(fs.readFileSync(s.env.FAKE_INPUT_FILE, "utf8"), /^A\n\nBefore finishing/);
  assert.ok(s.events(first.task_id).every((event) => event.turn >= 1));
  const again = await s.run("reply", first.task_id, "--prompt", "follow up");
  await s.until(first.task_id);
  assert.equal(again.turn, 3);
  assert.equal(s.turn(first.task_id, 3).author, "host");
});

for (const [status, message] of [
  ["quota_exceeded", "You've hit your usage limit. Try again later."],
  ["not_authenticated", "Please log in to Codex."],
] as const) {
  test(`reply resumes ${status} only when the task has a session`, async (t) => {
    const threadId = "thread-fake-1";
    for (const sessionId of [threadId, null]) {
      await t.test(
        sessionId ? "resumes the same session" : "rejects a missing session",
        async (t) => {
          const s = sandbox(t);
          const events = sessionId ? [{ type: "thread.started", thread_id: sessionId }] : [];
          const failure = { type: "turn.failed", error: { message } };
          fs.writeFileSync(
            s.fixture,
            [...events, failure].map((event) => JSON.stringify(event)).join("\n") + "\n",
          );
          s.env.FAKE_EXIT = "1";
          const { task_id: id } = await s.run("start", "--target", "codex", "--prompt", "start");
          const stopped = await s.until(id);
          assert.equal(stopped.status, status);
          assert.equal(stopped.session_id, sessionId);

          if (!sessionId) {
            await assert.rejects(s.run("reply", id, "--prompt", "continue"), (error: unknown) => {
              assert.equal(
                JSON.parse((error as { stdout: string }).stdout).summary,
                "No session_id; cannot resume the session.",
              );
              return true;
            });
            return;
          }

          fs.writeFileSync(s.fixture, `${JSON.stringify({ type: "turn.completed" })}\n`);
          s.env.FAKE_EXIT = "0";
          s.env.FAKE_ARGS_FILE = path.join(s.home, "argv.txt");
          await s.run("reply", id, "--prompt", "continue");
          const done = await s.until(id);
          assert.equal(done.status, "success");
          assert.equal(done.turn, 2);
          assert.equal(done.session_id, sessionId);
          const args = fs.readFileSync(s.env.FAKE_ARGS_FILE, "utf8").trim().split("\n");
          assert.deepEqual(args.slice(0, 2), ["exec", "resume"]);
          assert.equal(args.at(-2), sessionId);
        },
      );
    }
  });
}

test("reply rejects a worker failure even with a session and the supervisor exit summary", async (t) => {
  const s = sandbox(t);
  fs.writeFileSync(
    s.fixture,
    '{"type":"thread.started","thread_id":"thread-fake-1"}\n{"type":"turn.failed","error":{"message":"supervisor exited unexpectedly"}}\n',
  );
  s.env.FAKE_EXIT = "1";
  const { task_id: id } = await s.run("start", "--target", "codex", "--prompt", "hi");
  const done = await s.until(id);
  assert.equal(done.status, "failed");
  assert.equal(done.summary, "supervisor exited unexpectedly");
  assert.equal(done.session_id, "thread-fake-1");
  await assert.rejects(s.run("reply", id, "--prompt", "continue"), (error: unknown) => {
    assert.equal(
      JSON.parse((error as { stdout: string }).stdout).summary,
      "Cannot continue a task in status failed.",
    );
    return true;
  });
  assert.equal(s.meta(id).turn, 1);
});

test("reply while running returns busy; cancelled tasks, missing session and invalid author cannot be continued", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_HANG = "1";
  const first = await s.run("start", "--target", "codex", "--prompt", "busy");
  await assert.rejects(s.run("reply", first.task_id, "--prompt", "intrude"), (error: unknown) => {
    assert.equal(JSON.parse((error as { stdout: string }).stdout).status, "busy");
    return true;
  });
  await s.run("cancel", first.task_id);
  await assert.rejects(s.run("reply", first.task_id, "--prompt", "late"));
  s.env.FAKE_HANG = "0";
  fs.writeFileSync(s.fixture, "no session\n");
  const noSession = await s.run("start", "--target", "codex", "--prompt", "hi");
  await s.until(noSession.task_id);
  await assert.rejects(s.run("reply", noSession.task_id, "--prompt", "hi"));
  await assert.rejects(s.run("reply", noSession.task_id, "--prompt", "hi", "--as", "nobody"));
});

test("concurrent reply starts only one new turn; repeated _supervise does not start a second worker", async (t) => {
  const s = sandbox(t);
  const first = await s.run("start", "--target", "codex", "--prompt", "hello");
  await s.until(first.task_id);
  s.env.FAKE_SLEEP = "0.4";
  const replies = await Promise.allSettled([
    s.run("reply", first.task_id, "--prompt", "one"),
    s.run("reply", first.task_id, "--prompt", "two"),
  ]);
  assert.equal(replies.filter((r) => r.status === "fulfilled").length, 1);
  const running = s.meta(first.task_id);
  await exec(process.execPath, [cli, "_supervise", first.task_id], { cwd: s.cwd, env: s.env });
  assert.equal(s.meta(first.task_id).supervisor_pid, running.supervisor_pid);
  const done = await s.until(first.task_id);
  assert.equal(done.turn, 2);
  assert.equal(
    s.events(first.task_id).filter((event) => event.type === "turn_started" && event.turn === 2)
      .length,
    1,
  );
});

test("cancel right after start returns is recorded as cancelled even if gitSnapshot has not finished", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_GIT_SLEEP = "0.4";
  s.env.FAKE_HANG = "1";
  const first = await s.run("start", "--target", "codex", "--prompt", "cancel early");
  assert.equal((await s.run("cancel", first.task_id)).status, "cancelled");
  assert.equal(s.turn(first.task_id).status, "cancelled");
});

test("events and summary do not record credentials; raw log is kept intact and permission-protected", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_API_TOKEN = "canary-private-value";
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: 'BATON_RESULT\nsummary: {"token":"unknown-canary"} Bearer bearer-canary canary-private-value\nBATON_END' } })}\n`,
  );
  const first = await s.run("start", "--target", "codex", "--prompt", "token=prompt-canary");
  const done = await s.until(first.task_id);
  const events = fs.readFileSync(path.join(s.dir(first.task_id), "events.jsonl"), "utf8");
  for (const secret of [
    "unknown-canary",
    "bearer-canary",
    "canary-private-value",
    "prompt-canary",
  ]) {
    assert.ok(!events.includes(secret), `events contain test credential ${secret}`);
    assert.ok(!done.summary?.includes(secret));
  }
  const raw = fs.readFileSync(path.join(s.dir(first.task_id), "raw/1.stdout.log"), "utf8");
  assert.match(raw, /canary-private-value/);
  assert.equal(s.turn(first.task_id).prompt, "token=prompt-canary");
});

test("success is still determined from stream messages when the last-message file is not produced", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_REMOVE_LAST = "1";
  const first = await s.run("start", "--target", "codex", "--prompt", "fallback");
  assert.equal((await s.until(first.task_id)).status, "success");
});

test("when supervisor cannot start, meta and the current turn record are both failed", async (t) => {
  const s = sandbox(t);
  const source = path.join(s.home, "src");
  fs.cpSync(path.resolve(import.meta.dirname, "../../src"), source, { recursive: true });
  fs.copyFileSync(
    path.resolve(import.meta.dirname, "../../package.json"),
    path.join(s.home, "package.json"),
  );
  fs.unlinkSync(path.join(source, "cli.ts"));
  // The copied src still resolves its runtime dependencies (picomatch) through the repo's node_modules.
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../../node_modules"),
    path.join(s.home, "node_modules"),
  );
  const driver = `import { start } from ${JSON.stringify(pathToFileURL(path.join(source, "core", "tasks.ts")).href)}; console.log(JSON.stringify(await start({ target: "codex", prompt: "unavailable", cwd: process.cwd() })));`;
  const result = await exec(process.execPath, ["--input-type=module", "-e", driver], {
    cwd: s.cwd,
    env: s.env,
  });
  const meta = JSON.parse(result.stdout) as TaskMeta;
  assert.equal(meta.status, "failed");
  assert.equal(s.turn(meta.task_id).status, "failed");
  assert.equal(s.events(meta.task_id).at(-1)?.type, "turn_ended");
});

test("when supervisor pid exists but heartbeat expired, kill the writer first, then recover the orphaned terminal state", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_HANG = "1";
  const first = await s.run("start", "--target", "codex", "--prompt", "stalled");
  const meta = await s.until(first.task_id, (m) => !!m.session_id);
  // Freezing keeps the supervisor from rewriting meta.json; Windows cannot freeze, but a hung worker emits nothing until the next 10s heartbeat, which is long enough.
  if (process.platform !== "win32") process.kill(meta.supervisor_pid!, "SIGSTOP");
  fs.writeFileSync(
    path.join(s.dir(first.task_id), "meta.json"),
    JSON.stringify({ ...meta, heartbeat_at: new Date(Date.now() - 31_000).toISOString() }),
  );
  const recovered = await s.run("status", first.task_id);
  assert.equal(recovered.liveness, "orphaned");
  assert.equal(recovered.status, "failed");
  await assertProcessGone(meta.supervisor_pid!);
  await assertProcessGone(meta.child_pid!);
});

test("a supervisor that is slow to start (busy machine) is not killed; start still returns running", async (t) => {
  const s = sandbox(t);
  s.env.BATON_TEST_SUPERVISE_START = "1500"; // past the old 750ms readiness deadline
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  assert.equal(started.status, "running");
  assert.equal((await s.until(started.task_id)).status, "success");
});

test("a supervisor that exits before it is ready fails start at once, not at the readiness cap", async (t) => {
  const s = sandbox(t);
  s.env.BATON_TEST_SUPERVISE_START = "exit";
  const begin = performance.now();
  await assert.rejects(
    s.run("start", "--target", "codex", "--prompt", "hi"),
    (err: { stdout: string }) => {
      assert.match(JSON.parse(err.stdout).summary, /supervisor exited before it was ready/);
      return true;
    },
  );
  assert.ok(performance.now() - begin < 5000);
});

test("startup failures classify model_unavailable and pre_work_failed with hints while preserving quota/auth precedence", async (t) => {
  const s = sandbox(t);
  // Codex turn 1 succeeds, turn 2 fails immediately with #116 model-unsupported error.
  const first = await s.run("start", "--target", "codex", "--prompt", "turn 1");
  await s.until(first.task_id);
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({
        type: "error",
        message: "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata.",
      }),
      JSON.stringify({
        type: "turn.failed",
        error: {
          message:
            "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
        },
      }),
    ].join("\n") + "\n",
  );
  s.env.FAKE_EXIT = "1";
  await s.run("reply", first.task_id, "--prompt", "turn 2");
  const modelErr = await s.until(first.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(modelErr.status, "failed");
  assert.equal(modelErr.failure_reason, "model_unavailable");
  assert.match(modelErr.hint ?? "", /reply --model/i);

  // Turn 1 model_unavailable without a session_id suggests starting a new task, not reply.
  fs.writeFileSync(
    s.fixture,
    JSON.stringify({
      type: "turn.failed",
      error: {
        message:
          "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
      },
    }) + "\n",
  );
  const noSessModel = await s.run("start", "--target", "codex", "--prompt", "turn 1 bad model");
  const noSessDone = await s.until(noSessModel.task_id);
  assert.equal(noSessDone.status, "failed");
  assert.equal(noSessDone.session_id, null);
  assert.equal(noSessDone.failure_reason, "model_unavailable");
  assert.match(noSessDone.hint ?? "", /start a new task/i);
  assert.doesNotMatch(noSessDone.hint ?? "", /reply/i);

  // Unrelated "model ... not found" file/config errors must not false-positive as model_unavailable.
  fs.writeFileSync(
    s.fixture,
    JSON.stringify({
      type: "turn.failed",
      error: { message: "model configuration file not found" },
    }) + "\n",
  );
  const fpTask = await s.run("start", "--target", "codex", "--prompt", "fp");
  const fpDone = await s.until(fpTask.task_id);
  assert.equal(fpDone.status, "failed");
  assert.equal(fpDone.failure_reason, undefined);

  // Quota takes precedence over model_unavailable when both appear.
  s.env.FAKE_EXIT = "1";
  fs.writeFileSync(
    s.fixture,
    JSON.stringify({
      type: "turn.failed",
      error: { message: "Usage limit reached; model not supported" },
    }) + "\n",
  );
  const quotaTask = await s.run("start", "--target", "codex", "--prompt", "quota");
  const quotaDone = await s.until(quotaTask.task_id);
  assert.equal(quotaDone.status, "quota_exceeded");
  assert.equal(quotaDone.failure_reason, undefined);
  assert.match(quotaDone.hint ?? "", /quota/i);

  // Auth takes precedence over model_unavailable.
  fs.writeFileSync(
    s.fixture,
    JSON.stringify({ type: "turn.failed", error: { message: "Please log in; unknown model" } }) +
      "\n",
  );
  const authTask = await s.run("start", "--target", "codex", "--prompt", "auth");
  const authDone = await s.until(authTask.task_id);
  assert.equal(authDone.status, "not_authenticated");
  assert.equal(authDone.failure_reason, undefined);
  assert.match(authDone.hint ?? "", /log in to codex/i);

  // Reply turn with 0 tool calls & 0 git changes and generic error -> pre_work_failed.
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "thread.started", thread_id: "thread-prework" })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
  );
  const pre = await s.run("start", "--target", "codex", "--prompt", "turn 1");
  await s.until(pre.task_id);
  s.env.FAKE_EXIT = "1";
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "turn.failed", error: { message: "temporary gateway hiccup" } })}\n`,
  );
  await s.run("reply", pre.task_id, "--prompt", "turn 2");
  const preDone = await s.until(pre.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(preDone.status, "failed");
  assert.equal(preDone.failure_reason, "pre_work_failed");
  assert.match(preDone.hint ?? "", /reply/i);

  // Reply turn that already executed a tool call before failing -> NOT pre_work_failed.
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "thread.started", thread_id: "thread-worked" })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
  );
  const worked = await s.run("start", "--target", "codex", "--prompt", "turn 1");
  await s.until(worked.task_id);
  s.env.FAKE_EXIT = "1";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({
        type: "item.started",
        item: { id: "i1", type: "command_execution", command: "echo hi" },
      }),
      JSON.stringify({ type: "turn.failed", error: { message: "mid-turn crash" } }),
    ].join("\n") + "\n",
  );
  await s.run("reply", worked.task_id, "--prompt", "turn 2");
  const workedDone = await s.until(worked.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(workedDone.status, "failed");
  assert.equal(workedDone.failure_reason, undefined);
});

test("each turn records effective model with source priority stream > arg > config without mutating meta.model", async (t) => {
  const s = sandbox(t);
  const codexHome = path.join(s.home, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-6.2-sol"\n');
  s.env.CODEX_HOME = codexHome;

  // Codex without --model -> config
  const cfgTask = await s.run("start", "--target", "codex", "--prompt", "hi");
  const cfgDone = await s.until(cfgTask.task_id);
  assert.equal(cfgDone.model, undefined);
  assert.equal(s.turn(cfgTask.task_id, 1).model, "gpt-6.2-sol");
  assert.equal(s.turn(cfgTask.task_id, 1).model_source, "config");

  // Codex with --model -> arg beats config
  const argTask = await s.run(
    "start",
    "--target",
    "codex",
    "--prompt",
    "hi",
    "--model",
    "gpt-6.2-astra",
  );
  await s.until(argTask.task_id);
  assert.equal(s.meta(argTask.task_id).model, "gpt-6.2-astra");
  assert.equal(s.turn(argTask.task_id, 1).model, "gpt-6.2-astra");
  assert.equal(s.turn(argTask.task_id, 1).model_source, "arg");

  // Claude with stream init model -> stream beats arg and does not mutate meta.model
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-s1",
        model: "claude-opus-5-5",
      }),
      JSON.stringify({
        type: "assistant",
        message: { model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }),
    ].join("\n") + "\n",
  );
  const streamTask = await s.run("start", "--target", "claude", "--prompt", "hi");
  await s.until(streamTask.task_id);
  assert.equal(s.meta(streamTask.task_id).model, undefined);
  assert.equal(s.turn(streamTask.task_id, 1).model, "claude-opus-5-5");
  assert.equal(s.turn(streamTask.task_id, 1).model_source, "stream");
});

test("reply resumes model_unavailable (with --model) and pre_work_failed, while rejecting post-work failures (#116)", async (t) => {
  const s = sandbox(t);
  const codexHome = path.join(s.home, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-6.2-sol"\n');
  s.env.CODEX_HOME = codexHome;

  // Turn 1 succeeds with config model.
  const first = await s.run("start", "--target", "codex", "--prompt", "turn 1");
  await s.until(first.task_id);
  const view1 = await s.run("status", first.task_id);
  assert.equal(view1.model, undefined);
  assert.equal(view1.effective_model, "gpt-6.2-sol");
  assert.equal(view1.effective_model_source, "config");

  // Turn 2 fails immediately with #116 model unsupported.
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ type: "error", message: "Model metadata for `gpt-6.2-sol` not found." }),
      JSON.stringify({
        type: "turn.failed",
        error: {
          message:
            "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
        },
      }),
    ].join("\n") + "\n",
  );
  s.env.FAKE_EXIT = "1";
  await s.run("reply", first.task_id, "--prompt", "turn 2");
  const done2 = await s.until(first.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(done2.status, "failed");
  assert.equal(done2.failure_reason, "model_unavailable");
  assert.match(done2.hint ?? "", /reply --model/i);

  // Turn 3 resumes the same session with --model override and succeeds.
  const argsFile = path.join(s.home, "args.txt");
  s.env.FAKE_ARGS_FILE = argsFile;
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(s.fixture, `${JSON.stringify({ type: "turn.completed" })}\n`);
  await s.run("reply", first.task_id, "--prompt", "turn 3", "--model", "gpt-6.2-astra");
  await s.until(first.task_id, (m) => m.turn === 3 && m.status !== "running");
  const done3 = await s.run("status", first.task_id);
  assert.equal(done3.status, "success");
  assert.equal(done3.failure_reason, undefined);
  assert.equal(done3.hint, undefined);
  assert.equal(done3.model, "gpt-6.2-astra");
  assert.equal(done3.effective_model, "gpt-6.2-astra");
  assert.equal(done3.effective_model_source, "arg");
  const argv = fs.readFileSync(argsFile, "utf8").trimEnd().split("\n");
  assert.deepEqual(argv.slice(0, 2), ["exec", "resume"]);
  assert.equal(argv[argv.indexOf("-m") + 1], "gpt-6.2-astra");

  // Turn 4 fails before any tool call with generic error -> pre_work_failed -> turn 5 resumes.
  s.env.FAKE_EXIT = "1";
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "turn.failed", error: { message: "transient error" } })}\n`,
  );
  await s.run("reply", first.task_id, "--prompt", "turn 4");
  const done4 = await s.until(first.task_id, (m) => m.turn === 4 && m.status !== "running");
  assert.equal(done4.failure_reason, "pre_work_failed");
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(s.fixture, `${JSON.stringify({ type: "turn.completed" })}\n`);
  await s.run("reply", first.task_id, "--prompt", "turn 5");
  const done5 = await s.until(first.task_id, (m) => m.turn === 5 && m.status !== "running");
  assert.equal(done5.status, "success");
  assert.equal(done5.failure_reason, undefined);
  assert.equal(done5.hint, undefined);

  // Turn 6 runs a tool call then fails -> ordinary terminal failed, reply rejected.
  s.env.FAKE_EXIT = "1";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({
        type: "item.started",
        item: { id: "i1", type: "command_execution", command: "echo hi" },
      }),
      JSON.stringify({ type: "turn.failed", error: { message: "post-work crash" } }),
    ].join("\n") + "\n",
  );
  await s.run("reply", first.task_id, "--prompt", "turn 6");
  const done6 = await s.until(first.task_id, (m) => m.turn === 6 && m.status !== "running");
  assert.equal(done6.status, "failed");
  assert.equal(done6.failure_reason, undefined);
  await assert.rejects(
    s.run("reply", first.task_id, "--prompt", "turn 7"),
    (err: { stdout: string }) => {
      assert.equal(JSON.parse(err.stdout).summary, "Cannot continue a task in status failed.");
      return true;
    },
  );
});

test("parseQuotaResetAt converts relative reset durations into ISO timestamps", () => {
  const base = Date.parse("2026-12-02T10:00:00.000Z");
  assert.equal(
    parseQuotaResetAt("Individual quota reached. Resets in 2h56m52s.", base),
    "2026-12-02T12:56:52.000Z",
  );
  assert.equal(parseQuotaResetAt("Resets in 1d 30m", base), "2026-12-03T10:30:00.000Z");
  assert.equal(parseQuotaResetAt("No reset time here", base), undefined);
  assert.equal(parseQuotaResetAt("Resets in 0s", base), undefined);
});

test("agy exit 0 with AGY_ERROR 429 RESOURCE_EXHAUSTED is marked quota_exceeded with reset timestamp", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  fakeBin(
    bin,
    "agy",
    `
    import fs from "node:fs";
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.stderr.write(process.env.FAKE_STDERR || "");
    process.exitCode = Number(process.env.FAKE_EXIT || "0");
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ event: "init", conversation_id: "agy-conv-429" })}\n`,
  );
  s.env.FAKE_STDERR = [
    "error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h56m52s. (response may be truncated)",
    `AGY_ERROR: ${JSON.stringify({
      short_error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h56m52s.",
      status: "RESOURCE_EXHAUSTED",
      error_code: 429,
      code_kind: "http",
      retryable: true,
    })}`,
  ].join("\n");
  s.env.FAKE_EXIT = "0";

  const beforeMs = Date.now();
  const started = await s.run("start", "--target", "agy", "--prompt", "work");
  const waited = await s.run("wait", started.task_id, "--until-done");
  const inspected = await s.run("status", started.task_id);
  assert.equal(waited.status, "quota_exceeded");
  assert.equal(inspected.status, "quota_exceeded");
  assert.match(inspected.summary ?? "", /RESOURCE_EXHAUSTED/);
  assert.ok(inspected.quota_resets_at, "quota_resets_at should be recorded");
  const deltaMs = Date.parse(inspected.quota_resets_at) - beforeMs;
  const expectedMs = (2 * 3600 + 56 * 60 + 52) * 1000;
  assert.ok(deltaMs >= expectedMs - 5000 && deltaMs <= expectedMs + 30_000);
  assert.match(inspected.hint ?? "", new RegExp(inspected.quota_resets_at));

  await assert.rejects(s.run("result", started.task_id), (err: { stdout: string }) => {
    const body = JSON.parse(err.stdout);
    assert.match(body.summary, /ended with status quota_exceeded/);
    return true;
  });

  // Reply after quota resets clears quota_resets_at and completes normally, even if the message mentions quota.
  s.env.FAKE_STDERR = "";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-429" }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Fixed quota exceeded handling." },
      }),
    ].join("\n") + "\n",
  );
  await s.run("reply", started.task_id, "--prompt", "continue");
  const done2 = await s.until(started.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(done2.status, "success");
  assert.equal(done2.quota_resets_at, undefined);
});

test("agy model_unavailable hints agy models and reply --effort switches to xhigh or clears to default", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  const argsFile = path.join(s.home, "agy-args.txt");
  fakeBin(
    bin,
    "agy",
    `
    import fs from "node:fs";
    if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, process.argv.slice(2).join("\\n") + "\\n");
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.stderr.write(process.env.FAKE_STDERR || "");
    process.exitCode = Number(process.env.FAKE_EXIT || "0");
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  s.env.FAKE_ARGS_FILE = argsFile;

  // Invalid model -> model_unavailable with agy models hint.
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        error: 'invalid model selection (--model "carbon"): model carbon is not recognized',
      },
    })}\n`,
  );
  s.env.FAKE_EXIT = "1";
  const bad = await s.run("start", "--target", "agy", "--model", "carbon", "--prompt", "hi");
  const badDone = await s.until(bad.task_id);
  assert.equal(badDone.status, "failed");
  assert.equal(badDone.failure_reason, "model_unavailable");
  assert.match(badDone.hint ?? "", /agy models/);

  // Turn 1: medium -> Turn 2: reply --effort xhigh -> Turn 3: reply --effort "" (cleared).
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-effort" }),
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }),
    ].join("\n") + "\n",
  );
  const started = await s.run("start", "--target", "agy", "--effort", "medium", "--prompt", "t1");
  const t1 = await s.until(started.task_id);
  assert.equal(t1.status, "success");
  assert.equal(t1.reasoning_effort, "medium");

  await s.run("reply", started.task_id, "--prompt", "t2", "--effort", "xhigh");
  const t2 = await s.until(started.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(t2.status, "success");
  assert.equal(t2.reasoning_effort, "xhigh");
  const argv2 = fs.readFileSync(argsFile, "utf8").trimEnd().split("\n");
  assert.equal(argv2[argv2.indexOf("--effort") + 1], "xhigh");

  await s.run("reply", started.task_id, "--prompt", "t3", "--effort", "");
  const t3 = await s.until(started.task_id, (m) => m.turn === 3 && m.status !== "running");
  assert.equal(t3.status, "success");
  assert.equal(t3.reasoning_effort, undefined);
  const argv3 = fs.readFileSync(argsFile, "utf8").trimEnd().split("\n");
  assert.ok(!argv3.includes("--effort"), `unexpected --effort in ${argv3.join(" ")}`);
});

test("agy exit 0 with non-429 AGY_ERROR (400 FAILED_PRECONDITION) is failed with short_error and consistent result (issue #136)", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  fakeBin(
    bin,
    "agy",
    `
    import fs from "node:fs";
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.stderr.write(process.env.FAKE_STDERR || "");
    process.exitCode = Number(process.env.FAKE_EXIT || "0");
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-400" }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "tool",
          state: "ACTIVE",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "src/dockerfile-problems.ts" } },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          finished_reason: "error",
          error: "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
        },
      }),
    ].join("\n") + "\n",
  );
  s.env.FAKE_STDERR = [
    "error: FAILED_PRECONDITION (code 400): User location is not supported for the API use. (response may be truncated)",
    `AGY_ERROR: ${JSON.stringify({
      short_error:
        "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
      status: "INVALID_ARGUMENT",
      error_code: 400,
      code_kind: "http",
      retryable: false,
    })}`,
  ].join("\n");
  s.env.FAKE_EXIT = "0";

  const started = await s.run("start", "--target", "agy", "--prompt", "build docker");
  const waited = await s.run("wait", started.task_id, "--until-done");
  const inspected = await s.run("status", started.task_id);
  const listed = (await s.run("ls", "--all")) as { tasks: { task_id: string; status: string }[] };
  const row = listed.tasks.find((item) => item.task_id === started.task_id);

  assert.equal(waited.status, "failed");
  assert.equal(inspected.status, "failed");
  assert.equal(row?.status, "failed");
  assert.equal(
    inspected.summary,
    "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
  );
  assert.doesNotMatch(inspected.summary ?? "", /step_update|conversation_id/);
  assert.equal(inspected.retryable, false);
  assert.match(inspected.hint ?? "", /not retryable/i);

  await assert.rejects(s.run("result", started.task_id), (err: { stdout: string }) => {
    const body = JSON.parse(err.stdout);
    assert.match(body.summary, /ended with status failed/);
    return true;
  });

  // Non-retryable post-work failure cannot be resumed blindly.
  await assert.rejects(
    s.run("reply", started.task_id, "--prompt", "retry"),
    (err: { stdout: string }) => {
      assert.equal(JSON.parse(err.stdout).summary, "Cannot continue a task in status failed.");
      return true;
    },
  );
});

test("agy exit 0 with retryable 503 AGY_ERROR records retryable=true and reply resumes and clears it (issue #136)", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  fakeBin(
    bin,
    "agy",
    `
    import fs from "node:fs";
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.stderr.write(process.env.FAKE_STDERR || "");
    process.exitCode = Number(process.env.FAKE_EXIT || "0");
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-503" }),
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", finished_reason: "error", error: "upstream unavailable" },
      }),
    ].join("\n") + "\n",
  );
  s.env.FAKE_STDERR = `AGY_ERROR: ${JSON.stringify({
    short_error: "UNAVAILABLE (code 503): Service temporarily unavailable.",
    status: "UNAVAILABLE",
    error_code: 503,
    retryable: true,
  })}\n`;
  s.env.FAKE_EXIT = "0";

  const started = await s.run("start", "--target", "agy", "--prompt", "work");
  const done1 = await s.until(started.task_id);
  assert.equal(done1.status, "failed");
  assert.equal(done1.retryable, true);
  assert.equal(done1.summary, "UNAVAILABLE (code 503): Service temporarily unavailable.");
  assert.match(done1.hint ?? "", /reply/i);

  // Resume with reply clears retryable and succeeds.
  s.env.FAKE_STDERR = "";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-503" }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Recovered and finished." },
      }),
    ].join("\n") + "\n",
  );
  await s.run("reply", started.task_id, "--prompt", "continue");
  const done2 = await s.until(started.task_id, (m) => m.turn === 2 && m.status !== "running");
  assert.equal(done2.status, "success");
  assert.equal(done2.retryable, undefined);
});

test("codex mid-turn non-terminal error warning followed by normal completion stays success", async (t) => {
  const s = sandbox(t);
  s.env.FAKE_EXIT = "0";
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-warn-ok" }),
      JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "error", message: "Transient warning" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "BATON_RESULT\nsummary: all good\nBATON_END" },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n") + "\n",
  );
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  const done = await s.until(started.task_id);
  assert.equal(done.status, "success");
  assert.equal(done.summary, "all good");
});

test("stream-json exit 0 without final message never dumps raw event stream into summary (issue #136)", async (t) => {
  const s = sandbox(t);
  const bin = path.join(s.home, "bin");
  fakeBin(
    bin,
    "agy",
    `
    import fs from "node:fs";
    process.stdout.write(fs.readFileSync(process.env.FAKE_FIXTURE));
    process.exitCode = 0;
  `,
  );
  s.env.PATH = [bin, s.env.PATH].join(path.delimiter);
  fs.writeFileSync(
    s.fixture,
    [
      JSON.stringify({ event: "init", conversation_id: "agy-conv-empty" }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "tool",
          state: "ACTIVE",
          tool_name: "read_file",
          tool_info: { parameters: { Path: "secret-layout.ts" } },
        },
      }),
    ].join("\n") + "\n",
  );
  const started = await s.run("start", "--target", "agy", "--prompt", "hi");
  const done = await s.until(started.task_id);
  assert.equal(done.status, "success");
  assert.doesNotMatch(done.summary ?? "", /step_update|conversation_id|secret-layout/);
  assert.match(done.summary ?? "", /without a final message/i);
});
