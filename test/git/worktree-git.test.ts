import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { git, headSha, mustGit } from "#src/git/git";
import { gitWorktreePath, gitWorktreeProvider } from "#src/git/worktree-git";
import { sandbox } from "#test/helpers";

function setup(t: TestContext) {
  const { home, cwd: repo, env } = sandbox(t);
  const gitEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
  };
  mustGit(repo, ["init"], { env: gitEnv });
  fs.writeFileSync(path.join(repo, ".gitignore"), "local.txt\n");
  mustGit(repo, ["add", ".gitignore"], { env: gitEnv });
  mustGit(
    repo,
    ["-c", "user.name=Baton", "-c", "user.email=baton@example.test", "commit", "-m", "init"],
    {
      env: gitEnv,
    },
  );

  return {
    home,
    repo,
    name: "task-1",
    branch: "baton/task-1",
    base: "HEAD",
    worktreesDir: path.join(home, "worktrees"),
  };
}

test("Git 路径采用真实仓库目录的名称和哈希", (t) => {
  const { home, worktreesDir, name } = setup(t);
  const first = path.join(home, "one", "same & repo");
  const second = path.join(home, "two", "same & repo");
  fs.mkdirSync(first, { recursive: true });
  fs.mkdirSync(second, { recursive: true });

  for (const repo of [first, second]) {
    const hash = createHash("sha256")
      .update(fs.realpathSync.native(repo))
      .digest("hex")
      .slice(0, 8);
    assert.equal(
      gitWorktreePath(repo, worktreesDir, name),
      path.join(worktreesDir, `same-repo-${hash}`, name),
    );
  }
  assert.notEqual(
    gitWorktreePath(first, worktreesDir, name),
    gitWorktreePath(second, worktreesDir, name),
  );
});

test("Git 创建外部工作树并仅在 Git 管理目录写入 Baton 元数据", (t) => {
  const input = setup(t);
  const expectedPath = gitWorktreePath(input.repo, input.worktreesDir, input.name);
  const sha = headSha(input.repo);
  mustGit(input.repo, ["branch", "starting-point", sha]);
  const created = gitWorktreeProvider.create({ ...input, base: "starting-point" });

  assert.deepEqual(created, {
    provider: "git",
    path: expectedPath,
    branch: input.branch,
    baseSha: sha,
  });
  assert.equal(headSha(created.path), sha);
  assert.equal(mustGit(created.path, ["branch", "--show-current"]).trim(), input.branch);
  assert.equal(fs.readFileSync(path.join(input.repo, ".gitignore"), "utf8"), "local.txt\n");
  assert.equal(mustGit(input.repo, ["status", "--porcelain", "-uall"]), "");
  assert.equal(mustGit(created.path, ["ls-files", "--others"]), "");
  const gitDir = path.resolve(
    created.path,
    mustGit(created.path, ["rev-parse", "--git-dir"]).trim(),
  );
  const mainGitDir = fs.realpathSync.native(path.join(input.repo, ".git", "worktrees"));
  assert.equal(path.dirname(fs.realpathSync.native(gitDir)), mainGitDir);
  const meta: unknown = JSON.parse(fs.readFileSync(path.join(gitDir, "baton.json"), "utf8"));
  assert.ok(typeof meta === "object" && meta && "created_at" in meta);
  const createdAt = meta.created_at;
  assert.ok(typeof createdAt === "string");
  assert.equal(new Date(createdAt).toISOString(), createdAt);
  assert.deepEqual(meta, {
    name: input.name,
    branch: input.branch,
    base_sha: sha,
    created_at: createdAt,
  });
});

test("Git 拒绝非法名称以及指向仓库内部的工作树目录", (t) => {
  const input = setup(t);
  for (const name of ["", ".", "..", "../escape", "a/b", "a\\b", "a b"]) {
    assert.throws(() => gitWorktreeProvider.create({ ...input, name }), /invalid worktree name/i);
  }
  assert.throws(
    () => gitWorktreeProvider.create({ ...input, worktreesDir: path.join(input.repo, "nested") }),
    /outside.*repo/i,
  );

  const alias = path.join(input.home, "alias");
  fs.symlinkSync(input.repo, alias, "junction");
  assert.throws(
    () => gitWorktreeProvider.create({ ...input, worktreesDir: path.join(alias, "nested") }),
    /outside.*repo/i,
  );
  assert.equal(fs.existsSync(path.join(input.repo, "nested")), false);
});

