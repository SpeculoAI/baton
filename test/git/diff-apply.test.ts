import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { TaskMeta } from "#src/types";
import { cli, exec, fakeBin, sandbox } from "#test/helpers";

type Sandbox = ReturnType<typeof sandbox>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

function initRepo(s: Sandbox) {
  git(s.cwd, "init", "-q");
  git(s.cwd, "config", "user.email", "t@example.com");
  git(s.cwd, "config", "user.name", "t");
  const hooks = path.join(s.home, "empty-hooks");
  fs.mkdirSync(hooks);
  git(s.cwd, "config", "core.hooksPath", hooks);
}

function repo(s: Sandbox) {
  initRepo(s);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "keep\n");
  fs.writeFileSync(path.join(s.cwd, "lines.txt"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
  fs.writeFileSync(path.join(s.cwd, ".gitignore"), "build/\n");
  git(s.cwd, "add", ".");
  git(s.cwd, "commit", "-qm", "init");
}

async function isolatedTask(s: Sandbox, prompt = "hi"): Promise<TaskMeta> {
  s.env.BATON_WORKTREE_PROVIDER = "git";
  const started = await s.run("start", "--target", "codex", "--prompt", prompt, "--isolate");
  return s.until(started.task_id);
}

/** What a worker leaves behind: an edit, a new file, a commit, and an ignored build output. */
function workerChanges(wt: string) {
  fs.writeFileSync(path.join(wt, "committed.txt"), "committed\n");
  git(wt, "add", "committed.txt");
  git(wt, "-c", "user.email=w@example.com", "-c", "user.name=w", "commit", "-qm", "worker commit");
  fs.writeFileSync(path.join(wt, "keep.txt"), "keep\nedited\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "new\n");
  fs.mkdirSync(path.join(wt, "build"));
  fs.writeFileSync(path.join(wt, "build", "out.txt"), "artifact\n");
}

async function text(s: Sandbox, ...args: string[]) {
  return (await exec(process.execPath, [cli, ...args], { cwd: s.cwd, env: s.env })).stdout;
}

function worktreeState(wt: string) {
  return {
    head: git(wt, "rev-parse", "HEAD"),
    status: git(wt, "status", "--porcelain", "--untracked-files=all"),
    index: git(wt, "ls-files", "-s"),
  };
}

test("--isolate records base_sha; diff shows commits, edits and new files, never Baton's files", async (t) => {
  const s = sandbox(t);
  repo(s);
  const head = git(s.cwd, "rev-parse", "HEAD").trim();
  const done = await isolatedTask(s);
  assert.equal(done.worktree?.base_sha, head);
  const wt = done.worktree!.path;
  assert.equal(done.worktree?.provider, "git");
  workerChanges(wt);
  const before = worktreeState(wt);

  const patch = await text(s, "diff", done.task_id);
  assert.match(patch, /diff --git a\/committed\.txt b\/committed\.txt/);
  assert.match(patch, /\+edited/);
  assert.match(patch, /diff --git a\/new\.txt b\/new\.txt/);
  assert.doesNotMatch(patch, /b\/(?:build\/out\.txt|\.gitignore|\.baton-worktree\.json)/);
  const stat = await text(s, "diff", done.task_id, "--stat");
  assert.match(stat, /committed\.txt/);
  assert.match(stat, /keep\.txt/);
  assert.match(stat, /new\.txt/);
  assert.match(stat, /3 files changed/);
  assert.deepEqual(worktreeState(wt), before);
  assert.deepEqual(
    fs.readdirSync(s.dir(done.task_id)).filter((name) => name.endsWith(".index")),
    [],
  );
});

test("diff with no changes is empty; a task without --isolate is refused", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  assert.equal(await text(s, "diff", done.task_id), "");
  const plain = await s.run("start", "--target", "codex", "--prompt", "hi", "--allow-dirty");
  await s.until(plain.task_id);
  await assert.rejects(text(s, "diff", plain.task_id), (error: { stdout?: string }) => {
    assert.match(JSON.parse(error.stdout || "{}").summary, /was not started with --isolate/);
    return true;
  });
});

test("旧任务通过 merge-base 计算改动，忽略旧标记并可清理工作树", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  workerChanges(done.worktree!.path);
  const expected = await text(s, "diff", done.task_id);
  const file = path.join(s.dir(done.task_id), "meta.json");
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as TaskMeta;
  delete meta.worktree!.base_sha;
  delete meta.worktree!.provider;
  meta.worktree!.gitignore_updated = true;
  fs.writeFileSync(path.join(done.worktree!.path, ".baton-worktree.json"), "{}");

  fs.writeFileSync(file, JSON.stringify(meta));
  assert.equal(await text(s, "diff", done.task_id), expected);
  const applied = await s.run<Applied>("apply", done.task_id, "--remove");
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.files, ["committed.txt", "keep.txt", "new.txt"]);
  assert.equal(applied.removed, true);
  assert.equal(fs.existsSync(done.worktree!.path), false);
  assert.equal(branchExists(s.cwd, done.worktree!.branch), false);
});

