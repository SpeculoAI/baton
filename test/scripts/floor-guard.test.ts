import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateDiff,
  findLineViolation,
  isValidKebabPath,
  parseNameStatus,
  parseUnifiedDiff,
} from "#scripts/floor-guard";

test("findLineViolation flags suppressions, unsafe casts, skips, empty catches, and stubs", () => {
  assert.equal(findLineViolation(`// ${"@ts"}-ignore`), "suppressed-ts");
  assert.equal(findLineViolation(`// ${"oxlint"}-disable-next-line`), "suppressed-lint");
  assert.equal(findLineViolation(`/* ${"v8"} ignore next */`), "suppressed-coverage");
  assert.equal(findLineViolation(`const x = y ${"as"} ${"any"};`), "unsafe-any-cast");
  assert.equal(findLineViolation(`const x = y ${"as"} ${"unknown"} as string;`), "double-cast");
  assert.equal(findLineViolation(`test.${"skip"}("x", () => {});`), "skipped-or-only-test");
  assert.equal(findLineViolation(`} ${"catch"} {}`), "empty-catch");
  assert.equal(findLineViolation(`throw new Error("${"Not implemented"}");`), "unimplemented-stub");
  assert.equal(findLineViolation(`// ${"@ts"}-ignore // allow: approved`), null);
  assert.equal(findLineViolation("} catch { /* ignore cleanup error */ }"), null);
  assert.equal(
    findLineViolation('description: "returns as soon as any task leaves running"'),
    null,
  );
});

test("isValidKebabPath enforces kebab-case under src/, scripts/, and test/", () => {
  assert.equal(isValidKebabPath("src/core/tasks.ts"), true);
  assert.equal(isValidKebabPath("test/scripts/floor-guard.test.ts"), true);
  assert.equal(isValidKebabPath("src/core/badName.ts"), false);
  assert.equal(isValidKebabPath("src/BadDir/ok.ts"), false);
  assert.equal(isValidKebabPath("test/fixtures/SomeFile.json"), true);
  assert.equal(isValidKebabPath("README.md"), true);
});

test("evaluateDiff catches removed tests, weakened CONSTRAINTS.md thresholds, and new exceptions", () => {
  const diff = [
    "diff --git a/CONSTRAINTS.md b/CONSTRAINTS.md",
    "--- a/CONSTRAINTS.md",
    "+++ b/CONSTRAINTS.md",
    "@@ -10,2 +10,3 @@",
    "-| 变更行覆盖率 | 新增可执行行 ≥ 70% | cmd | CI |",
    "+| 变更行覆盖率 | 新增可执行行 ≥ 50% | cmd | CI |",
    "+| E3 | no-explicit-any | src/foo.ts | shortcut | ai | 2026-12-31 |",
  ].join("\n");
  const parsed = parseUnifiedDiff(diff);
  const status = parseNameStatus("D\ttest/core/store.test.ts\nA\tsrc/core/BadCase.ts\n");
  const findings = evaluateDiff({ ...parsed, ...status });
  const rules = findings.map((f) => f.rule);
  assert.ok(rules.includes("constraint-weakened"));
  assert.ok(rules.includes("new-constraint-exception"));
  assert.ok(rules.includes("test-removed"));
  assert.ok(rules.includes("non-kebab-filename"));
});

test("evaluateDiff stays silent when CONSTRAINTS.md is tightened or an exception is removed", () => {
  const diff = [
    "diff --git a/CONSTRAINTS.md b/CONSTRAINTS.md",
    "--- a/CONSTRAINTS.md",
    "+++ b/CONSTRAINTS.md",
    "@@ -10,2 +10,1 @@",
    "-| 变更行覆盖率 | 新增可执行行 ≥ 70% | cmd | CI |",
    "-| E1 | no-explicit-any | src/adapters/agy.ts | legacy | user | 2026-12-31 |",
    "+| 变更行覆盖率 | 新增可执行行 ≥ 80% | cmd | CI |",
  ].join("\n");
  const parsed = parseUnifiedDiff(diff);
  const findings = evaluateDiff({ ...parsed, addedOrRenamedFiles: [], removedTests: [] });
  assert.deepEqual(findings, []);
});

test("parseNameStatus allows moving a test file across directories without false test-removed", () => {
  const moved = parseNameStatus("D\ttest/foo.test.ts\nA\ttest/core/foo.test.ts\n");
  assert.deepEqual(moved.removedTests, []);
});
