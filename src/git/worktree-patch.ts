import fs from "node:fs";
import path from "node:path";

import { git, headSha, mustGit, mustGitRaw } from "#src/git/git";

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

/** 将任务树作为一个提交三方合并到源仓库当前分支。 */
export function applyTree(
  repo: string,
  base: string,
  tree: string,
  message: string,
): { commit: string; files: string[] } | null {
  const files = changedPaths(repo, base, tree);
  if (!files.length) return null;
  const blocker = applyBlocker(repo, files);
  if (blocker) throw new Error(blocker);
  const squash = mustGit(repo, ["commit-tree", tree, "-p", base, "-F", "-"], {
    input: message,
  }).trim();
  const picked = git(repo, ["cherry-pick", "--cleanup=verbatim", squash]);
  if (picked.status !== 0) {
    const conflicts = git(repo, ["diff", "--name-only", "--diff-filter=U", "-z"])
      .stdout.split("\0")
      .filter(Boolean);
    git(repo, ["cherry-pick", "--abort"]);
    const detail = (picked.stderr || picked.stdout).trim();
    throw new Error(
      `cherry-pick failed and was aborted; ${repo} is unchanged.${conflicts.length ? ` Conflicts: ${conflicts.join(", ")}.` : ""} ${detail}`.trim(),
    );
  }
  return { commit: headSha(repo), files };
}
