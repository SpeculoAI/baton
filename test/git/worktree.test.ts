import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { git, mustGit } from "#src/git/git";
import {
  removeTaskWorktree,
  resolveWorktreeProvider,
  type CreatedWorktree,
  type CreateWorktreeInput,
  type RemoveWorktreeInput,
  type WorktreeProvider,
  type WorktreeProviderName,
} from "#src/git/worktree";
import { fakeBin, sandbox } from "#test/helpers";

test("显式选择 Git 时优先于 PATH 上的 wt", (t) => {
  const { home } = sandbox(t);
  fakeBin(home, "wt");
  assert.equal(
    resolveWorktreeProvider({ PATH: home, BATON_WORKTREE_PROVIDER: " git " }).name,
    "git",
  );
});

for (const name of ["wt", "worktrunk"]) {
  test(`显式选择 ${name} 时要求 PATH 上有 wt`, (t) => {
    const { home } = sandbox(t);
    assert.throws(() => resolveWorktreeProvider({ PATH: "", BATON_WORKTREE_PROVIDER: name }), {
      message: `BATON_WORKTREE_PROVIDER=${name} was set, but \`wt\` was not found on PATH.`,
    });
    fakeBin(home, "wt");
    assert.equal(
      resolveWorktreeProvider({ PATH: home, BATON_WORKTREE_PROVIDER: name }).name,
      "worktrunk",
    );
  });
}

test("未知 provider 值报告有效选项", () => {
  assert.throws(() => resolveWorktreeProvider({ PATH: "", BATON_WORKTREE_PROVIDER: " other " }), {
    message: "Invalid BATON_WORKTREE_PROVIDER: other (expected wt, worktrunk, or git).",
  });
});

test("未指定 provider 时自动探测 wt，否则使用 Git", (t) => {
  const { home } = sandbox(t);
  assert.equal(resolveWorktreeProvider({ PATH: "" }).name, "git");
  fakeBin(home, "wt");
  assert.equal(resolveWorktreeProvider({ PATH: home }).name, "worktrunk");
  assert.equal(
    resolveWorktreeProvider({ PATH: home, BATON_WORKTREE_PROVIDER: "   " }).name,
    "worktrunk",
  );
});

const removalCases: { provider?: WorktreeProviderName; wt: boolean; usesWt: boolean }[] = [
  { provider: "worktrunk", wt: true, usesWt: true },
  { provider: "worktrunk", wt: false, usesWt: false },
  { provider: "git", wt: true, usesWt: false },
  { wt: true, usesWt: false },
];

for (const { provider, wt, usesWt } of removalCases) {
  test(`清理 ${provider ?? "旧任务"}，wt ${wt ? "可用" : "缺失"}`, (t) => {
    const { cwd: repo, home, env } = sandbox(t);
    mustGit(repo, ["init", "-q"]);
    mustGit(repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "init",
    ]);
    const gitProvider: WorktreeProvider = resolveWorktreeProvider({
      BATON_WORKTREE_PROVIDER: "git",
    });
    const input: CreateWorktreeInput = {
      repo,
      name: "task-1",
      branch: "baton/task-1",
      base: "HEAD",
      worktreesDir: path.join(home, "worktrees"),
    };
    const created: CreatedWorktree = gitProvider.create(input);
    const removal: RemoveWorktreeInput = { repo, path: created.path, branch: created.branch };
    const log = path.join(home, "wt.json");
    if (wt) {
      fakeBin(
        home,
        "wt",
        `
        import { execFileSync } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const args = process.argv.slice(2);
        writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));
        const cwd = args[1];
        execFileSync("git", ["worktree", "remove", "--force", ${JSON.stringify(created.path)}], { cwd });
        execFileSync("git", ["branch", "-D", args[3]], { cwd });
      `,
      );
    }
    assert.equal(
      removeTaskWorktree({
        ...removal,
        provider,
        env: {
          ...env,
          PATH: wt ? [home, env.PATH].join(path.delimiter) : "",
          BATON_WORKTREE_PROVIDER: "git",
        },
      }),
      null,
    );
    assert.equal(fs.existsSync(log), usesWt);
    if (usesWt) {
      assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), [
        "-C",
        repo,
        "remove",
        created.branch,
        "--foreground",
        "--force",
        "--force-delete",
      ]);
    }
    assert.equal(fs.existsSync(created.path), false);
    assert.equal(
      git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${created.branch}`]).status,
      1,
    );
  });
}
