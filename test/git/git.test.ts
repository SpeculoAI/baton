import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, unlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  assertNotNestedWorktree,
  git,
  gitChanges,
  gitRaw,
  gitSnapshot,
  headSha,
  mustGit,
  mustGitRaw,
  pathsSinceBaseline,
  resolveRepoRoot,
} from "#src/git/git";
import { which } from "#src/shared/process";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "baton-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("which follows PATH and only finds runnable files", (t) => {
  const cwd = tempDir(t);
  const bin = path.join(cwd, "bin");
  const windows = process.platform === "win32";
  mkdirSync(bin);
  mkdirSync(path.join(bin, windows ? "directory.exe" : "directory"));
  const executable = path.join(bin, windows ? "runner.cmd" : "runner");
  writeFileSync(executable, "", { mode: 0o755 });
  writeFileSync(path.join(bin, "ignored.txt"), "");
  if (windows) writeFileSync(path.join(bin, "runner"), "");
  const dirs = [path.join(cwd, "missing"), bin].join(path.delimiter);
  const env = windows ? { Path: dirs, Pathext: ".TXT;.EXE;.CMD" } : { PATH: dirs };
  assert.equal(which(["ignored", "directory", "missing", "runner"], env), executable);
  assert.equal(which(["ignored", "directory", "missing"], env), null);
  assert.equal(which(["runner"], {}), null);
});

test("git and mustGit pass text input and environment overrides", (t) => {
  const cwd = tempDir(t);
  const options = {
    env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "baton.test", GIT_CONFIG_VALUE_0: "值" },
    timeout: 5000,
  };
  const args = ["config", "--get", "baton.test"];
  assert.deepEqual(git(cwd, args, options), { status: 0, stdout: "值\n", stderr: "" });
  assert.equal(mustGit(cwd, args, options), "值\n");

  const input = "文本\n";
  writeFileSync(path.join(cwd, "input.txt"), input);
  assert.equal(
    mustGit(cwd, ["hash-object", "--stdin"], { input }),
    execFileSync("git", ["hash-object", "input.txt"], { cwd, encoding: "utf8" }),
  );
});

test("gitRaw and mustGitRaw preserve binary input and NUL-delimited output", (t) => {
  const cwd = tempDir(t);
  execFileSync("git", ["init"], { cwd });
  const input = Buffer.from([0xff, 0, 0xfe]);
  const oid = mustGitRaw(cwd, ["hash-object", "-w", "--stdin"], { input }).toString("utf8").trim();
  assert.deepEqual(mustGitRaw(cwd, ["cat-file", "blob", oid]), input);

  writeFileSync(path.join(cwd, "a space.txt"), "");
  writeFileSync(path.join(cwd, "b.txt"), "");
  execFileSync("git", ["add", "."], { cwd });
  const args = ["ls-files", "-z"];
  const raw = gitRaw(cwd, args);
  assert.equal(raw.status, 0);
  assert.equal(raw.stderr, "");
  assert.ok(Buffer.isBuffer(raw.stdout));
  assert.ok(Buffer.isBuffer(mustGitRaw(cwd, args)));
  assert.deepEqual(raw.stdout, Buffer.from("a space.txt\0b.txt\0"));
  assert.deepEqual(mustGitRaw(cwd, args), raw.stdout);
});

test("Git wrappers report failure and prefer stderr in thrown errors", (t) => {
  const cwd = tempDir(t);
  const args = ["rev-parse", "HEAD"];
  const text = git(cwd, args);
  const raw = gitRaw(cwd, args);
  assert.notEqual(text.status, 0);
  assert.equal(raw.status, text.status);
  assert.ok(text.stderr.trim());
  assert.equal(raw.stderr, text.stderr);
  assert.throws(() => mustGit(cwd, args), {
    message: `git rev-parse failed: ${text.stderr.trim()}`,
  });
  assert.throws(() => mustGitRaw(cwd, args), {
    message: `git rev-parse failed: ${raw.stderr.trim()}`,
  });
});

