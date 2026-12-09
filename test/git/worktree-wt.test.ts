import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { git, headSha, mustGit } from "#src/git/git";
import type { CreatedWorktree, CreateWorktreeInput } from "#src/git/worktree-git";
import { createWorktrunkProvider } from "#src/git/worktree-wt";
import { fakeBin, sandbox } from "#test/helpers";

function setup(
  t: TestContext,
  options: {
    noRegistration?: boolean;
    largeOutput?: boolean;
    switchError?: string;
    switchErrorAfterCreate?: string;
    removeError?: string;
    keep?: boolean;
  } = {},
) {
  const { home, cwd: repo, env } = sandbox(t);
  const gitEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
  };
  mustGit(repo, ["init"], { env: gitEnv });
  mustGit(
    repo,
    [
      "-c",
      "user.name=Baton",
      "-c",
      "user.email=baton@example.test",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { env: gitEnv },
  );
  const sha = headSha(repo);
  mustGit(repo, ["branch", "starting-point", sha]);
  const branch = "baton/task-1";
  const worktreePath = path.join(
    fs.realpathSync.native(home),
    process.platform === "win32" ? "wt path" : "wt path\nline",
  );
  const log = path.join(home, "arguments.jsonl");
  const bin = path.join(home, "bin");
  fakeBin(
    bin,
    "wt",
    `
    import { appendFileSync, writeSync } from "node:fs";
    import { execFileSync } from "node:child_process";
    const args = process.argv.slice(2);
    const [, repo, command] = args;
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
    const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    const errors = ${JSON.stringify({ switch: options.switchError, remove: options.removeError })};
    if (errors[command]) {
      console.error(errors[command]);
      process.exitCode = 1;
    } else if (command === "switch") {
      const base = args[5].slice("--base=".length);
      if (${Boolean(options.largeOutput)}) writeSync(1, Buffer.alloc(2 * 1024 * 1024, 65));
      if (${Boolean(options.noRegistration)}) git("branch", args[4], base);
      else git("worktree", "add", "-b", args[4], ${JSON.stringify(worktreePath)}, base);
      const afterError = ${JSON.stringify(options.switchErrorAfterCreate ?? null)};
      if (afterError) {
        console.error(afterError);
        process.exitCode = 1;
      }
    } else if (command === "remove" && !${Boolean(options.keep)}) {
      if (!${Boolean(options.noRegistration)}) git("worktree", "remove", "--force", ${JSON.stringify(worktreePath)});
      git("branch", "-D", args[3]);
    }
  `,
  );
  const input: CreateWorktreeInput = {
    repo,
    branch,
    base: "starting-point",
    name: "task-1",
    worktreesDir: home,
  };
  const created: CreatedWorktree = {
    provider: "worktrunk",
    path: worktreePath,
    branch,
    baseSha: sha,
  };
  return {
    provider: createWorktrunkProvider({ ...gitEnv, PATH: [bin, env.PATH].join(path.delimiter) }),
    input,
    removal: { repo, branch, path: worktreePath },
    created,
    switchArgs: ["-C", repo, "switch", "--create", branch, `--base=${sha}`, "--no-cd"],
    removeArgs: ["-C", repo, "remove", branch, "--foreground", "--force", "--force-delete"],
    calls: () => {
      if (!fs.existsSync(log)) return [];
      return fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line));
    },
    branchExists: () =>
      git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0,
  };
}

test("Worktrunk 按精确 SHA 创建，通过 Git 跳过分离 HEAD 的邻近工作树并前台删除", (t) => {
  const fixture = setup(t);
  const { repo, worktreesDir } = fixture.input;
  const detached = path.join(worktreesDir, "detached");
  mustGit(repo, ["worktree", "add", "--detach", detached]);
  const created = fixture.provider.create(fixture.input);
  assert.deepEqual({ ...created, path: path.normalize(created.path) }, fixture.created);
  assert.equal(fixture.provider.remove(fixture.removal), null);
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.removeArgs]);
  assert.equal(fs.existsSync(detached), true);
  assert.equal(fs.existsSync(fixture.removal.path), false);
  assert.equal(fixture.branchExists(), false);
});

