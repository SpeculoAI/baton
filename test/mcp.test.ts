import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { adapters } from "#src/adapters/index";
import { createServer } from "#src/mcp";
import type { TaskMeta } from "#src/types";
import { cli, fakeBin, sandbox } from "#test/helpers";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

function gitInit(cwd: string) {
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "t");
  git(cwd, "config", "core.hooksPath", ".githooks");
  fs.writeFileSync(path.join(cwd, "keep.txt"), "keep\n");
  git(cwd, "add", "keep.txt");
  git(cwd, "commit", "-qm", "init");
}

async function connect(env: NodeJS.ProcessEnv): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      env: env as Record<string, string>,
    }),
  );
  return client;
}

type McpResponse = {
  task_id: string;
  status: string;
  turn: number;
  summary: string;
  warning: string;
  diff: string;
  final_message: string;
  commit: string;
  branch: string;
  removed: boolean;
  allow_dirty: boolean;
  model: string;
  model_argv: string;
  effective_model: string;
  effective_model_source: string;
  files: string[];
  agents: Array<{ id: string; installed: boolean }>;
  tasks: Array<{ task_id: string }>;
  dirty_paths: string[];
  worktree: NonNullable<TaskMeta["worktree"]>;
  check: { status?: string; exit_code?: number };
  rules: { mode?: string; found?: string[]; unseen?: string[] };
  scope: string[];
  scope_on_violation: string;
  check_command: string;
};

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<McpResponse> {
  const result = await client.callTool({ name, arguments: args });
  return JSON.parse((result.content as { text: string }[])[0].text) as McpResponse;
}

test("MCP thin shell: tool list, dispatch, bounded wait, reply, list, cancel; all state lives on disk", async (t) => {
  const s = sandbox(t);
  let client = await connect(s.env);
  t.after(() => client.close());
  const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "delegate_task",
    "list_agents",
    "task_apply",
    "task_cancel",
    "task_diff",
    "task_list",
    "task_reply",
    "task_result",
    "task_status",
    "task_wait",
  ]);
  assert.ok(
    (await call(client, "list_agents")).agents.some((a) => a.id === "codex" && a.installed),
  );

  const started = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
  });
  assert.equal(started.status, "running");
  // After an MCP restart the same task is still readable: the MCP process keeps no task state.
  await client.close();
  client = await connect(s.env);
  const done = await call(client, "task_wait", { task_ids: [started.task_id], wait_seconds: 10 });
  assert.equal(done.status, "success");
  assert.equal((await call(client, "task_status", { task_id: started.task_id })).status, "success");
  const final = await call(client, "task_result", { task_id: started.task_id });
  assert.deepEqual(final, {
    task_id: started.task_id,
    turn: 1,
    status: "success",
    final_message: "BATON_RESULT\nsummary: ok\nBATON_END",
  });

  const again = await call(client, "task_reply", {
    task_id: started.task_id,
    prompt: "more",
    as: "human",
  });
  assert.equal(again.status, "running");
  assert.equal(
    (await call(client, "task_wait", { task_ids: [started.task_id], wait_seconds: 10 })).turn,
    2,
  );
  assert.ok(
    (await call(client, "task_list", { all: true })).tasks.some(
      (task) => task.task_id === started.task_id,
    ),
  );

  s.env.FAKE_HANG = "1";
  await client.close();
  client = await connect(s.env);
  const slow = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "slow",
    cwd: s.cwd,
  });
  const begin = performance.now();
  assert.equal(
    (await call(client, "task_wait", { task_ids: [slow.task_id], wait_seconds: 1 })).status,
    "running",
  );
  assert.ok(performance.now() - begin < 3000);
  assert.equal((await call(client, "task_cancel", { task_id: slow.task_id })).status, "cancelled");

  const bad = await call(client, "task_status", { task_id: "../x" });
  assert.equal(bad.status, "failed");
});