test("repository helpers resolve HEAD and root and reject a linked worktree", (t) => {
  const cwd = tempDir(t);
  const repo = path.join(cwd, "repo");
  const linked = path.join(cwd, "linked");
  mkdirSync(repo);
  execFileSync("git", ["init"], { cwd: repo });
  execFileSync(
    "git",
    [
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=t",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: repo },
  );
  const nested = path.join(repo, "nested");
  mkdirSync(nested);
  execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: repo });

  assert.equal(
    headSha(nested),
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(),
  );
  assert.equal(realpathSync.native(resolveRepoRoot(nested)), realpathSync.native(repo));
  assert.doesNotThrow(() => assertNotNestedWorktree(repo));
  assert.throws(() => assertNotNestedWorktree(linked), /Already in a linked worktree/);
  assert.throws(() => assertNotNestedWorktree(cwd), /Current directory is not a git repository/);
  assert.throws(() => resolveRepoRoot(cwd), /Current directory is not a git repository/);

  const superproject = path.join(cwd, "superproject");
  const submodule = path.join(superproject, "submodule");
  execFileSync("git", ["init", "-q", superproject], { cwd });
  execFileSync("git", ["worktree", "add", "-q", "--detach", submodule], { cwd: repo });
  execFileSync(
    "git",
    ["update-index", "--add", "--cacheinfo", `160000,${headSha(repo)},submodule`],
    { cwd: superproject },
  );
  assert.doesNotThrow(() => assertNotNestedWorktree(submodule));
});

test("gitChanges reports only paths whose porcelain line changed", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "a.txt"), "one\n");
  git(["add", "a.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  const before = gitSnapshot(cwd);
  writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");
  writeFileSync(path.join(cwd, "b.txt"), "new\n");
  const after = gitSnapshot(cwd);
  const changes = gitChanges(cwd, before, after);
  assert.ok(changes);
  assert.equal(changes.files_changed, 2);
  assert.ok(changes.insertions >= 1);
  assert.match(changes.diff_stat, /a\.txt/);
  assert.match(changes.diff_stat, /b\.txt \| untracked \+1/);
  rmSync(cwd, { recursive: true, force: true });
});

test("gitChanges detects content edits to files that stay untracked", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "u.txt"), "aaa\n");
  const before = gitSnapshot(cwd);
  writeFileSync(path.join(cwd, "u.txt"), "aaa\nbbb\nccc\n");
  const after = gitSnapshot(cwd);
  const changes = gitChanges(cwd, before, after);
  assert.ok(changes);
  assert.equal(changes.files_changed, 1);
  assert.ok(changes.insertions >= 2);
  assert.match(changes.diff_stat, /u\.txt \| untracked/);
  rmSync(cwd, { recursive: true, force: true });
});

test("gitChanges detects dirty tracked edits and changes in nested untracked dirs (issue #30)", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "README.md"), "# Init\n");
  git(["add", "README.md"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

  // 1. Pre-dirty a tracked file
  writeFileSync(path.join(cwd, "README.md"), "# Init\npre-edit line\n");

  // 2. Create nested untracked dir with files
  mkdirSync(path.join(cwd, "services/sandbox-gateway/nginx"), { recursive: true });
  writeFileSync(path.join(cwd, "services/sandbox-gateway/docker-compose.yml"), "version: 3\n");
  writeFileSync(path.join(cwd, "services/sandbox-gateway/nginx/conf.txt"), "server {}\n");

  const before = gitSnapshot(cwd);

  // 3. Worker modifies dirty tracked file again
  writeFileSync(path.join(cwd, "README.md"), "# Init\npre-edit line\nworker line\n");

  // 4. Worker adds a new file in untracked dir
  mkdirSync(path.join(cwd, "services/sandbox-gateway/frpc"), { recursive: true });
  writeFileSync(
    path.join(cwd, "services/sandbox-gateway/frpc/frpc.toml"),
    "server_addr = 127.0.0.1\n",
  );

  // 5. Worker renames conf.txt to template.txt (delete old, add new)
  unlinkSync(path.join(cwd, "services/sandbox-gateway/nginx/conf.txt"));
  writeFileSync(
    path.join(cwd, "services/sandbox-gateway/nginx/template.txt"),
    "server template {}\n",
  );

  const after = gitSnapshot(cwd);
  const changes = gitChanges(cwd, before, after);
  assert.ok(changes);

  // docker-compose.yml unchanged, so 4 files changed:
  // README.md, frpc.toml, conf.txt (deleted), template.txt (added)
  assert.equal(changes.files_changed, 4);
  assert.match(changes.diff_stat, /README\.md/);
  assert.match(changes.diff_stat, /services\/sandbox-gateway\/frpc\/frpc\.toml \| untracked \+1/);
  assert.match(
    changes.diff_stat,
    /services\/sandbox-gateway\/nginx\/template\.txt \| untracked \+1/,
  );
  assert.match(
    changes.diff_stat,
    /services\/sandbox-gateway\/nginx\/conf\.txt \| untracked deleted/,
  );
  rmSync(cwd, { recursive: true, force: true });
});

