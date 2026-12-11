import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { gitRaw, headSha, mustGit, mustGitRaw } from "#src/git/git";
import {
  applyTree,
  diffTrees,
  forkPoint,
  formatCommitMessage,
  netTree,
} from "#src/git/worktree-patch";
import { fakeBin, sandbox } from "#test/helpers";

function repo(t: TestContext) {
  const { cwd, env, home } = sandbox(t);
  mustGit(cwd, ["init", "-q", "-b", "main"], { env });
  const hooks = path.join(home, "hooks");
  fs.mkdirSync(hooks);
  const config = {
    "user.email": "t@example.com",
    "user.name": "Test",
    "commit.gpgSign": "false",
    "core.fileMode": "true",
    "core.hooksPath": hooks,
    "rerere.enabled": "false",
  };
  for (const [key, value] of Object.entries(config)) {
    mustGit(cwd, ["config", key, value]);
  }
  return { cwd, hooks, indexFile: path.join(home, "patch-index") };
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
  const { cwd, hooks, indexFile } = repo(t);
  write(cwd, "shared", "base\n");
  const base = commit(cwd, "base");
  write(cwd, "shared", "patch\n");
  write(cwd, "new");
  const tree = netTree(cwd, indexFile);
  mustGit(cwd, ["restore", "shared"]);
  fs.unlinkSync(path.join(cwd, "new"));
  return { cwd, hooks, base, tree, apply: () => applyTree(cwd, base, tree, "apply task") };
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

for (const { body, expected, existing } of [
  { body: "摘要\r\n \r\n\t", expected: "摘要\n", existing: "" },
  {
    body: "摘要\n\n---\n\x01保留\n# Literal line\n",
    expected: "摘要\n\n---\n\x01保留\n# Literal line\n",
    existing: "",
  },
  {
    body: "摘要\n\nSigned-off-by: Test <t@example.com>\n  \n",
    expected: "摘要\n",
    existing: "Signed-off-by: Test <t@example.com>\n",
  },
]) {
  test(`提交消息保留正文并合并 trailers ${JSON.stringify(body)}`, (t) => {
    const { cwd, base, tree } = pendingPatch(t);
    const trailers = [
      " Reviewed-by: Reviewer ",
      "Issue: #144",
      "Baton-Task: task-3",
      "Baton-Target: codex",
      "Reviewed-by: Another reviewer",
    ];
    const expectedTrailers = existing + trailers.map((trailer) => trailer.trim() + "\n").join("");
    const message = formatCommitMessage(cwd, body, trailers);
    assert.equal(message, expected + "\n" + expectedTrailers);
    applyTree(cwd, base, tree, message);
    assert.equal(
      mustGit(cwd, ["log", "-1", "--format=%(trailers)"]).trimEnd(),
      expectedTrailers.trimEnd(),
    );
  });
}

test("正文用尽有效注释字符时拒绝使用空白、引号或反斜杠", (t) => {
  const { cwd } = repo(t);
  const body = Array.from({ length: 127 }, (_, i) => String.fromCharCode(i + 1))
    .filter((char) => !'\t\n\v\f\r "\\'.includes(char))
    .join("");
  assert.throws(
    () => formatCommitMessage(cwd, body, ["Note: value"]),
    /No unused single-byte Git comment character/,
  );
});

test("提交钩子读取暂存变更和专用环境，并可修改提交消息", (t) => {
  const { cwd, hooks, base, tree } = pendingPatch(t);
  const trace = path.join(hooks, "trace");
  fakeBin(
    hooks,
    "pre-commit",
    `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { execFileSync } from "node:child_process";
    const env = { ...process.env, GIT_TRACE2_EVENT: "0" };
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { env, encoding: "utf8" });
    assert.equal(staged, "new\\nshared\\n");
    fs.writeFileSync(process.argv[1] + ".ran", "");
  `,
  );
  fakeBin(
    hooks,
    "commit-msg",
    `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    assert.equal(process.env.BATON_TEST_TRAILER, "from hook");
    fs.appendFileSync(process.argv[2], "\\nHook-Result: " + process.env.BATON_TEST_TRAILER + "\\n");
  `,
  );

  const applied = applyTree(cwd, base, tree, "任务摘要\n\n# Literal line\n", {
    env: { BATON_TEST_TRAILER: "from hook", GIT_TRACE2_EVENT: trace },
  });
  assert.deepEqual(applied, { commit: headSha(cwd), files: ["new", "shared"] });
  assert.ok(fs.existsSync(path.join(hooks, "pre-commit.mjs.ran")));
  assert.equal(
    mustGit(cwd, ["log", "-1", "--format=%B"]).trimEnd(),
    "任务摘要\n\n# Literal line\n\nHook-Result: from hook",
  );
  const starts = fs
    .readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; sid: string; argv?: string[] })
    .filter((event) => event.event === "start" && !event.sid.includes("/"))
    .map((event) => event.argv?.slice(1));
  assert.deepEqual(starts, [["commit", "--cleanup=verbatim", "-F", "-"]]);
});

