import {
  gitWorktreeProvider,
  type RemoveWorktreeInput,
  type WorktreeProvider,
  type WorktreeProviderName,
} from "#src/git/worktree-git";
import { createWorktrunkProvider } from "#src/git/worktree-wt";
import { which } from "#src/shared/process";

export type {
  CreatedWorktree,
  CreateWorktreeInput,
  RemoveWorktreeInput,
  WorktreeProvider,
  WorktreeProviderName,
} from "#src/git/worktree-git";

/** 显式选择 Worktrunk 时，缺少 wt 应报告错误。 */
export function resolveWorktreeProvider(env: NodeJS.ProcessEnv = process.env): WorktreeProvider {
  const raw = env.BATON_WORKTREE_PROVIDER?.trim();
  if (raw === "git") return gitWorktreeProvider;
  if (raw && raw !== "wt" && raw !== "worktrunk") {
    throw new Error(`Invalid BATON_WORKTREE_PROVIDER: ${raw} (expected wt, worktrunk, or git).`);
  }

  if (which(["wt"], env)) return createWorktrunkProvider(env);
  if (raw) {
    throw new Error(`BATON_WORKTREE_PROVIDER=${raw} was set, but \`wt\` was not found on PATH.`);
  }
  return gitWorktreeProvider;
}

/** 按任务记录清理，兼容未记录 provider 或已卸载 wt 的任务。 */
export function removeTaskWorktree(
  input: RemoveWorktreeInput & { provider?: WorktreeProviderName; env?: NodeJS.ProcessEnv },
): string | null {
  if (input.provider === "worktrunk" && which(["wt"], input.env)) {
    return createWorktrunkProvider(input.env).remove(input);
  }
  return gitWorktreeProvider.remove(input);
}
