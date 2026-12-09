import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { git, headSha, mustGit, resolveRepoRoot } from "#src/git/git";

export type WorktreeProviderName = "worktrunk" | "git";
export type CreatedWorktree = {
  provider: WorktreeProviderName;
  path: string;
  branch: string;
  baseSha: string;
};
export type CreateWorktreeInput = {
  repo: string;
  name: string;
  branch: string;
  base: string;
  worktreesDir: string;
};
export type RemoveWorktreeInput = { repo: string; path: string; branch: string };
export type WorktreeProvider = {
  readonly name: WorktreeProviderName;
  create(input: CreateWorktreeInput): CreatedWorktree;
  remove(input: RemoveWorktreeInput): string | null;
};

function gitWorktreeRepoDir(repo: string, worktreesDir: string): string {
  const realRepo = fs.realpathSync.native(repo);
  const slug = path.basename(realRepo).replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";
  const hash = createHash("sha256").update(realRepo).digest("hex").slice(0, 8);
  return path.resolve(worktreesDir, `${slug}-${hash}`);
}

export function gitWorktreePath(repo: string, worktreesDir: string, name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..")
    throw new Error(`Invalid worktree name: ${name}`);
  return path.join(gitWorktreeRepoDir(repo, worktreesDir), name);
}

export function worktreeBranchOperand(branch: string): string {
  if (!branch || branch.startsWith("-")) throw new Error(`Invalid worktree branch: ${branch}`);
  return branch;
}

function resolveFuturePath(candidate: string): string {
  if (fs.lstatSync(candidate, { throwIfNoEntry: false })) return fs.realpathSync.native(candidate);
  const parent = path.dirname(candidate);
  if (parent === candidate) return candidate;
  return path.join(resolveFuturePath(parent), path.basename(candidate));
}

function assertOutsideRepo(repo: string, worktreePath: string): void {
  const realRepo = fs.realpathSync.native(resolveRepoRoot(repo));
  const relative = path.relative(realRepo, resolveFuturePath(worktreePath));
  const outside =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (!outside) throw new Error(`Worktree must be outside the repository: ${worktreePath}`);
}

export function worktreeRemovalProblems({
  repo,
  path: worktreePath,
  branch,
}: RemoveWorktreeInput): string[] {
  const problems: string[] = [];
  if (fs.existsSync(worktreePath)) problems.push(`${worktreePath} still exists`);
  const ref = git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (ref.status === 0) problems.push(`branch ${branch} still exists`);
  if (ref.status !== 0 && ref.status !== 1)
    problems.push(
      `Cannot verify branch ${branch}: ${(ref.stderr || ref.stdout).trim() || `exit ${ref.status}`}`,
    );
  return problems;
}

function removeEmptyWorktreeParents(repo: string, worktreePath: string): string | null {
  if (!path.isAbsolute(worktreePath)) return null;
  const repoDir = path.dirname(path.normalize(worktreePath));
  const worktreesDir = path.dirname(repoDir);
  try {
    // 旧任务及 Worktrunk 回退也会走 Git 清理，只回收 Git provider 布局的父目录。
    if (
      path.basename(worktreesDir) !== "worktrees" ||
      repoDir !== gitWorktreeRepoDir(repo, worktreesDir) ||
      !fs.lstatSync(worktreesDir, { throwIfNoEntry: false })?.isDirectory()
    )
      return null;

    for (const dir of [repoDir, worktreesDir]) {
      try {
        if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      }
    }
    return null;
  } catch (error) {
    return `Could not remove empty worktree parents: ${String(error)}`;
  }
}

function removeGitWorktree(input: RemoveWorktreeInput): string | null {
  const { repo, path: worktreePath, branch } = input;
  const errors: string[] = [];
  const runCleanup = (args: string[]) => {
    const result = git(repo, args);
    if (result.status !== 0)
      errors.push(`git ${args.slice(0, 2).join(" ")}: ${(result.stderr || result.stdout).trim()}`);
  };
  runCleanup(["worktree", "remove", "--force", "--", worktreePath]);

  // Windows 可能要等最后一个句柄关闭后才会释放待删除的目录。
  for (
    let retry = 0;
    process.platform === "win32" && retry < 20 && fs.existsSync(worktreePath);
    retry++
  ) {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // 句柄仍被占用，稍后重试。
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }

  // 目录已消失时，先清理登记，才能删除仍被登记占用的分支。
  runCleanup(["worktree", "prune"]);
  runCleanup(["branch", "-D", "--", branch]);

  const problems = worktreeRemovalProblems(input);
  if (problems.length) return [...errors, ...problems].join("; ");
  return removeEmptyWorktreeParents(repo, worktreePath);
}

export const gitWorktreeProvider: WorktreeProvider = {
  name: "git",
  create({ repo, name, branch, base, worktreesDir }) {
    const targetBranch = worktreeBranchOperand(branch);
    const worktreePath = gitWorktreePath(repo, worktreesDir, name);
    if (fs.lstatSync(worktreePath, { throwIfNoEntry: false }))
      throw new Error(`Worktree path already exists: ${worktreePath}`);

    assertOutsideRepo(repo, worktreePath);
    mustGit(repo, ["worktree", "add", "-b", targetBranch, "--", worktreePath, base]);

    try {
      const baseSha = headSha(worktreePath);
      const gitDir = path.resolve(
        worktreePath,
        mustGit(worktreePath, ["rev-parse", "--git-dir"]).trim(),
      );
      fs.writeFileSync(
        path.join(gitDir, "baton.json"),
        JSON.stringify({
          name,
          branch,
          base_sha: baseSha,
          created_at: new Date().toISOString(),
        }),
      );
      return { provider: "git", path: worktreePath, branch, baseSha };
    } catch (error) {
      const problems = removeGitWorktree({ repo, path: worktreePath, branch });
      if (problems)
        throw new Error(`${String(error)}; rollback failed: ${problems}`, { cause: error });
      throw error;
    }
  },
  remove: removeGitWorktree,
};
