import crossSpawn from "cross-spawn";

import { git, mustGit, mustGitRaw } from "#src/git/git";
import {
  worktreeBranchOperand,
  worktreeRemovalProblems,
  type WorktreeProvider,
  type WorktreeProviderName,
} from "#src/git/worktree-git";
import { which } from "#src/shared/process";
import { redact } from "#src/shared/redact";

const providerName: WorktreeProviderName = "worktrunk";

function branchExists(repo: string, branch: string): boolean {
  return git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}

function registeredWorktreePath(repo: string, branch: string): string {
  const listing = mustGitRaw(repo, ["worktree", "list", "--porcelain", "-z"]).toString("utf8");
  const ref = `refs/heads/${branch}`;
  for (const stanza of listing.split("\0\0")) {
    const [entry, ...attributes] = stanza.split("\0");
    if (entry?.startsWith("worktree ") && attributes.includes(`branch ${ref}`))
      return entry.slice("worktree ".length);
  }
  throw new Error(`Git has no registered worktree path for ${ref}`);
}

export function createWorktrunkProvider(env: NodeJS.ProcessEnv = process.env): WorktreeProvider {
  const bin = which(["wt"], env);

  function run(repo: string, command: string, args: string[]): void {
    if (!bin) throw new Error("wt executable not found on PATH");

    const result = crossSpawn.sync(bin, ["-C", repo, command, ...args], {
      encoding: "utf8",
      env,
      timeout: 600_000,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
      const output = (result.stderr || result.stdout || "").trim();
      const failure = result.error?.message;
      const detail = redact([failure, output].filter(Boolean).join("\n"));
      throw new Error(
        `wt ${command} failed: ${detail || result.signal || `exit ${result.status}`}`,
      );
    }
  }

  function removeBranch(repo: string, branch: string): string | null {
    try {
      run(repo, "remove", [
        worktreeBranchOperand(branch),
        "--foreground",
        "--force",
        "--force-delete",
      ]);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  return {
    name: providerName,
    create({ repo, branch, base }) {
      const targetBranch = worktreeBranchOperand(branch);
      const baseSha = mustGit(repo, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${base}^{commit}`,
      ]).trim();
      const existed = branchExists(repo, targetBranch);

      try {
        run(repo, "switch", ["--create", targetBranch, `--base=${baseSha}`, "--no-cd"]);
        const worktreePath = registeredWorktreePath(repo, targetBranch);
        return { provider: providerName, path: worktreePath, branch, baseSha };
      } catch (error) {
        if (!existed && branchExists(repo, targetBranch)) {
          const rollback = removeBranch(repo, targetBranch);
          if (rollback)
            throw new Error(`${String(error)}; rollback failed: ${rollback}`, { cause: error });
        }
        throw error;
      }
    },
    remove(input) {
      const failure = removeBranch(input.repo, input.branch);
      const problems = worktreeRemovalProblems(input);
      if (failure) problems.unshift(failure);
      return problems.length ? problems.join("; ") : null;
    },
  };
}