test("MCP task_reply advertises and accepts Focus paths and excerpts", async (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.cwd, "note.txt"), "first line\nsecond line\n");
  const client = await connect(s.env);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const replyFiles = tools.find(({ name }) => name === "task_reply")?.inputSchema.properties?.files;
  const delegateFiles = tools.find(({ name }) => name === "delegate_task")?.inputSchema.properties
    ?.files;
  assert.ok(replyFiles);
  assert.deepEqual(replyFiles, delegateFiles);

  const { task_id } = await call(client, "delegate_task", {
    target_agent: "codex",
    cwd: s.cwd,
    prompt: "start",
  });
  assert.equal((await s.until(task_id)).status, "success");
  const reply = await call(client, "task_reply", {
    task_id,
    prompt: "next",
    files: ["focus.txt", "note.txt:2"],
  });
  assert.equal(reply.status, "running");
  assert.equal((await s.until(task_id)).status, "success");
  const turn = s.turn(task_id, 2);
  assert.deepEqual(turn.files, ["focus.txt"]);
  assert.deepEqual(turn.excerpts, ["note.txt:2"]);
  assert.match(
    turn.prompt,
    /^next\n\nCode excerpts [^\n]+\n\nnote\.txt:2-2\n```\nsecond line\n```$/,
  );
});

test("MCP delegate_task accepts rules=check and surfaces meta.rules", async (t) => {
  const s = sandbox(t);
  const client = await connect(s.env);
  t.after(() => client.close());
  fs.writeFileSync(path.join(s.cwd, ".cursorrules"), "# rules\n");
  const started = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    rules: "check",
  });
  assert.equal(started.status, "running");
  await call(client, "task_wait", { task_ids: [started.task_id], wait_seconds: 10 });
  const view = await call(client, "task_status", { task_id: started.task_id });
  assert.equal(view.rules?.mode, "check");
  assert.deepEqual(view.rules?.unseen, [".cursorrules"]);
});

test("MCP delegate_task: dirty_worktree / allow_dirty / isolate", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "dirty\n");
  fs.writeFileSync(path.join(s.cwd, "pnpm-workspace.yaml"), "packages: []\n");
  const client = await connect(s.env);
  t.after(() => client.close());

  const blocked = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
  });
  assert.equal(blocked.status, "dirty_worktree");
  assert.ok(blocked.dirty_paths.includes("keep.txt"));

  const allowed = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    allow_dirty: true,
  });
  assert.equal(allowed.status, "running");
  assert.equal(allowed.allow_dirty, true);
  assert.equal("warning" in allowed, false);
  await call(client, "task_wait", { task_ids: [allowed.task_id], wait_seconds: 10 });

  const isolated = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    isolate: true,
  });
  assert.equal(isolated.status, "running");
  assert.equal(isolated.warning, undefined);
  assert.equal(isolated.worktree?.provider, "git");
  assert.ok(isolated.worktree?.path);
  assert.match(isolated.worktree.branch, /^baton\/task-/);
  await call(client, "task_wait", { task_ids: [isolated.task_id], wait_seconds: 10 });
});

test("MCP delegate_task check: failing command ends as check_failed with the check result", async (t) => {
  const s = sandbox(t);
  const client = await connect(s.env);
  t.after(() => client.close());
  const started = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    check: "exit 4",
  });
  assert.equal(started.check_command, "exit 4");
  const done = await call(client, "task_wait", { task_ids: [started.task_id], wait_seconds: 10 });
  assert.equal(done.status, "check_failed");
  assert.equal(done.check?.exit_code, 4);
});

test("MCP task_reply updates scope, policy, and check", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const client = await connect(s.env);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const schema = tools.find(({ name }) => name === "task_reply")?.inputSchema;
  for (const [key, type] of [
    ["scope", "array"],
    ["add_scope", "array"],
    ["scope_on_violation", "string"],
    ["check", "string"],
    ["model", "string"],
  ]) {
    assert.equal((schema?.properties?.[key] as { type?: string } | undefined)?.type, type);
    assert.ok(!schema?.required?.includes(key));
  }

  const { task_id } = await call(client, "delegate_task", {
    target_agent: "codex",
    cwd: s.cwd,
    prompt: "hi",
    scope: ["keep.txt"],
    check: "exit 0",
  });
  assert.equal((await s.until(task_id)).status, "success");
  const again = await call(client, "task_reply", {
    task_id,
    prompt: "next",
    scope: ["next.txt"],
    scope_on_violation: "fail",
    check: "exit 4",
    model: "gpt-6.2-astra",
  });
  assert.deepEqual(again.scope, ["next.txt"]);
  assert.equal(again.scope_on_violation, "fail");
  assert.equal(again.check_command, "exit 4");
  assert.equal(again.model, "gpt-6.2-astra");
  assert.equal(again.model_argv, "gpt-6.2-astra");
  assert.match(s.turn(task_id, 2).prompt, /^\[Baton scope\][^\n]*: next\.txt\n\nnext$/);
  const done = await call(client, "task_wait", { task_ids: [task_id], wait_seconds: 10 });
  assert.equal(done.status, "check_failed");
  assert.equal(done.check?.exit_code, 4);
  assert.equal(done.effective_model, "gpt-6.2-astra");
  assert.equal(done.effective_model_source, "arg");
});

