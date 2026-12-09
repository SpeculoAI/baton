import fs from "node:fs";
import path from "node:path";

import crossSpawn from "cross-spawn";

import { git } from "#src/git/git";
import { hasRulesyncSource, resolveRulesync, RULE_ENTRIES } from "#src/rules/rules";
import { redact } from "#src/shared/redact";

export type WorktreeRulesResult = {
  rulesync: "generated" | "skipped" | "error";
  detail?: string;
  missing: string[];
  dirtied: string[];
};

function missingRootRuleEntries(repo: string, worktreePath: string): string[] {
  const missing: string[] = [];
  for (const entry of RULE_ENTRIES) {
    const full = path.join(repo, entry);
    try {
      const stat = fs.statSync(full);
      const present = stat.isFile() || (stat.isDirectory() && fs.readdirSync(full).length > 0);
      if (present && !fs.existsSync(path.join(worktreePath, entry))) {
        missing.push(entry);
      }
    } catch {
      // 无法读取的条目按缺失处理。
    }
  }
  return missing.sort();
}

export function applyWorktreeRulesync(
  repo: string,
  worktreePath: string,
  options?: { disabled?: boolean },
): WorktreeRulesResult {
  const missing = () => missingRootRuleEntries(repo, worktreePath);
  if (options?.disabled === true) {
    return {
      rulesync: "skipped",
      detail: "disabled by --rules off",
      missing: missing(),
      dirtied: [],
    };
  }
  if (!hasRulesyncSource(worktreePath)) {
    return {
      rulesync: "skipped",
      detail: "no .rulesync/ in worktree",
      missing: missing(),
      dirtied: [],
    };
  }
  const bin = resolveRulesync(worktreePath, repo);
  if (!bin) {
    return {
      rulesync: "skipped",
      detail: "rulesync not found in node_modules/.bin or PATH",
      missing: missing(),
      dirtied: [],
    };
  }
  const ran = crossSpawn.sync(bin, ["generate"], {
    cwd: worktreePath,
    encoding: "utf8",
    env: { ...process.env, BATON_DELEGATION: "1" },
    timeout: 60_000,
  });
  if ((ran.status ?? 1) !== 0) {
    const detail = redact(
      (ran.stderr || ran.stdout || `rulesync exited ${ran.status}`).trim(),
    ).slice(0, 200);
    return { rulesync: "error", detail, missing: missing(), dirtied: [] };
  }
  const porcelain = git(worktreePath, ["status", "--porcelain", "--untracked-files=no"]);
  const dirtied =
    porcelain.status === 0
      ? porcelain.stdout
          .split("\n")
          .map((line) => line.slice(3).trim())
          .filter(Boolean)
      : [];
  return { rulesync: "generated", missing: missing(), dirtied };
}
