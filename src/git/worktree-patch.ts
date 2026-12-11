import fs from "node:fs";
import path from "node:path";

import { git, headSha, mustGit, mustGitRaw } from "#src/git/git";
import { redact } from "#src/shared/redact";

export function forkPoint(sourceRepo: string, branch: string, recorded?: string): string {
  if (recorded) return recorded;
  const ran = git(sourceRepo, ["merge-base", branch, "HEAD"]);
  if (ran.status !== 0 || !ran.stdout.trim())
    throw new Error(
      `Cannot find where ${branch} forked from; no base_sha recorded and merge-base failed.`,
    );
  return ran.stdout.trim();
}

const LEGACY_MARKER = Buffer.from(".baton-worktree.json");

/** 用临时索引读取工作树相对于 HEAD 的净状态。 */
export function netTree(worktreePath: string, indexFile: string): string {
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    mustGit(worktreePath, ["read-tree", "HEAD"], { env });
    const status = mustGitRaw(
      worktreePath,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
      { env },
    );
    const removals: Buffer[] = [];
    const updates: Buffer[] = [];
    // 保留原始路径字节和 NUL 分隔符，避免重新编码文件名。
    for (
      let start = 0, end = status.indexOf(0);
      end !== -1;
      start = end + 1, end = status.indexOf(0, start)
    ) {
      const entry = status.subarray(start, end + 1);
      const file = entry.subarray(3, -1);
      if (file.equals(LEGACY_MARKER) || (entry[0] === 0x3f && file.at(-1) === 0x2f)) continue;
      const paths = entry[1] === 0x44 ? removals : updates;
      paths.push(entry.subarray(3));
    }
    // 文件和目录互换时，先清除所有旧索引项。
    if (removals.length)
      mustGitRaw(worktreePath, ["update-index", "--force-remove", "-z", "--stdin"], {
        env,
        input: Buffer.concat(removals),
      });
    if (updates.length)
      mustGitRaw(worktreePath, ["update-index", "--add", "-z", "--stdin"], {
        env,
        input: Buffer.concat(updates),
      });
    return mustGit(worktreePath, ["write-tree"], { env }).trim();
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

export function diffTrees(cwd: string, base: string, tree: string, stat = false): string {
  return mustGit(cwd, ["diff", stat ? "--stat" : "--binary", base, tree]);
}

/** 关闭重命名检测，以便同时检查旧路径和新路径。 */
function changedPaths(cwd: string, base: string, tree: string): string[] {
  return mustGit(cwd, ["diff", "--name-only", "--no-renames", "-z", base, tree])
    .split("\0")
    .filter(Boolean);
}

const IN_PROGRESS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

function applyBlocker(repo: string, files: string[]): string | null {
  for (const name of IN_PROGRESS) {
    if (
      fs.existsSync(path.resolve(repo, mustGit(repo, ["rev-parse", "--git-path", name]).trim()))
    ) {
      return `${repo} is in the middle of a merge, rebase, cherry-pick or revert (${name}); finish or abort it first.`;
    }
  }
  if (git(repo, ["diff", "--cached", "--quiet"]).status !== 0)
    return `Staged changes in ${repo}; commit or unstage them first.`;
  // porcelain v1 -z 额外为重命名或复制记录提供一个来源路径字段。
  const fields = mustGit(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split(
    "\0",
  );
  const dirty = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    dirty.add(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") dirty.add(fields[++i]!);
  }
  const overlap = files.filter((file) => dirty.has(file));
  return overlap.length
    ? `Uncommitted or untracked files in ${repo} overlap the task's changes: ${overlap.join(", ")}. Commit, stash or move them first.`
    : null;
}

export function formatCommitMessage(repo: string, body: string, trailers: string[]): string {
  const cleanBody = body.replace(/(?:\r?\n[ \t]*)+$/, "");
  const commentChar = Array.from({ length: 127 }, (_, i) => String.fromCharCode(i + 1)).find(
    (char) => !/[\s"\\]/.test(char) && !cleanBody.includes(char),
  );
  if (!commentChar)
    throw new Error("No unused single-byte Git comment character in commit message.");
  return mustGit(
    repo,
    [
      "-c",
      `core.commentChar=${commentChar}`,
      "interpret-trailers",
      "--no-divider",
      "--where",
      "end",
      "--if-exists",
      "add",
      ...trailers.flatMap((trailer) => ["--trailer", trailer.trim()]),
    ],
    { input: `${cleanBody}\n` },
  );
}

function gitForPaths(repo: string, args: string[], files: string[]): string {
  const output: string[] = [];
  // 按字节分批，避免大量长路径超过命令行参数限制。
  const maxChunkBytes = 12 * 1024;
  let chunk: string[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1;
    if (chunk.length && bytes + size > maxChunkBytes) {
      output.push(mustGit(repo, ["--literal-pathspecs", ...args, "--", ...chunk]));
      chunk = [];
      bytes = 0;
    }
    chunk.push(file);
    bytes += size;
  }
  if (chunk.length) output.push(mustGit(repo, ["--literal-pathspecs", ...args, "--", ...chunk]));
  return output.join("");
}

function headPaths(repo: string, files: string[]): Set<string> {
  const matching = new Set(
    gitForPaths(repo, ["ls-tree", "-r", "--name-only", "-z", "HEAD"], files).split("\0"),
  );
  return new Set(files.filter((file) => matching.has(file)));
}

function missingParentDirs(repo: string, files: string[], existedInHead: Set<string>): string[] {
  const missing = new Set<string>();
  for (const file of files) {
    if (existedInHead.has(file)) continue;
    for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
      if (missing.has(dir) || fs.existsSync(path.join(repo, dir))) break;
      missing.add(dir);
    }
  }
  return [...missing].sort((a, b) => b.split("/").length - a.split("/").length);
}

function worktreeEntry(repo: string, file: string): fs.Stats | undefined {
  // 逐层检查，避免回滚沿着符号链接删除其他路径。
  let current = repo;
  const parts = file.split("/");
  for (const parent of parts.slice(0, -1)) {
    current = path.join(current, parent);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return;
  }
  return fs.lstatSync(path.join(current, parts.at(-1)!), { throwIfNoEntry: false });
}

function stagedPaths(repo: string): string[] {
  return mustGit(repo, ["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"])
    .split("\0")
    .filter(Boolean);
}

function rollbackPaths(
  repo: string,
  files: string[],
  existedInHead: Set<string>,
  createdDirs: string[],
): void {
  for (const name of ["CHERRY_PICK_HEAD", "MERGE_MSG", "MERGE_MODE"]) {
    const marker = mustGit(repo, ["rev-parse", "--git-path", name]).trim();
    fs.rmSync(path.resolve(repo, marker), { force: true });
  }
  gitForPaths(repo, ["reset", "-q", "HEAD"], files);
  for (const file of files) {
    if (existedInHead.has(file)) continue;
    const entry = worktreeEntry(repo, file);
    if (entry && !entry.isDirectory()) {
      fs.rmSync(path.join(repo, file), { force: true, recursive: true });
    }
  }
  for (const dir of createdDirs) {
    if (!worktreeEntry(repo, dir)?.isDirectory()) continue;
    try {
      fs.rmdirSync(path.join(repo, dir));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
  // 先清理新增文件，再恢复原有布局。回滚时避免 post-checkout 修改工作树。
  gitForPaths(
    repo,
    ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "HEAD"],
    files.filter((file) => existedInHead.has(file)),
  );
}

/** 将任务树作为一个提交三方合并到源仓库当前分支。 */
export function applyTree(
  repo: string,
  base: string,
  tree: string,
  message: string,
  options?: { env?: Record<string, string> },
): { commit: string; files: string[] } | null {
  const files = changedPaths(repo, base, tree);
  if (!files.length) return null;
  const blocker = applyBlocker(repo, files);
  if (blocker) throw new Error(blocker);
  const taskPaths = new Set(files);
  const existedInHead = headPaths(repo, files);
  const createdDirs = missingParentDirs(repo, files, existedInHead);
  const rollback = (staged: string[], failure: string, detail: string, conflicts = "") => {
    try {
      // 三方合并可能把变化移到任务原路径之外。
      const extra = headPaths(
        repo,
        staged.filter((file) => !taskPaths.has(file)),
      );
      rollbackPaths(repo, staged, new Set([...existedInHead, ...extra]), createdDirs);
    } catch (error) {
      throw new Error(
        `${failure}; rollback in ${repo} failed.${conflicts} ${detail} ${redact(String(error))}`.trim(),
      );
    }
  };
  const squash = mustGit(repo, ["commit-tree", tree, "-p", base, "-F", "-"], {
    input: message,
  }).trim();
  const picked = git(repo, ["cherry-pick", "--no-commit", squash]);
  if (picked.status !== 0) {
    const conflicts = git(repo, ["diff", "--name-only", "--diff-filter=U", "-z"])
      .stdout.split("\0")
      .filter(Boolean);
    const conflictDetail = conflicts.length ? ` Conflicts: ${redact(conflicts.join(", "))}.` : "";
    const detail = redact((picked.stderr || picked.stdout).trim());
    if (git(repo, ["cherry-pick", "--abort"]).status !== 0) {
      rollback(stagedPaths(repo), "cherry-pick failed", detail, conflictDetail);
    }
    throw new Error(
      `cherry-pick failed and was aborted; ${repo} is unchanged.${conflictDetail} ${detail}`.trim(),
    );
  }
  const staged = stagedPaths(repo);
  const committed = git(repo, ["commit", "--cleanup=verbatim", "-F", "-"], {
    input: message,
    env: options?.env,
  });
  if (committed.status !== 0) {
    const failure = "git commit failed";
    const detail = redact(
      [committed.stderr, committed.stdout].filter(Boolean).join("\n").trim(),
      options?.env,
    );
    rollback(staged, failure, detail);
    throw new Error(`${failure}; ${repo} is unchanged. ${detail}`.trim());
  }
  return { commit: headSha(repo), files };
}
