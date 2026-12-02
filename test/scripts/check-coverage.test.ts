import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  changedLineCoverage,
  main,
  overallCoverage,
  parseLcov,
  parseRatchetBaseline,
} from "#scripts/check-coverage";

const SAMPLE_LCOV = [
  "TN:",
  "SF:/repo/src/core/store.ts",
  "DA:1,1",
  "DA:2,1",
  "DA:3,0",
  "DA:4,2",
  "end_of_record",
  "TN:",
  "SF:/repo/test/core/store.test.ts",
  "DA:1,1",
  "end_of_record",
].join("\n");

test("parseLcov and overallCoverage compute src/ coverage accurately", () => {
  const map = parseLcov(SAMPLE_LCOV, "/repo");
  const summary = overallCoverage(map);
  assert.equal(summary.covered, 3);
  assert.equal(summary.total, 4);
  assert.equal(summary.percent, 75);
});

test("changedLineCoverage intersects added lines with lcov executable lines", () => {
  const map = parseLcov(SAMPLE_LCOV, "/repo");
  const result = changedLineCoverage(
    [
      { file: "src/core/store.ts", line: 1 },
      { file: "src/core/store.ts", line: 3 },
      { file: "src/core/store.ts", line: 99 },
      { file: "README.md", line: 1 },
    ],
    map,
  );
  assert.equal(result.covered, 1);
  assert.equal(result.total, 2);
  assert.equal(result.percent, 50);
  assert.deepEqual(result.uncovered, ["src/core/store.ts:3"]);
});

test("parseRatchetBaseline parses baseline and tolerance from CONSTRAINTS.md", () => {
  const md = [
    "| 整体覆盖率棘轮 | 整体行覆盖率不低于下表基线（容差 0.5%） | cmd | CI | reason |",
    "| 整体行覆盖率 | 93.12% | 不许下降（容差 0.5%） |",
  ].join("\n");
  assert.deepEqual(parseRatchetBaseline(md), { baseline: 93.12, tolerance: 0.5 });
  assert.equal(parseRatchetBaseline("# empty"), null);
});

test("CLI main fails with exitCode 2 on missing lcov and exitCode 1 when below ratchet floor", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cov-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevCode = process.exitCode;
  t.after(() => {
    process.exitCode = prevCode;
  });

  process.exitCode = 0;
  main(["--lcov", path.join(dir, "missing.info")]);
  assert.equal(process.exitCode, 2);

  const lcovFile = path.join(dir, "lcov.info");
  const constraintsFile = path.join(dir, "CONSTRAINTS.md");
  fs.writeFileSync(
    lcovFile,
    ["SF:src/a.ts", "DA:1,1", "DA:2,0", "end_of_record"].join("\n"),
    "utf8",
  );
  fs.writeFileSync(constraintsFile, "| 整体行覆盖率 | 80% | 不许下降（容差 0.5%） |\n", "utf8");

  process.exitCode = 0;
  main(["--lcov", lcovFile, "--ratchet", "--constraints", constraintsFile]);
  assert.equal(process.exitCode, 1);

  fs.writeFileSync(constraintsFile, "| 整体行覆盖率 | 50% | 不许下降（容差 0.5%） |\n", "utf8");
  process.exitCode = 0;
  main(["--lcov", lcovFile, "--ratchet", "--constraints", constraintsFile]);
  assert.equal(process.exitCode, 0);
});