for (const hook of ["pre-commit", "commit-msg"]) {
  test(`${hook} 拒绝提交时仅回滚任务路径并脱敏错误`, (t) => {
    const { cwd, hooks, indexFile } = repo(t);
    const posix = process.platform !== "win32";
    for (const name of ["edit", "delete", "file-to-dir", "unrelated", "literal-x", "literal-[x]"]) {
      write(cwd, name, "base\n");
    }
    fs.mkdirSync(path.join(cwd, "dir-to-file"));
    write(cwd, "dir-to-file/child");
    if (posix) {
      write(cwd, "exec");
      fs.symlinkSync("edit", path.join(cwd, "link"));
    }
    const base = commit(cwd, "base");
    const worktree = path.join(path.dirname(cwd), "task");
    mustGit(cwd, ["worktree", "add", "-qb", "task", worktree]);
    write(worktree, "edit", "task\n");
    write(worktree, "literal-[x]", "task\n");
    fs.unlinkSync(path.join(worktree, "delete"));
    fs.unlinkSync(path.join(worktree, "file-to-dir"));
    fs.mkdirSync(path.join(worktree, "file-to-dir"));
    write(worktree, "file-to-dir/child");
    fs.rmSync(path.join(worktree, "dir-to-file"), { recursive: true });
    write(worktree, "dir-to-file");
    for (const dir of ["new/deep", "existing/deep", "empty"]) {
      fs.mkdirSync(path.join(worktree, dir), { recursive: true });
      write(worktree, dir + "/task");
    }
    for (let i = 0; i < 96; i++) {
      write(worktree, `new/deep/${"long-name-".repeat(14)}${i}`);
    }
    if (posix) {
      fs.chmodSync(path.join(worktree, "exec"), 0o755);
      fs.unlinkSync(path.join(worktree, "link"));
      fs.symlinkSync("delete", path.join(worktree, "link"));
    }
    const tree = netTree(worktree, indexFile);

    fs.mkdirSync(path.join(cwd, "empty"));
    fs.mkdirSync(path.join(cwd, "existing"));
    write(cwd, "existing/untracked", "keep untracked\n");
    write(cwd, "unrelated", "keep dirty\n");
    write(cwd, "literal-x", "keep literal dirty\n");
    const before = state(cwd);
    fakeBin(
      hooks,
      "post-checkout",
      `
      import fs from "node:fs";
      fs.writeFileSync("unrelated", "changed by checkout hook");
    `,
    );
    fakeBin(
      hooks,
      hook,
      `
      import fs from "node:fs";
      import { execFileSync } from "node:child_process";
      for (const marker of ["CHERRY_PICK_HEAD", "MERGE_MSG", "MERGE_MODE"]) {
        const file = execFileSync("git", ["rev-parse", "--git-path", marker], { encoding: "utf8" }).trim();
        fs.writeFileSync(file, "");
      }
      console.error("hook rejected token=example-private-value");
      process.exitCode = 1;
    `,
    );

    assert.throws(
      () => applyTree(cwd, base, tree, "任务摘要\n"),
      (error: Error) => {
        assert.ok(error.message.includes(`${cwd} is unchanged.`));
        assert.ok(error.message.includes("hook rejected token=[REDACTED]"));
        assert.ok(!error.message.includes("example-private-value"));
        return true;
      },
    );
    assert.deepEqual(state(cwd), before);
    assert.equal(fs.readFileSync(path.join(cwd, "existing/untracked"), "utf8"), "keep untracked\n");
    for (const removed of ["new", "existing/deep"]) {
      assert.equal(fs.existsSync(path.join(cwd, removed)), false);
    }
    assert.deepEqual(fs.readdirSync(path.join(cwd, "empty")), []);
    for (const marker of ["CHERRY_PICK_HEAD", "MERGE_MSG", "MERGE_MODE"]) {
      const file = mustGit(cwd, ["rev-parse", "--git-path", marker]).trim();
      assert.equal(fs.existsSync(path.resolve(cwd, file)), false);
    }
  });
}