type Applied = {
  task_id: string;
  status: string;
  repo: string;
  commit?: string;
  files?: string[];
  removed: boolean;
  warning?: string;
};

async function refused(s: Sandbox, ...args: string[]): Promise<string> {
  try {
    await s.run(...args);
  } catch (error) {
    return JSON.parse((error as { stdout?: string }).stdout || "{}").summary;
  }
  throw new Error(`${args.join(" ")} was expected to fail`);
}

/** Everything apply must leave alone when it refuses. */
function sourceState(cwd: string) {
  return {
    head: git(cwd, "rev-parse", "HEAD"),
    status: git(cwd, "status", "--porcelain", "--untracked-files=all"),
    staged: git(cwd, "diff", "--cached"),
    unstaged: git(cwd, "diff"),
  };
}

const branchExists = (cwd: string, branch: string) =>
  git(cwd, "branch", "--list", branch).trim() !== "";

for (const flag of ["--message", "--message-file"]) {
  test(`apply ${flag} preserves the commit body and appends trailers`, async (t) => {
    const s = sandbox(t);
    repo(s);
    git(s.cwd, "config", "commit.cleanup", "strip");
    const done = await isolatedTask(s);
    fs.writeFileSync(path.join(done.worktree!.path, "new.txt"), "new\n");
    const message =
      "fix: use a custom subject\n\nFirst paragraph.\n\n  Second paragraph.\n# Literal message line";
    const file = path.join(s.home, "message.txt");
    fs.writeFileSync(file, `${message}\n\n`);
    assert.match(
      await refused(s, "apply", done.task_id, "--message", message, "--message-file", file),
      /cannot be used together/,
    );
    assert.match(
      await refused(s, "apply", done.task_id, "--message", " \n"),
      /Commit message is empty/,
    );

    const applied = await s.run<Applied>(
      "apply",
      done.task_id,
      flag,
      flag === "--message" ? message : file,
    );
    assert.equal(applied.status, "applied");
    assert.equal(
      git(s.cwd, "log", "-1", "--format=%B").trimEnd(),
      `${message}\n\nBaton-Task: ${done.task_id}\nBaton-Target: codex`,
    );
  });
}