test("Worktrunk 在 Git 未登记新工作树时回滚分支", (t) => {
  const fixture = setup(t, { noRegistration: true });
  assert.throws(() => fixture.provider.create(fixture.input), /path.*baton\/task-1/i);
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.removeArgs]);
  assert.equal(fs.existsSync(fixture.removal.path), false);
  assert.equal(fixture.branchExists(), false);
});

test("Worktrunk 拒绝把形似选项的基准当作提交", (t) => {
  const fixture = setup(t);
  assert.throws(
    () => fixture.provider.create({ ...fixture.input, base: "--show-toplevel" }),
    /git rev-parse failed/,
  );
  assert.deepEqual(fixture.calls(), []);
});

test("Worktrunk 可捕获超过默认缓冲区的 hook 输出", (t) => {
  const fixture = setup(t, { largeOutput: true });
  assert.equal(fixture.provider.create(fixture.input).baseSha, fixture.created.baseSha);
});

test("Worktrunk 保留 hook 审批提示，创建命令不附带 --yes", (t) => {
  const message = "Project hooks are not approved.\nRun wt hook approve to approve them.";
  const fixture = setup(t, { switchError: message });
  assert.throws(
    () => fixture.provider.create(fixture.input),
    (error: Error) => error.message.includes(message),
  );
  assert.deepEqual(fixture.calls(), [fixture.switchArgs]);
});

test("Worktrunk 删除命令失败时保留错误细节并脱敏", (t) => {
  const fixture = setup(t, { removeError: "cannot remove worktree: token=fixture-value" });
  const error = fixture.provider.remove(fixture.removal) ?? "";
  assert.match(error, /cannot remove worktree: token=\[REDACTED\]/);
  assert.doesNotMatch(error, /fixture-value/);
  assert.deepEqual(fixture.calls(), [fixture.removeArgs]);
});

test("Worktrunk 删除命令成功但留下目录和分支时报告残留", (t) => {
  const fixture = setup(t, { keep: true });
  fixture.provider.create(fixture.input);
  const warning = fixture.provider.remove(fixture.removal) ?? "";
  assert.ok(warning.includes(`${fixture.removal.path} still exists`));
  assert.ok(warning.includes(`branch ${fixture.removal.branch} still exists`));
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.removeArgs]);
});

test("Worktrunk 回滚失败时同时报告原始故障和回滚错误", (t) => {
  const fixture = setup(t, { noRegistration: true, removeError: "cannot roll back worktree" });
  assert.throws(
    () => fixture.provider.create(fixture.input),
    /path.*baton\/task-1[\s\S]*cannot roll back worktree/i,
  );
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.removeArgs]);
});

test("Worktrunk 在执行命令前拒绝形似选项的分支名", (t) => {
  const fixture = setup(t);
  assert.throws(
    () => fixture.provider.create({ ...fixture.input, branch: "--yes" }),
    /invalid worktree branch/i,
  );
  assert.match(
    fixture.provider.remove({ ...fixture.removal, branch: "--all" }) ?? "",
    /invalid worktree branch/i,
  );
  assert.equal(fs.existsSync(fixture.removal.path), false);
});

test("Worktrunk 在建树后 pre-start hook 失败时回滚新建的工作树和分支", (t) => {
  const fixture = setup(t, { switchErrorAfterCreate: "pre-start project hook failed" });
  assert.throws(() => fixture.provider.create(fixture.input), /pre-start project hook failed/);
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.removeArgs]);
  assert.equal(fs.existsSync(fixture.removal.path), false);
  assert.equal(fixture.branchExists(), false);
});

test("Worktrunk 创建失败时绝不删除调用前已存在的同名分支", (t) => {
  const fixture = setup(t, { switchError: "branch baton/task-1 already exists" });
  mustGit(fixture.input.repo, ["branch", fixture.input.branch, fixture.created.baseSha]);
  assert.throws(() => fixture.provider.create(fixture.input), /already exists/);
  assert.deepEqual(fixture.calls(), [fixture.switchArgs]);
  assert.equal(fixture.branchExists(), true);
});