test("提交钩子失败时脱敏专用环境中的裸密钥值", (t) => {
  const { cwd, hooks, base, tree } = pendingPatch(t);
  const secret = "private-hook-fixture";
  fakeBin(
    hooks,
    "pre-commit",
    `
    console.error(process.env.HOOK_SECRET, process.env.HOOK_LABEL, process.env.SHORT_SECRET);
    process.exitCode = 1;
  `,
  );

  assert.throws(
    () =>
      applyTree(cwd, base, tree, "apply task", {
        env: { HOOK_SECRET: secret, HOOK_LABEL: "public-label", SHORT_SECRET: "abc" },
      }),
    (error: Error) => {
      assert.ok(!error.message.includes(secret));
      assert.match(error.message, /\[REDACTED\] public-label abc/);
      return true;
    },
  );
});

test("回滚遇到非空目录的 EEXIST 时继续恢复任务改动", (t) => {
  const { cwd, hooks, indexFile } = repo(t);
  write(cwd, "shared", "base\n");
  const base = commit(cwd, "base");
  write(cwd, "shared", "patch\n");
  const dir = path.join(cwd, "new");
  fs.mkdirSync(dir);
  write(cwd, "new/task");
  const tree = netTree(cwd, indexFile);
  mustGit(cwd, ["restore", "shared"]);
  fs.rmSync(dir, { recursive: true });
  const before = state(cwd);

  fakeBin(
    hooks,
    "pre-commit",
    `
    import fs from "node:fs";
    fs.writeFileSync("new/untracked", "keep");
    process.exitCode = 1;
  `,
  );
  const rmdirSync = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (target: fs.PathLike) => {
    if (target === dir)
      throw Object.assign(new Error("Directory is not empty"), { code: "EEXIST" });
    return rmdirSync(target);
  });

  assert.throws(
    () => applyTree(cwd, base, tree, "apply task"),
    /git commit failed; .* is unchanged/,
  );
  assert.equal(fs.readFileSync(path.join(dir, "untracked"), "utf8"), "keep");
  fs.unlinkSync(path.join(dir, "untracked"));
  assert.deepEqual(state(cwd), before);
});

test("文件和目录冲突时回滚 Git 移出的冲突文件", (t) => {
  const { cwd, indexFile } = repo(t);
  const base = commit(cwd, "base");
  write(cwd, "shape", "task file\n");
  const tree = netTree(cwd, indexFile);
  fs.unlinkSync(path.join(cwd, "shape"));
  fs.mkdirSync(path.join(cwd, "shape"));
  write(cwd, "shape/tracked");
  commit(cwd, "source directory");
  write(cwd, "shape/untracked", "保留\n");
  const before = state(cwd);

  assert.throws(() => applyTree(cwd, base, tree, "任务摘要\n"), /Conflicts: shape~/);
  assert.deepEqual(state(cwd), before);
  assert.equal(fs.readFileSync(path.join(cwd, "shape/untracked"), "utf8"), "保留\n");
});