test("apply 将重复传入的 trailer 和 commit-msg hook 写入的 trailer 合成一个区块", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  fs.writeFileSync(path.join(done.worktree!.path, "new.txt"), "new\n");
  const head = git(s.cwd, "rev-parse", "HEAD");
  s.env.TESTS_REMOVAL_APPROVED = "0";
  fakeBin(
    path.join(s.cwd, ".githooks"),
    "commit-msg",
    String.raw`
    import { appendFileSync } from "node:fs";
    if (process.env.TESTS_REMOVAL_APPROVED !== "1") process.exit(1);
    appendFileSync(process.argv[2], "Hook-Checked: yes\n");
  `,
  );
  git(s.cwd, "config", "core.hooksPath", ".githooks");

  const applied = await s.run<Applied>(
    "apply",
    done.task_id,
    "--trailer",
    "Tests-Removal-Approved: yes",
    "--trailer",
    "Reviewed-by: Host",
    "--env",
    "TESTS_REMOVAL_APPROVED=1",
  );
  assert.equal(applied.status, "applied");
  assert.equal(git(s.cwd, "rev-parse", "HEAD^"), head);
  assert.equal(
    git(s.cwd, "log", "-1", "--format=%(trailers)").trimEnd(),
    [
      "Tests-Removal-Approved: yes",
      "Reviewed-by: Host",
      `Baton-Task: ${done.task_id}`,
      "Baton-Target: codex",
      "Hook-Checked: yes",
    ].join("\n"),
  );
});

test("apply 将 --message 末尾已有的 trailer 与 --trailer 合并", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  fs.writeFileSync(path.join(done.worktree!.path, "new.txt"), "new\n");
  const signedOff = "Signed-off-by: Alice <a@example.com>";

  const applied = await s.run<Applied>(
    "apply",
    done.task_id,
    "--message",
    `Subject\n\n${signedOff}`,
    "--trailer",
    "Reviewed-by: Host",
  );
  assert.equal(applied.status, "applied");
  const trailers = [
    signedOff,
    "Reviewed-by: Host",
    `Baton-Task: ${done.task_id}`,
    "Baton-Target: codex",
  ].join("\n");
  assert.equal(git(s.cwd, "log", "-1", "--format=%B").trimEnd(), `Subject\n\n${trailers}`);
  assert.equal(git(s.cwd, "log", "-1", "--format=%(trailers)").trimEnd(), trailers);
});

for (const hook of ["pre-commit", "commit-msg"]) {
  test(`apply --remove 在 ${hook} 拒绝时回滚并保留任务工作树和分支`, async (t) => {
    const s = sandbox(t);
    repo(s);
    const done = await isolatedTask(s);
    const { path: wt, branch } = done.worktree!;
    workerChanges(wt);
    fs.appendFileSync(path.join(s.cwd, "lines.txt"), "local edit\n");
    const scratch = path.join(s.cwd, "scratch.txt");
    fs.writeFileSync(scratch, "local file\n");
    fakeBin(
      path.join(s.cwd, ".githooks"),
      hook,
      `
        if (!process.env.HOOK_POLICY_TOKEN) process.exit(2);
        console.error("policy refused: token=" + process.env.HOOK_POLICY_TOKEN);
        process.exit(1);
      `,
    );
    git(s.cwd, "config", "core.hooksPath", ".githooks");
    const source = sourceState(s.cwd);
    const worktree = worktreeState(wt);

    const error = await refused(
      s,
      "apply",
      done.task_id,
      "--remove",
      "--env",
      "HOOK_POLICY_TOKEN=fixture-value",
    );
    assert.match(error, /git commit failed; .* is unchanged/);
    assert.match(error, /policy refused: token=\[REDACTED\]/);
    assert.doesNotMatch(error, /fixture-value/);
    assert.deepEqual(sourceState(s.cwd), source);
    assert.equal(fs.readFileSync(scratch, "utf8"), "local file\n");
    assert.deepEqual(worktreeState(wt), worktree);
    assert.equal(git(s.cwd, "rev-parse", `refs/heads/${branch}`), worktree.head);
  });
}