test("Git 在创建工作树前拒绝空分支名和形似选项的分支名", (t) => {
  const input = setup(t);
  for (const branch of ["", "--force"]) {
    assert.throws(
      () => gitWorktreeProvider.create({ ...input, branch }),
      /invalid worktree branch/i,
    );
  }
});

test("Git 拒绝占用已有目录且保留其内容", (t) => {
  const input = setup(t);
  const occupied = gitWorktreePath(input.repo, input.worktreesDir, input.name);
  fs.mkdirSync(occupied, { recursive: true });
  fs.writeFileSync(path.join(occupied, "keep"), "内容");
  assert.throws(() => gitWorktreeProvider.create(input), /already exists/i);
  assert.equal(fs.readFileSync(path.join(occupied, "keep"), "utf8"), "内容");
  assert.notEqual(
    git(input.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`]).status,
    0,
  );
});

test("Git 删除工作树和分支，可重复清理", (t) => {
  const input = setup(t);
  const created = gitWorktreeProvider.create(input);
  const removal = { repo: input.repo, path: created.path, branch: created.branch };
  assert.equal(gitWorktreeProvider.remove(removal), null);
  assert.equal(fs.existsSync(created.path), false);
  assert.equal(fs.existsSync(path.dirname(created.path)), false);
  assert.equal(fs.existsSync(input.worktreesDir), false);
  assert.notEqual(
    git(input.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.branch}`]).status,
    0,
  );
  assert.equal(gitWorktreeProvider.remove(removal), null);
});

test("Git 清理手动删除了目录的工作树及其分支", (t) => {
  const input = setup(t);
  const created = gitWorktreeProvider.create(input);
  fs.rmSync(created.path, { recursive: true, force: true });
  assert.equal(gitWorktreeProvider.remove({ repo: input.repo, ...created }), null);
  assert.equal(
    git(input.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.branch}`]).status,
    1,
  );
});

test("Git 无法按记录路径删除工作树时先清理登记再删除分支", (t) => {
  const input = setup(t);
  const created = gitWorktreeProvider.create(input);
  fs.rmSync(created.path, { recursive: true, force: true });
  const missing = path.join(input.home, "old-worktree-location");
  assert.equal(gitWorktreeProvider.remove({ repo: input.repo, ...created, path: missing }), null);
  assert.equal(
    git(input.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.branch}`]).status,
    1,
  );
});

test("Git 清理保留非空父目录和非 Baton 布局的父目录", (t) => {
  const input = setup(t);
  const first = gitWorktreeProvider.create(input);
  const second = gitWorktreeProvider.create({ ...input, name: "task-2", branch: "baton/task-2" });
  const keep = path.join(input.worktreesDir, "keep");
  fs.writeFileSync(keep, "保留");

  assert.equal(gitWorktreeProvider.remove({ repo: input.repo, ...first }), null);
  assert.ok(fs.existsSync(second.path));
  assert.equal(gitWorktreeProvider.remove({ repo: input.repo, ...second }), null);
  assert.equal(fs.existsSync(path.dirname(second.path)), false);
  assert.equal(fs.readFileSync(keep, "utf8"), "保留");

  const other = path.join(input.worktreesDir, "other", "manual");
  mustGit(input.repo, ["worktree", "add", "-b", "manual", other]);
  assert.equal(
    gitWorktreeProvider.remove({ repo: input.repo, path: other, branch: "manual" }),
    null,
  );
  assert.equal(fs.statSync(path.dirname(other)).isDirectory(), true);
});

test("Git 清理返回尚未删除的路径和分支", (t) => {
  const input = setup(t);
  const created = gitWorktreeProvider.create(input);
  mustGit(input.repo, ["worktree", "lock", created.path]);
  if (process.platform === "win32") {
    // 用主工作树验证分支残留，避免 Windows 的待删除重试主动移除测试目录。
    const mainBranch = mustGit(input.repo, ["branch", "--show-current"]).trim();
    assert.match(
      gitWorktreeProvider.remove({
        repo: input.repo,
        path: path.join(input.home, "missing"),
        branch: mainBranch,
      }) ?? "",
      /branch .* still exists/i,
    );
  } else {
    const result =
      gitWorktreeProvider.remove({
        repo: input.repo,
        path: created.path,
        branch: created.branch,
      }) ?? "";
    assert.match(result, /^git worktree remove: \S/);
    assert.ok(result.includes(`${created.path} still exists`));
    assert.ok(result.includes(`branch ${created.branch} still exists`));
  }
});
