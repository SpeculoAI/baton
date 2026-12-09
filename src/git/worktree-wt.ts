import crossSpawn from "cross-spawn";
import { z } from "zod";

import { mustGit } from "#src/git/git";
import {
  worktreeRemovalProblems,
  type WorktreeProvider,
  type WorktreeProviderName,
} from "#src/git/worktree-git";
import { which } from "#src/shared/process";

const providerName: WorktreeProviderName = "worktrunk";
const listSchema = z.object({
  schema: z.literal(2),
  items: z.array(z.object({ branch: z.string(), worktree_path: z.string().optional() })),
});

function branchOperand(branch: string): string {
  if (!branch || branch.startsWith("-")) throw new Error(`Invalid worktree branch: ${branch}`);
  return branch;
}

function parseList(stdout: string) {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch (error) {
    throw new Error("wt list returned invalid JSON", { cause: error });
  }
  const result = listSchema.safeParse(json);
  if (!result.success)
    throw new Error("wt list output does not match schema v2", { cause: result.error });
  return result.data.items;
}

export function createWorktrunkProvider(env: NodeJS.ProcessEnv = process.env): WorktreeProvider {
  const bin = which(["wt"], env);

  function run(repo: string, command: string, args: string[]): string {
    if (!bin) throw new Error("wt executable not found on PATH");

    const result = crossSpawn.sync(bin, ["-C", repo, command, ...args], {
      encoding: "utf8",
      env,
      timeout: 600_000,
    });
    if (result.error || result.status !== 0) {
      const output = (result.stderr || result.stdout || "").trim();
      const failure = result.error?.message;
      const detail = [failure, output].filter(Boolean).join("\n");
      throw new Error(
        `wt ${command} failed: ${detail || result.signal || `exit ${result.status}`}`,
      );
    }
    return result.stdout;
  }

  function removeBranch(repo: string, branch: string): string | null {
    try {
      run(repo, "remove", [branchOperand(branch), "--foreground", "--force", "--force-delete"]);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  return {
    name: providerName,
    create({ repo, branch, base }) {
      const targetBranch = branchOperand(branch);
      const baseSha = mustGit(repo, ["rev-parse", base]).trim();
      run(repo, "switch", ["--create", targetBranch, `--base=${baseSha}`, "--no-cd"]);

      try {
        const items = parseList(run(repo, "list", ["--format=json"]));
        const worktreePath = items.find(
          (item) => item.branch === branch && item.worktree_path,
        )?.worktree_path;
        if (!worktreePath)
          throw new Error(`wt list returned no worktree path for branch ${branch}`);
        return { provider: providerName, path: worktreePath, branch, baseSha };
      } catch (error) {
        const rollback = removeBranch(repo, branch);
        if (rollback)
          throw new Error(`${String(error)}; rollback failed: ${rollback}`, { cause: error });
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