test("apply --env 拒绝缺少等号和受限变量，保留源仓库与工作树", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  const { path: wt, branch } = done.worktree!;
  workerChanges(wt);
  const source = sourceState(s.cwd);
  const worktree = worktreeState(wt);

  for (const [entry, expected] of [
    ["fixture-value", /expected KEY=VAL/],
    ["GIT_DIR=fixture-value", /cannot override GIT_DIR/],
    ["PATH=fixture-value", /cannot override PATH/],
  ] as const) {
    await assert.rejects(
      text(s, "apply", done.task_id, "--remove", "--env", entry),
      (error: { stdout: string; stderr: string }) => {
        assert.doesNotMatch(error.stdout + error.stderr, /fixture-value/);
        assert.match(JSON.parse(error.stdout).summary, expected);
        return true;
      },
    );
    assert.deepEqual(sourceState(s.cwd), source);
    assert.deepEqual(worktreeState(wt), worktree);
    assert.equal(git(s.cwd, "rev-parse", `refs/heads/${branch}`), worktree.head);
  }
});

for (const hadSuccess of [true, false]) {
  test(`apply after quota failure uses ${hadSuccess ? "the last successful summary" : "the original prompt"}`, async (t) => {
    const s = sandbox(t);
    repo(s);
    const done = await isolatedTask(s, "Original prompt\nFurther instructions");
    const id = done.task_id;
    const failure = { ...s.turn(id), status: "quota_exceeded", summary: "Quota error" };
    const turns = hadSuccess
      ? [
          { ...s.turn(id), summary: "Earlier success" },
          { ...s.turn(id), turn: 2, prompt: "Follow-up", summary: "Latest success\nMore details" },
          { ...failure, turn: 3, prompt: "Retry" },
        ]
      : [failure, { ...failure, turn: 2, prompt: "Retry" }];
    for (const turn of turns) {
      fs.writeFileSync(path.join(s.dir(id), "turns", `${turn.turn}.json`), JSON.stringify(turn));
    }
    fs.writeFileSync(
      path.join(s.dir(id), "meta.json"),
      JSON.stringify({
        ...done,
        status: failure.status,
        turn: turns.length,
        summary: failure.summary,
      }),
    );
    fs.writeFileSync(path.join(done.worktree!.path, "new.txt"), "new\n");

    const applied = await s.run<Applied>("apply", id);
    assert.equal(applied.status, "applied");
    assert.equal(
      git(s.cwd, "log", "-1", "--format=%s").trim(),
      `baton(codex): ${hadSuccess ? "Latest success" : "Original prompt"}`,
    );
  });
}

test("apply 生成一笔带任务信息的提交并保留工作树", async (t) => {
  const s = sandbox(t);
  repo(s);
  fs.writeFileSync(path.join(s.cwd, "local.cfg"), "source only\n");
  const done = await isolatedTask(s);
  const wt = done.worktree!.path;
  workerChanges(wt);
  const patch = await text(s, "diff", done.task_id);
  const before = worktreeState(wt);
  const head = git(s.cwd, "rev-parse", "HEAD").trim();

  const applied = await s.run<Applied>("apply", done.task_id);
  assert.equal(applied.status, "applied");
  assert.equal(applied.removed, false);
  // git reports C:/long/path on Windows; the cwd may be an 8.3 short name.
  assert.equal(path.normalize(applied.repo), fs.realpathSync.native(s.cwd));
  assert.equal(applied.commit, git(s.cwd, "rev-parse", "HEAD").trim());
  assert.equal(git(s.cwd, "rev-parse", "HEAD~1").trim(), head);
  assert.deepEqual(applied.files, ["committed.txt", "keep.txt", "new.txt"]);
  const message = git(s.cwd, "log", "-1", "--format=%B");
  assert.match(message, /^baton\(codex\): \S/);
  assert.match(message, new RegExp(`Baton-Task: ${done.task_id}`));
  assert.match(message, /Baton-Target: codex/);
  assert.equal(
    git(s.cwd, "show", "--format=", "--name-only", "HEAD").trim().split("\n").join(","),
    "committed.txt,keep.txt,new.txt",
  );
  assert.equal(git(s.cwd, "diff", "--binary", head, "HEAD"), patch);
  assert.equal(fs.readFileSync(path.join(s.cwd, "keep.txt"), "utf8"), "keep\nedited\n");
  assert.deepEqual(worktreeState(wt), before);
  assert.ok(fs.existsSync(wt));
  assert.ok(branchExists(s.cwd, done.worktree!.branch));
  // 源仓库中的未跟踪文件仍留在原处。
  assert.match(git(s.cwd, "status", "--porcelain"), /\?\? local\.cfg/);
});