test("gitSnapshot includes HEAD", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "a.txt"), "one\n");
  git(["add", "a.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  const snap = gitSnapshot(cwd);
  assert.ok(snap?.head);
  assert.match(snap!.head!, /^[0-9a-f]{40}$/);
  rmSync(cwd, { recursive: true, force: true });
});

test("pathsSinceBaseline includes committed files after clean worktree", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "ok.txt"), "ok\n");
  git(["add", "ok.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  const baseline = gitSnapshot(cwd)!;
  writeFileSync(path.join(cwd, "leak.txt"), "leak\n");
  git(["add", "leak.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "leak"]);
  const current = gitSnapshot(cwd)!;
  assert.equal(current.porcelain.size, 0);
  const paths = pathsSinceBaseline(cwd, baseline, current);
  assert.ok(paths.includes("leak.txt"));
  rmSync(cwd, { recursive: true, force: true });
});

test("pathsSinceBaseline: pre-dirty unchanged excluded; content change included", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "a.txt"), "one\n");
  writeFileSync(path.join(cwd, "b.txt"), "b\n");
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  writeFileSync(path.join(cwd, "a.txt"), "one\ndirty\n");
  writeFileSync(path.join(cwd, "b.txt"), "b\ndirty\n");
  const baseline = gitSnapshot(cwd)!;
  writeFileSync(path.join(cwd, "b.txt"), "b\ndirty\nchanged\n");
  const current = gitSnapshot(cwd)!;
  const paths = pathsSinceBaseline(cwd, baseline, current);
  assert.equal(paths.includes("a.txt"), false);
  assert.equal(paths.includes("b.txt"), true);
  rmSync(cwd, { recursive: true, force: true });
});

test("gitSnapshot digests resolve against repo root when cwd is subdirectory", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  mkdirSync(path.join(cwd, "pkg"));
  writeFileSync(path.join(cwd, "pkg", "a.ts"), "one\n");
  git(["add", "pkg/a.ts"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  writeFileSync(path.join(cwd, "pkg", "a.ts"), "one\ndirty\n");
  const sub = path.join(cwd, "pkg");
  const snap = gitSnapshot(sub)!;
  assert.ok(snap.digests.get("pkg/a.ts"), "digest must be keyed by repo-root-relative path");
  rmSync(cwd, { recursive: true, force: true });
});

test("pathsSinceBaseline: rename lists both paths; delete listed", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  writeFileSync(path.join(cwd, "old.txt"), "x\n");
  writeFileSync(path.join(cwd, "gone.txt"), "g\n");
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
  const baseline = gitSnapshot(cwd)!;
  git(["mv", "old.txt", "new.txt"]);
  git(["rm", "gone.txt"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "move"]);
  const current = gitSnapshot(cwd)!;
  const paths = pathsSinceBaseline(cwd, baseline, current);
  assert.ok(paths.includes("old.txt"));
  assert.ok(paths.includes("new.txt"));
  assert.ok(paths.includes("gone.txt"));
  rmSync(cwd, { recursive: true, force: true });
});

