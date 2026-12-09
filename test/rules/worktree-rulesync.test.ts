import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { mustGit } from "#src/git/git";
import { applyWorktreeRulesync, type WorktreeRulesResult } from "#src/rules/worktree-rulesync";
import { fakeBin, sandbox } from "#test/helpers";

function fixture(t: TestContext) {
  const { home, cwd: worktree, env } = sandbox(t);
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo);
  for (const [key, value] of Object.entries({
    BATON_HOME: home,
    BATON_DELEGATION: "0",
    PATH: env.PATH ?? "",
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  return { repo, worktree };
}

test("显式禁用时跳过生成并按顺序报告缺少的根规则", (t) => {
  const { repo, worktree } = fixture(t);
  fs.mkdirSync(path.join(worktree, ".rulesync"));
  fs.mkdirSync(path.join(repo, ".agents", "rules"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".cursor", "rules"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".cursor", "rules", "rule.mdc"), "规则");
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), "");
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "");
  fs.writeFileSync(path.join(worktree, "CLAUDE.md"), "");
  fakeBin(path.join(worktree, "node_modules", ".bin"), "rulesync", "process.exitCode = 1;");

  assert.deepEqual(applyWorktreeRulesync(repo, worktree, { disabled: true }), {
    rulesync: "skipped",
    detail: "disabled by --rules off",
    missing: [".cursor/rules", "AGENTS.md"],
    dirtied: [],
  });
});

test("工作树缺少规则源时跳过生成", (t) => {
  const { repo, worktree } = fixture(t);
  fs.mkdirSync(path.join(repo, ".rulesync"));

  assert.deepEqual(applyWorktreeRulesync(repo, worktree), {
    rulesync: "skipped",
    detail: "no .rulesync/ in worktree",
    missing: [],
    dirtied: [],
  });
});

test("找不到 rulesync 时跳过生成", (t) => {
  const { repo, worktree } = fixture(t);
  fs.mkdirSync(path.join(worktree, ".rulesync"));
  process.env.PATH = worktree;

  assert.deepEqual(applyWorktreeRulesync(repo, worktree), {
    rulesync: "skipped",
    detail: "rulesync not found in node_modules/.bin or PATH",
    missing: [],
    dirtied: [],
  });
});

test("生成规则后更新缺失列表并报告有改动的跟踪文件", (t) => {
  const { repo, worktree } = fixture(t);
  fs.mkdirSync(path.join(worktree, ".rulesync"));
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "源规则");
  fs.writeFileSync(path.join(worktree, "tracked.md"), "原始内容");
  mustGit(worktree, ["init", "--template="]);
  mustGit(worktree, ["add", "--", "tracked.md"]);
  mustGit(worktree, [
    "-c",
    "user.name=Baton Test",
    "-c",
    "user.email=baton@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "-c",
    `core.hooksPath=${path.join(worktree, "no-hooks")}`,
    "commit",
    "-m",
    "测试基线",
  ]);
  fakeBin(
    path.join(repo, "node_modules", ".bin"),
    "rulesync",
    `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
assert.deepEqual(process.argv.slice(2), ["generate"]);
assert.equal(process.env.BATON_DELEGATION, "1");
writeFileSync("AGENTS.md", "生成的规则");
writeFileSync("tracked.md", "修改后的内容");`,
  );

  const result: WorktreeRulesResult = applyWorktreeRulesync(repo, worktree, { disabled: false });
  assert.deepEqual(result, { rulesync: "generated", missing: [], dirtied: ["tracked.md"] });
  assert.equal(fs.readFileSync(path.join(worktree, "AGENTS.md"), "utf8"), "生成的规则");
});

test("生成失败时返回脱敏且截断的错误并报告仍然缺失的规则", (t) => {
  const { repo, worktree } = fixture(t);
  fs.mkdirSync(path.join(worktree, ".rulesync"));
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "");
  fs.writeFileSync(path.join(repo, "CLAUDE.md"), "");
  fakeBin(
    path.join(worktree, "node_modules", ".bin"),
    "rulesync",
    `import { writeFileSync } from "node:fs";
writeFileSync("AGENTS.md", "部分生成的规则");
console.error("Bearer " + "example-value " + "x".repeat(220));
process.exitCode = 1;`,
  );

  assert.deepEqual(applyWorktreeRulesync(repo, worktree), {
    rulesync: "error",
    detail: `Bearer [REDACTED] ${"x".repeat(220)}`.slice(0, 200),
    missing: ["CLAUDE.md"],
    dirtied: [],
  });
});