test("apply merges three-way when the branch moved on; unrelated dirty and untracked files stay out of the commit", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  const wt = done.worktree!.path;
  fs.writeFileSync(path.join(wt, "lines.txt"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8-worker\n");
  fs.writeFileSync(path.join(wt, "new.txt"), "new\n");
  fs.writeFileSync(path.join(s.cwd, "lines.txt"), "l1-user\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
  git(s.cwd, "commit", "-qam", "user moved on");
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "keep\nuser wip\n");
  fs.writeFileSync(path.join(s.cwd, "scratch.txt"), "mine\n");

  const applied = await s.run<Applied>("apply", done.task_id);
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.files, ["lines.txt", "new.txt"]);
  assert.equal(
    fs.readFileSync(path.join(s.cwd, "lines.txt"), "utf8"),
    "l1-user\nl2\nl3\nl4\nl5\nl6\nl7\nl8-worker\n",
  );
  assert.equal(fs.readFileSync(path.join(s.cwd, "keep.txt"), "utf8"), "keep\nuser wip\n");
  assert.equal(git(s.cwd, "show", "--format=", "--name-only", "HEAD").trim(), "lines.txt\nnew.txt");
  const status = git(s.cwd, "status", "--porcelain");
  assert.match(status, /^ M keep\.txt$/m);
  assert.match(status, /^\?\? scratch\.txt$/m);
});

test("apply refuses, changing nothing and keeping the worktree even with --remove", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  workerChanges(done.worktree!.path);
  const cases: { name: string; setup: () => void; undo: () => void; expect: RegExp }[] = [
    {
      name: "staged",
      setup: () => {
        fs.appendFileSync(path.join(s.cwd, "lines.txt"), "l9\n");
        git(s.cwd, "add", "lines.txt");
      },
      undo: () => {
        git(s.cwd, "reset", "-q");
        git(s.cwd, "checkout", "--", "lines.txt");
      },
      expect: /Staged changes/,
    },
    {
      name: "overlapping dirty file",
      setup: () => fs.appendFileSync(path.join(s.cwd, "keep.txt"), "wip\n"),
      undo: () => git(s.cwd, "checkout", "--", "keep.txt"),
      expect: /overlap the task's changes: keep\.txt/,
    },
    {
      name: "overlapping untracked file",
      setup: () => fs.writeFileSync(path.join(s.cwd, "new.txt"), "mine\n"),
      undo: () => fs.rmSync(path.join(s.cwd, "new.txt")),
      expect: /overlap the task's changes: new\.txt/,
    },
    {
      name: "merge in progress",
      setup: () =>
        fs.writeFileSync(path.join(s.cwd, ".git", "MERGE_HEAD"), git(s.cwd, "rev-parse", "HEAD")),
      undo: () => fs.rmSync(path.join(s.cwd, ".git", "MERGE_HEAD")),
      expect: /middle of a merge.*MERGE_HEAD/,
    },
    {
      name: "conflict",
      setup: () => {
        fs.writeFileSync(path.join(s.cwd, "keep.txt"), "keep\nuser\n");
        git(s.cwd, "commit", "-qam", "conflicting");
      },
      undo: () => git(s.cwd, "reset", "-q", "--hard", "HEAD~1"),
      expect: /aborted.*Conflicts: keep\.txt/s,
    },
  ];
  for (const c of cases) {
    c.setup();
    const before = sourceState(s.cwd);
    assert.match(await refused(s, "apply", done.task_id, "--remove"), c.expect, c.name);
    assert.deepEqual(sourceState(s.cwd), before, c.name);
    assert.ok(fs.existsSync(done.worktree!.path), c.name);
    assert.ok(branchExists(s.cwd, done.worktree!.branch), c.name);
    c.undo();
  }
  // After every refusal the same task still applies cleanly.
  assert.equal((await s.run<Applied>("apply", done.task_id)).status, "applied");
});