test("gitChanges excludes pre-dirty files committed verbatim when HEAD moves (issue #137)", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "tracked.txt"), "base\n");
    git(["add", "tracked.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

    // Baseline already has modified tracked file + untracked file (--allow-dirty).
    writeFileSync(path.join(cwd, "tracked.txt"), "base\ndirty\n");
    writeFileSync(path.join(cwd, "pre-new.txt"), "hello\nworld\n");
    const before = gitSnapshot(cwd)!;

    // Host commits baseline files verbatim during the turn; worker makes no edits.
    git(["add", "."]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "host commit"]);
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.equal(changes.files_changed, 0);
    assert.equal(changes.insertions, 0);
    assert.equal(changes.deletions, 0);
    assert.doesNotMatch(changes.diff_stat, /untracked deleted/);
    assert.deepEqual(changes.head_changed, { from: before.head, to: after.head });
    assert.match(changes.diff_stat, /HEAD moved/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitChanges counts real turn edits committed during the turn when HEAD moves (issue #137)", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "base.txt"), "one\n");
    writeFileSync(path.join(cwd, "pre-dirty.txt"), "keep\n");
    git(["add", "."]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

    writeFileSync(path.join(cwd, "pre-dirty.txt"), "keep\npre-change\n");
    writeFileSync(path.join(cwd, "pre-untracked.txt"), "already here\n");
    const before = gitSnapshot(cwd)!;

    // Host commits baseline dirty files, and worker also edits base.txt + adds worker.txt (both committed).
    writeFileSync(path.join(cwd, "base.txt"), "one\ntwo\nthree\n");
    writeFileSync(path.join(cwd, "worker.txt"), "w1\nw2\n");
    git(["add", "."]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "mixed commit"]);
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.equal(changes.files_changed, 2);
    assert.equal(changes.insertions, 4);
    assert.equal(changes.deletions, 0);
    assert.doesNotMatch(changes.diff_stat, /untracked deleted/);
    assert.doesNotMatch(changes.diff_stat, /pre-dirty\.txt/);
    assert.doesNotMatch(changes.diff_stat, /pre-untracked\.txt/);
    assert.match(changes.diff_stat, /base\.txt/);
    assert.match(changes.diff_stat, /worker\.txt/);
    assert.deepEqual(changes.head_changed, { from: before.head, to: after.head });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitChanges distinguishes committed vs truly deleted vs new untracked files when HEAD moves", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "a.txt"), "init\n");
    git(["add", "a.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

    writeFileSync(path.join(cwd, "committed-u.txt"), "stay\n");
    writeFileSync(path.join(cwd, "deleted-u.txt"), "bye\n");
    const before = gitSnapshot(cwd)!;

    git(["add", "committed-u.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "commit one"]);
    unlinkSync(path.join(cwd, "deleted-u.txt"));
    writeFileSync(path.join(cwd, "fresh-u.txt"), "line1\nline2\n");
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.equal(changes.files_changed, 2);
    assert.equal(changes.insertions, 2);
    assert.equal(changes.deletions, 0);
    assert.doesNotMatch(changes.diff_stat, /committed-u\.txt \| untracked deleted/);
    assert.match(changes.diff_stat, /deleted-u\.txt \| untracked deleted/);
    assert.match(changes.diff_stat, /fresh-u\.txt \| untracked \+2/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitChanges does not report 1 file / 0 lines when a pre-dirty tracked file is reverted to HEAD", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "a.txt"), "clean\n");
    git(["add", "a.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

    writeFileSync(path.join(cwd, "a.txt"), "dirty\n");
    const before = gitSnapshot(cwd)!;

    git(["checkout", "--", "a.txt"]);
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.equal(changes.files_changed, 0);
    assert.equal(changes.insertions, 0);
    assert.equal(changes.deletions, 0);
    assert.equal(changes.diff_stat, "");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitChanges degrades safely when baseline HEAD commit is unavailable", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "a.txt"), "one\n");
    git(["add", "a.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);

    writeFileSync(path.join(cwd, "committed.txt"), "x\n");
    const beforeReal = gitSnapshot(cwd)!;
    const before = {
      ...beforeReal,
      head: "0000000000000000000000000000000000000000",
    };

    git(["add", "committed.txt"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "add"]);
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.doesNotMatch(changes.diff_stat, /untracked deleted/);
    assert.match(changes.diff_stat, /baseline commit unavailable/);
    assert.deepEqual(changes.head_changed, { from: before.head, to: after.head });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("gitChanges counts binary committed edits without NaN insertions/deletions", () => {
  const cwd = mkdtempSync(path.resolve(import.meta.dirname, "..", "tmp-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git(["init"]);
    writeFileSync(path.join(cwd, "img.bin"), Buffer.from([0, 1, 2, 3]));
    git(["add", "img.bin"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "init"]);
    const before = gitSnapshot(cwd)!;

    writeFileSync(path.join(cwd, "img.bin"), Buffer.from([0, 1, 2, 3, 4, 5]));
    git(["add", "img.bin"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "update bin"]);
    const after = gitSnapshot(cwd)!;

    const changes = gitChanges(cwd, before, after);
    assert.ok(changes);
    assert.equal(changes.files_changed, 1);
    assert.equal(changes.insertions, 0);
    assert.equal(changes.deletions, 0);
    assert.match(changes.diff_stat, /img\.bin/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