test("MCP task_reply 追加范围时保留原基线，且拒绝同时替换范围", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const client = await connect(s.env);
  t.after(() => client.close());
  const { task_id } = await call(client, "delegate_task", {
    target_agent: "codex",
    cwd: s.cwd,
    prompt: "hi",
    scope: ["keep.txt"],
  });
  const first = await s.until(task_id);
  assert.equal(first.status, "success");
  assert.ok(first.scope_baseline?.head);
  git(s.cwd, "commit", "--allow-empty", "-qm", "move HEAD");

  const rejected = await call(client, "task_reply", {
    task_id,
    prompt: "conflicting scope",
    scope: ["replace.txt"],
    add_scope: ["extra/**"],
  });
  assert.equal(rejected.status, "failed");
  assert.match(rejected.summary, /--scope and --add-scope cannot be used together/);
  assert.equal(s.meta(task_id).turn, first.turn);

  const expanded = await call(client, "task_reply", {
    task_id,
    prompt: "expand scope",
    add_scope: ["extra/**"],
  });
  assert.deepEqual(expanded.scope, ["keep.txt", "extra/**"]);
  const done = await s.until(task_id);
  assert.equal(done.status, "success");
  assert.deepEqual(done.scope, ["keep.txt", "extra/**"]);
  assert.deepEqual(done.scope_baseline, first.scope_baseline);
  assert.deepEqual(s.turn(task_id, 2).scope_added, ["extra/**"]);
});

test("MCP task_diff / task_apply match the CLI for an --isolate task", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, ".gitignore"), ".worktrees/\n.githooks/\n");
  git(s.cwd, "add", ".gitignore");
  git(s.cwd, "commit", "-qm", "ignore");
  s.env.MCP_TEST_REVIEW = "pending";
  const client = await connect(s.env);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const schema = tools.find(({ name }) => name === "task_apply")?.inputSchema;
  for (const [key, type] of [
    ["trailers", "array"],
    ["env", "object"],
  ]) {
    assert.equal((schema?.properties?.[key] as { type?: string } | undefined)?.type, type);
    assert.ok(!schema?.required?.includes(key));
  }
  const started = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    isolate: true,
  });
  await call(client, "task_wait", { task_ids: [started.task_id], wait_seconds: 10 });
  fs.writeFileSync(path.join(started.worktree.path, "keep.txt"), "keep\nworker\n");
  const patch = await call(client, "task_diff", { task_id: started.task_id });
  assert.equal(patch.task_id, started.task_id);
  assert.match(patch.diff, /\+worker/);
  const stat = await call(client, "task_diff", { task_id: started.task_id, stat: true });
  assert.match(stat.diff, /keep\.txt \| 1 \+/);
  const viaCli = execFileSync(process.execPath, [cli, "diff", started.task_id], {
    cwd: s.cwd,
    env: s.env,
    encoding: "utf8",
  });
  assert.equal(patch.diff, viaCli);

  fakeBin(
    path.join(s.cwd, ".githooks"),
    "commit-msg",
    String.raw`
    import { appendFileSync } from "node:fs";
    if (process.env.MCP_TEST_REVIEW !== "approved") process.exit(1);
    appendFileSync(process.argv[2], "Hook-Checked: yes\n");
  `,
  );
  const head = git(s.cwd, "rev-parse", "HEAD");
  const status = git(s.cwd, "status", "--porcelain");
  const worktrees = git(s.cwd, "worktree", "list", "--porcelain");
  const blockedValue = "private-mcp-fixture-value";
  for (const key of ["GIT_DIR", "PATH"]) {
    const rejected = await call(client, "task_apply", {
      task_id: started.task_id,
      remove: true,
      env: { [key]: blockedValue },
    });
    assert.equal(rejected.status, "failed");
    assert.ok(rejected.summary.includes(`--env cannot override ${key}`));
    assert.equal(JSON.stringify(rejected).includes(blockedValue), false);
    assert.equal(git(s.cwd, "rev-parse", "HEAD"), head);
    assert.equal(git(s.cwd, "status", "--porcelain"), status);
    assert.equal(git(s.cwd, "worktree", "list", "--porcelain"), worktrees);
  }

  const message = "fix: apply MCP changes\n\nKeep the supplied body.";
  const trailers = ["Reviewed-by: Host", "Tested-by: CI"];
  const applied = await call(client, "task_apply", {
    task_id: started.task_id,
    remove: true,
    message,
    trailers,
    env: { MCP_TEST_REVIEW: "approved" },
  });
  assert.equal(applied.status, "applied", applied.summary);
  assert.deepEqual(applied.files, ["keep.txt"]);
  assert.equal(applied.removed, true);
  assert.equal(fs.readFileSync(path.join(s.cwd, "keep.txt"), "utf8"), "keep\nworker\n");
  const trailerBlock = [
    ...trailers,
    `Baton-Task: ${started.task_id}`,
    "Baton-Target: codex",
    "Hook-Checked: yes",
  ].join("\n");
  assert.equal(git(s.cwd, "log", "-1", "--format=%B").trimEnd(), `${message}\n\n${trailerBlock}`);
  assert.equal(git(s.cwd, "log", "-1", "--format=%(trailers)").trimEnd(), trailerBlock);
  const again = await call(client, "task_apply", { task_id: started.task_id });
  assert.equal(again.status, "failed");
  assert.match(again.summary, /no longer exists/);
});

