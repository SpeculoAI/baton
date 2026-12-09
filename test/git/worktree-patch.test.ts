import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { gitRaw, headSha, mustGit, mustGitRaw } from "#src/git/git";
import { applyTree, diffTrees, forkPoint, netTree } from "#src/git/worktree-patch";
import { sandbox } from "#test/helpers";

function repo(t: TestContext) {
  const { cwd, env, home } = sandbox(t);
  mustGit(cwd, ["init", "-q", "-b", "main"], { env });
  const config = {
    "user.email": "t@example.com",
    "user.name": "Test",
    "commit.gpgSign": "false",
    "core.fileMode": "true",
    "rerere.enabled": "false",
  };
  for (const [key, value] of Object.entries(config)) {
    mustGit(cwd, ["config", key, value]);
  }
  return { cwd, indexFile: path.join(home, "patch-index") };
}

function write(cwd: string, name: string, content = name) {
  fs.writeFileSync(path.join(cwd, name), content);
}

function commit(cwd: string, message: string) {
  mustGit(cwd, ["add", "-A"]);
  mustGit(cwd, ["commit", "-qm", message, "--allow-empty"]);
  return headSha(cwd);
}

function state(cwd: string) {
  return {
    head: headSha(cwd),
    status: mustGitRaw(cwd, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall"]),
    index: mustGitRaw(cwd, ["ls-files", "-s", "-z"]),
    unstaged: mustGitRaw(cwd, ["diff", "--binary"]),
  };
}

test("空 HEAD 树可以生成补丁并应用为一个提交", (t) => {
  const { cwd, indexFile } = repo(t);
  const base = commit(cwd, "empty");
  const worktree = path.join(path.dirname(cwd), "task");
  mustGit(cwd, ["worktree", "add", "-qb", "task", worktree]);
  write(worktree, "new.txt", "new content\n");
  fs.writeFileSync(path.join(worktree, "binary"), Buffer.from([0, 255]));
  const tree = netTree(worktree, indexFile);
  const patch = diffTrees(cwd, base, tree);
  assert.match(patch, /\+new content/);
  assert.match(patch, /GIT binary patch/);
  assert.match(diffTrees(cwd, base, tree, true), /2 files changed/);

  const applied = applyTree(cwd, base, tree, "task summary\n\nwith details\n");
  assert.deepEqual(applied, { commit: headSha(cwd), files: ["binary", "new.txt"] });
  assert.equal(mustGit(cwd, ["rev-parse", "HEAD^"]).trim(), base);
  assert.equal(mustGit(cwd, ["rev-parse", "HEAD^{tree}"]).trim(), tree);
  assert.equal(mustGit(cwd, ["log", "-1", "--format=%B"]).trim(), "task summary\n\nwith details");
  assert.equal(mustGit(cwd, ["status", "--porcelain"]), "");
  assert.equal(fs.existsSync(indexFile), false);
});

test("临时索引保留工作树净变化和路径原始字节", (t) => {
  const { cwd, indexFile } = repo(t);
  const posix = process.platform !== "win32";
  const weirdNames = posix
    ? ["with space.txt", "with\nnewline.txt", "weird [1].txt"]
    : ["with space.txt", "weird [1].txt"];
  write(cwd, ".gitignore", "ignored\n");
  write(cwd, "edit", "base\n");
  write(cwd, "delete");
  if (posix) {
    write(cwd, "exec");
    write(cwd, "file-to-link");
    fs.symlinkSync("edit", path.join(cwd, "link-to-file"));
  }
  write(cwd, "file-to-dir");
  fs.mkdirSync(path.join(cwd, "dir-to-file"));
  write(cwd, "dir-to-file/child");
  commit(cwd, "base");

  write(cwd, "edit", "staged\n");
  mustGit(cwd, ["add", "edit"]);
  write(cwd, "edit", "working\n");
  fs.unlinkSync(path.join(cwd, "delete"));
  if (posix) {
    fs.chmodSync(path.join(cwd, "exec"), 0o755);
    fs.unlinkSync(path.join(cwd, "file-to-link"));
    fs.symlinkSync("edit", path.join(cwd, "file-to-link"));
    fs.unlinkSync(path.join(cwd, "link-to-file"));
    write(cwd, "link-to-file");
  }
  fs.unlinkSync(path.join(cwd, "file-to-dir"));
  fs.mkdirSync(path.join(cwd, "file-to-dir"));
  write(cwd, "file-to-dir/child");
  fs.rmSync(path.join(cwd, "dir-to-file"), { recursive: true });
  write(cwd, "dir-to-file");
  for (const name of weirdNames) write(cwd, name);
  const rawName = Buffer.from([0xff, 0x2e, 0x74, 0x78, 0x74]);
  // Linux 文件系统允许非 UTF-8 文件名。
  if (process.platform === "linux") {
    fs.writeFileSync(Buffer.concat([Buffer.from(cwd + path.sep), rawName]), "raw");
  }
  write(cwd, "ignored");
  write(cwd, ".baton-worktree.json");
  const nested = path.join(cwd, "nested");
  fs.mkdirSync(nested);
  mustGit(nested, ["init", "-q"]);
  write(nested, "inner");

  const before = state(cwd);
  const index = path.join(cwd, ".git", "index");
  const originalIndex = fs.readFileSync(index);
  const tree = netTree(cwd, indexFile);
  const expectedNames = [
    ".gitignore",
    "dir-to-file",
    "edit",
    ...(posix ? ["exec"] : []),
    "file-to-dir/child",
    ...(posix ? ["file-to-link", "link-to-file"] : []),
    ...weirdNames.toSorted(),
  ];
  const expectedPaths = Buffer.from(expectedNames.join("\0") + "\0");
  const paths = mustGitRaw(cwd, ["ls-tree", "-r", "--name-only", "-z", tree]);
  assert.deepEqual(
    paths,
    process.platform === "linux"
      ? Buffer.concat([expectedPaths, rawName, Buffer.from([0])])
      : expectedPaths,
  );
  if (posix) {
    const listing = mustGit(cwd, ["ls-tree", tree, "--", "exec", "file-to-link", "link-to-file"]);
    assert.match(listing, /^100755 blob \w+\texec$/m);
    assert.match(listing, /^120000 blob \w+\tfile-to-link$/m);
    assert.match(listing, /^100644 blob \w+\tlink-to-file$/m);
    assert.equal(mustGit(cwd, ["show", `${tree}:file-to-link`]), "edit");
  }
  assert.equal(mustGit(cwd, ["show", `${tree}:edit`]), "working\n");
  assert.deepEqual(state(cwd), before);
  assert.deepEqual(fs.readFileSync(index), originalIndex);
  for (const name of [...weirdNames, "ignored", ".baton-worktree.json", "nested/inner"]) {
    assert.equal(fs.readFileSync(path.join(cwd, name), "utf8"), name.split("/").at(-1));
  }
  assert.equal(fs.existsSync(indexFile), false);
});

test("Git 失败时清理临时索引", (t) => {
  const { cwd, indexFile } = repo(t);
  fs.writeFileSync(indexFile, "temporary index");
  assert.throws(() => netTree(cwd, indexFile), /^Error: git read-tree failed:/);
  assert.equal(fs.existsSync(indexFile), false);
});

test("优先取记录的分叉点，否则以当前 HEAD 与任务分支求共同祖先", (t) => {
  const { cwd } = repo(t);
  const base = commit(cwd, "base");
  mustGit(cwd, ["switch", "-qc", "task"]);
  const taskHead = commit(cwd, "task");
  mustGit(cwd, ["switch", "-q", "main"]);
  commit(cwd, "later");
  assert.equal(forkPoint(cwd, "missing", taskHead), taskHead);
  assert.equal(forkPoint(cwd, "task"), base);
  assert.throws(() => forkPoint(cwd, "missing"), {
    message: "Cannot find where missing forked from; no base_sha recorded and merge-base failed.",
  });
  mustGit(cwd, ["switch", "--orphan", "unrelated"]);
  commit(cwd, "unrelated");
  assert.throws(() => forkPoint(cwd, "task"), /merge-base failed/);
});

function pendingPatch(t: TestContext) {
  const { cwd, indexFile } = repo(t);
  write(cwd, "shared", "base\n");
  const base = commit(cwd, "base");
  write(cwd, "shared", "patch\n");
  write(cwd, "new");
  const tree = netTree(cwd, indexFile);
  mustGit(cwd, ["restore", "shared"]);
  fs.unlinkSync(path.join(cwd, "new"));
  return { cwd, base, tree, apply: () => applyTree(cwd, base, tree, "apply task") };
}

test("无变化时返回 null，保留已暂存的文件", (t) => {
  const { cwd, base } = pendingPatch(t);
  write(cwd, "new");
  mustGit(cwd, ["add", "new"]);
  const before = state(cwd);
  assert.equal(applyTree(cwd, base, base, "empty"), null);
  assert.deepEqual(state(cwd), before);
});

for (const name of [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
]) {
  test(`拒绝正在进行的 Git 操作 ${name}`, (t) => {
    const { cwd, base, apply } = pendingPatch(t);
    const marker = path.resolve(cwd, mustGit(cwd, ["rev-parse", "--git-path", name]).trim());
    if (name.startsWith("rebase-")) fs.mkdirSync(marker);
    else fs.writeFileSync(marker, base + "\n");
    const before = state(cwd);
    assert.throws(apply, {
      message: `${cwd} is in the middle of a merge, rebase, cherry-pick or revert (${name}); finish or abort it first.`,
    });
    assert.deepEqual(state(cwd), before);
    assert.ok(fs.existsSync(marker));
  });
}

test("拒绝已暂存的更改，即使路径不重叠", (t) => {
  const { cwd, apply } = pendingPatch(t);
  write(cwd, "other");
  mustGit(cwd, ["add", "other"]);
  const before = state(cwd);
  assert.throws(apply, { message: `Staged changes in ${cwd}; commit or unstage them first.` });
  assert.deepEqual(state(cwd), before);
});

test("拒绝重叠的未提交和未跟踪文件", (t) => {
  const { cwd, apply } = pendingPatch(t);
  write(cwd, "shared", "local");
  write(cwd, "new", "untracked");
  const before = state(cwd);
  assert.throws(apply, {
    message: `Uncommitted or untracked files in ${cwd} overlap the task's changes: new, shared. Commit, stash or move them first.`,
  });
  assert.deepEqual(state(cwd), before);
  assert.equal(fs.readFileSync(path.join(cwd, "new"), "utf8"), "untracked");
});

test("cherry-pick 冲突后中止并恢复仓库状态", (t) => {
  const { cwd, apply } = pendingPatch(t);
  write(cwd, "shared", "source\n");
  commit(cwd, "source changes");
  write(cwd, "unrelated");
  const before = state(cwd);
  assert.throws(apply, /cherry-pick failed and was aborted; .* is unchanged\. Conflicts: shared\./);
  assert.deepEqual(state(cwd), before);
  assert.equal(fs.readFileSync(path.join(cwd, "shared"), "utf8"), "source\n");
  assert.equal(fs.readFileSync(path.join(cwd, "unrelated"), "utf8"), "unrelated");
  assert.equal(fs.existsSync(path.join(cwd, "new")), false);
  assert.equal(gitRaw(cwd, ["rev-parse", "--verify", "CHERRY_PICK_HEAD"]).status, 128);
});
