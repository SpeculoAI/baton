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
    list?: string;
    switchError?: string;
    removeError?: string;
    keep?: boolean;
    listError?: string;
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
  const worktreePath = path.join(home, "wt path");
  const log = path.join(home, "arguments.jsonl");
  const list =
    options.list ??
    JSON.stringify({
      schema: 2,
      items: [{ branch: "other" }, { branch, worktree_path: worktreePath }],
    });
  const bin = path.join(home, "bin");
  fakeBin(
    bin,
    "wt",
    `
    import { appendFileSync } from "node:fs";
    import { execFileSync } from "node:child_process";
    const args = process.argv.slice(2);
    const [flag, repo, command] = args;
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
    const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    const errors = ${JSON.stringify({ switch: options.switchError, list: options.listError, remove: options.removeError })};
    if (errors[command]) {
      console.error(errors[command]);
      process.exitCode = 1;
    } else if (command === "switch") {
      git("worktree", "add", "-b", args[4], ${JSON.stringify(worktreePath)}, args[5].slice("--base=".length));
    } else if (command === "list") {
      console.log(${JSON.stringify(list)});
    } else if (command === "remove" && !${Boolean(options.keep)}) {
      git("worktree", "remove", "--force", ${JSON.stringify(worktreePath)});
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
    listArgs: ["-C", repo, "list", "--format=json"],
    removeArgs: ["-C", repo, "remove", branch, "--foreground", "--force", "--force-delete"],
    calls: () =>
      fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line): unknown => JSON.parse(line)),
    branchExists: () =>
      git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0,
  };
}

test("Worktrunk 按精确 SHA 创建，从 schema v2 获取路径并前台删除", (t) => {
  const fixture = setup(t);
  assert.deepEqual(fixture.provider.create(fixture.input), fixture.created);
  assert.equal(fixture.provider.remove(fixture.removal), null);
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.listArgs, fixture.removeArgs]);
  assert.equal(fs.existsSync(fixture.removal.path), false);
  assert.equal(fixture.branchExists(), false);
});

for (const { description, options, error } of [
  { description: "无效 JSON", options: { list: "{" }, error: /invalid JSON/i },
  {
    description: "错误 schema 版本",
    options: { list: '{"schema":1,"items":[]}' },
    error: /schema/i,
  },
  {
    description: "错误条目类型",
    options: { list: '{"schema":2,"items":[{"branch":"baton/task-1","worktree_path":42}]}' },
    error: /schema/i,
  },
  {
    description: "无匹配分支",
    options: { list: '{"schema":2,"items":[{"branch":"other","worktree_path":"/tmp/other"}]}' },
    error: /path.*baton\/task-1/i,
  },
  {
    description: "匹配分支的路径为空",
    options: { list: '{"schema":2,"items":[{"branch":"baton/task-1","worktree_path":""}]}' },
    error: /path.*baton\/task-1/i,
  },
  {
    description: "list 命令失败",
    options: { listError: "cannot list worktrees" },
    error: /cannot list worktrees/,
  },
]) {
  test(`Worktrunk 在 ${description} 时回滚工作树和分支`, (t) => {
    const fixture = setup(t, options);
    assert.throws(() => fixture.provider.create(fixture.input), error);
    assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.listArgs, fixture.removeArgs]);
    assert.equal(fs.existsSync(fixture.removal.path), false);
    assert.equal(fixture.branchExists(), false);
  });
}

test("Worktrunk 保留 hook 审批提示，创建命令不附带 --yes", (t) => {
  const message = "Project hooks are not approved.\nRun wt hook approve to approve them.";
  const fixture = setup(t, { switchError: message });
  assert.throws(
    () => fixture.provider.create(fixture.input),
    (error: Error) => error.message.includes(message),
  );
  assert.deepEqual(fixture.calls(), [fixture.switchArgs]);
});

test("Worktrunk 删除命令失败时报告原始错误", (t) => {
  const fixture = setup(t, { removeError: "cannot remove worktree" });
  assert.match(fixture.provider.remove(fixture.removal) ?? "", /cannot remove worktree/);
  assert.deepEqual(fixture.calls(), [fixture.removeArgs]);
});

test("Worktrunk 删除命令成功但留下目录和分支时报告残留", (t) => {
  const fixture = setup(t, { keep: true });
  fixture.provider.create(fixture.input);
  const warning = fixture.provider.remove(fixture.removal) ?? "";
  assert.ok(warning.includes(`${fixture.removal.path} still exists`));
  assert.ok(warning.includes(`branch ${fixture.removal.branch} still exists`));
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.listArgs, fixture.removeArgs]);
});

test("Worktrunk 回滚失败时同时报告原始故障和回滚错误", (t) => {
  const fixture = setup(t, { list: "{", removeError: "cannot roll back worktree" });
  assert.throws(
    () => fixture.provider.create(fixture.input),
    /invalid JSON[\s\S]*cannot roll back worktree/i,
  );
  assert.deepEqual(fixture.calls(), [fixture.switchArgs, fixture.listArgs, fixture.removeArgs]);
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