test("delegate_task target_agent lists exactly the registered adapters", async (t) => {
  const s = sandbox(t);
  const client = await connect(s.env);
  t.after(() => client.close());
  const tool = (await client.listTools()).tools.find((item) => item.name === "delegate_task")!;
  const target = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).target_agent;
  assert.deepEqual([...(target.enum ?? [])].sort(), Object.keys(adapters).sort());
});

test("MCP warns without blocking when package.json version changes on disk (#119)", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "pnpm-workspace.yaml"), "packages: []\n");
  const pkgFile = path.join(s.home, "package.json");
  fs.writeFileSync(pkgFile, JSON.stringify({ version: "0.8.4" }));

  const prevHome = process.env.BATON_HOME;
  const prevPath = process.env.PATH;
  const prevFixture = process.env.FAKE_FIXTURE;
  const prevDelegation = process.env.BATON_DELEGATION;
  process.env.BATON_HOME = s.env.BATON_HOME;
  process.env.PATH = s.env.PATH;
  process.env.FAKE_FIXTURE = s.env.FAKE_FIXTURE;
  process.env.BATON_DELEGATION = s.env.BATON_DELEGATION;
  t.after(() => {
    if (prevHome === undefined) delete process.env.BATON_HOME;
    else process.env.BATON_HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevFixture === undefined) delete process.env.FAKE_FIXTURE;
    else process.env.FAKE_FIXTURE = prevFixture;
    if (prevDelegation === undefined) delete process.env.BATON_DELEGATION;
    else process.env.BATON_DELEGATION = prevDelegation;
  });

  const server = createServer({ packageJsonPath: pkgFile });
  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const before = await call(client, "list_agents");
  assert.equal("warning" in before, false);

  fs.writeFileSync(pkgFile, JSON.stringify({ version: "0.8.5" }));
  const after = await call(client, "list_agents");
  assert.ok(Array.isArray(after.agents));
  assert.match(after.warning ?? "", /0\.8\.4 -> 0\.8\.5/);
  assert.match(after.warning ?? "", /Restart this host session/);

  const isolated = await call(client, "delegate_task", {
    target_agent: "codex",
    prompt: "hi",
    cwd: s.cwd,
    isolate: true,
  });
  assert.equal(isolated.status, "running");
  assert.equal(isolated.warning, after.warning);
  await call(client, "task_wait", { task_ids: [isolated.task_id], wait_seconds: 10 });
});