test("apply --remove deletes the worktree and branch; nothing_to_apply also removes", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  workerChanges(done.worktree!.path);
  const applied = await s.run<Applied>("apply", done.task_id, "--remove");
  assert.equal(applied.status, "applied");
  assert.equal(applied.removed, true, JSON.stringify(applied));
  assert.equal(applied.warning, undefined);
  assert.equal(fs.existsSync(done.worktree!.path), false);
  assert.equal(branchExists(s.cwd, done.worktree!.branch), false);

  const empty = await isolatedTask(s);
  const head = git(s.cwd, "rev-parse", "HEAD");
  const nothing = await s.run<Applied>("apply", empty.task_id, "--remove");
  assert.equal(nothing.warning, undefined);
  assert.equal(nothing.status, "nothing_to_apply");
  assert.equal(nothing.removed, true, JSON.stringify(nothing));
  assert.equal(git(s.cwd, "rev-parse", "HEAD"), head);
  assert.equal(fs.existsSync(empty.worktree!.path), false);
  assert.equal(branchExists(s.cwd, empty.worktree!.branch), false);
});

test("apply --remove 对 Git 清理失败的警告脱敏", async (t) => {
  const s = sandbox(t);
  repo(s);
  const done = await isolatedTask(s);
  const wt = done.worktree!.path;
  fs.writeFileSync(path.join(wt, "new.txt"), "new\n");
  git(s.cwd, "worktree", "lock", "--reason", "token=fixture-value", wt);

  const applied = await s.run<Applied>("apply", done.task_id, "--remove");
  assert.equal(applied.status, "applied");
  assert.equal(applied.removed, false);
  assert.match(applied.warning ?? "", /lock reason: token=\[REDACTED\]/);
  assert.doesNotMatch(applied.warning ?? "", /fixture-value/);
});

test("空树提交可作为隔离任务的起点，diff 和 apply --remove 可带回首个文件 (#140)", async (t) => {
  const s = sandbox(t);
  initRepo(s);
  git(s.cwd, "commit", "--allow-empty", "-qm", "empty");
  assert.equal(git(s.cwd, "ls-tree", "HEAD"), "");
  const head = git(s.cwd, "rev-parse", "HEAD").trim();
  const done = await isolatedTask(s);
  assert.equal(done.status, "success");
  assert.equal(done.worktree?.base_sha, head);
  const wt = done.worktree!.path;
  fs.writeFileSync(path.join(wt, "first.txt"), "first\n");
  assert.match(
    await text(s, "diff", done.task_id),
    /diff --git a\/first\.txt b\/first\.txt[\s\S]*\+first/,
  );
  const applied = await s.run<Applied>("apply", done.task_id, "--remove");
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.files, ["first.txt"]);
  assert.equal(applied.removed, true);
  assert.equal(git(s.cwd, "rev-parse", "HEAD^").trim(), head);
  assert.equal(git(s.cwd, "show", "HEAD:first.txt"), "first\n");
  assert.equal(fs.existsSync(wt), false);
  assert.equal(branchExists(s.cwd, done.worktree!.branch), false);
});

test("apply refuses a running task and a task without --isolate", async (t) => {
  const s = sandbox(t);
  repo(s);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  s.env.FAKE_SLEEP = "2";
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--isolate");
  assert.match(await refused(s, "apply", started.task_id), /Task is running/);
  await s.until(started.task_id);
  s.env.FAKE_SLEEP = "0";
  const plain = await s.run("start", "--target", "codex", "--prompt", "hi", "--allow-dirty");
  await s.until(plain.task_id);
  assert.match(await refused(s, "apply", plain.task_id), /was not started with --isolate/);
});
