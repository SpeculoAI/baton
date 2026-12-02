import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { parseUnifiedDiff } from "./floor-guard.ts";

export type FileCoverage = Map<number, number>;
export type LcovMap = Map<string, FileCoverage>;

export function normalizeRepoPath(filePath: string, rootDir: string): string {
  const posixRoot = rootDir.split(path.sep).join("/").replace(/\/+$/, "");
  const posixPath = filePath.split(path.sep).join("/");
  if (posixPath.startsWith(`${posixRoot}/`)) return posixPath.slice(posixRoot.length + 1);
  return posixPath.replace(/^\.\//, "");
}

export function parseLcov(content: string, rootDir = process.cwd()): LcovMap {
  const map: LcovMap = new Map();
  let current: FileCoverage | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("SF:")) {
      const rel = normalizeRepoPath(line.slice(3), rootDir);
      current = map.get(rel) ?? new Map();
      map.set(rel, current);
    } else if (line.startsWith("DA:") && current) {
      const [numRaw, hitsRaw] = line.slice(3).split(",");
      const lineNum = Number(numRaw);
      const hits = Number(hitsRaw);
      if (Number.isInteger(lineNum) && Number.isFinite(hits)) {
        current.set(lineNum, Math.max(current.get(lineNum) ?? 0, hits));
      }
    } else if (line === "end_of_record") {
      current = null;
    }
  }
  return map;
}

export function overallCoverage(
  lcov: LcovMap,
  scopePrefix = "src/",
): { covered: number; total: number; percent: number } {
  let covered = 0;
  let total = 0;
  for (const [file, lines] of lcov) {
    if (!file.startsWith(scopePrefix)) continue;
    for (const hits of lines.values()) {
      total += 1;
      if (hits > 0) covered += 1;
    }
  }
  return { covered, total, percent: total === 0 ? 0 : (covered / total) * 100 };
}

export function changedLineCoverage(
  added: Array<{ file: string; line: number }>,
  lcov: LcovMap,
  scopePrefix = "src/",
): { covered: number; total: number; percent: number; uncovered: string[] } {
  let covered = 0;
  let total = 0;
  const uncovered: string[] = [];
  for (const item of added) {
    if (!item.file.startsWith(scopePrefix)) continue;
    const fileMap = lcov.get(item.file);
    if (!fileMap || !fileMap.has(item.line)) continue;
    total += 1;
    if ((fileMap.get(item.line) ?? 0) > 0) covered += 1;
    else uncovered.push(`${item.file}:${item.line}`);
  }
  return { covered, total, percent: total === 0 ? 100 : (covered / total) * 100, uncovered };
}

export function parseRatchetBaseline(
  constraintsMarkdown: string,
): { baseline: number; tolerance: number } | null {
  const rowPattern = /^\|\s*(?:整体行覆盖率|Project line coverage)\s*\|\s*(\d+(?:\.\d+)?)%/i;
  for (const line of constraintsMarkdown.split(/\r?\n/)) {
    const pctMatch = rowPattern.exec(line.trim());
    if (!pctMatch) continue;
    const tolMatch = /(?:容差|tolerance)\s*(\d+(?:\.\d+)?)%/i.exec(line);
    return {
      baseline: Number(pctMatch[1]),
      tolerance: tolMatch ? Number(tolMatch[1]) : 0.5,
    };
  }
  return null;
}

function readGitDiff(base?: string): string | null {
  try {
    const ref = base
      ? execFileSync("git", ["merge-base", base, "HEAD"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim()
      : "HEAD";
    if (!ref) return null;
    const tracked = execFileSync("git", ["diff", "--unified=0", "--no-color", ref, "--"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\n")
      .map((item) => item.trim())
      .filter((item) => item.startsWith("src/") && item.endsWith(".ts"));
    let extra = "";
    for (const file of untracked) {
      try {
        execFileSync(
          "git",
          ["diff", "--no-index", "--unified=0", "--no-color", "/dev/null", file],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (error) {
        const err = error as { status?: number; stdout?: string };
        if (err.status === 1 && typeof err.stdout === "string") extra += `\n${err.stdout}`;
      }
    }
    return `${tracked}\n${extra}`;
  } catch {
    return null;
  }
}

export function main(argv: readonly string[] = process.argv.slice(2)): void {
  let values: {
    lcov?: string;
    min?: string;
    ratchet?: boolean;
    constraints?: string;
    base?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        lcov: { type: "string", default: ".coverage/lcov.info" },
        min: { type: "string" },
        ratchet: { type: "boolean", default: false },
        constraints: { type: "string", default: "CONSTRAINTS.md" },
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (error) {
    console.error(`check-coverage: ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log(
      "Usage: node scripts/check-coverage.ts [--lcov <path>] [--min <pct>] [--ratchet] [--constraints <path>] [--base <ref>]",
    );
    return;
  }

  const lcovPath = values.lcov ?? ".coverage/lcov.info";
  if (!fs.existsSync(lcovPath)) {
    console.error(`check-coverage: missing ${lcovPath}; run npm run test:coverage first.`);
    process.exitCode = 2;
    return;
  }

  const lcov = parseLcov(fs.readFileSync(lcovPath, "utf8"), process.cwd());
  const overall = overallCoverage(lcov);
  if (overall.total === 0) {
    console.error(`check-coverage: no src/ coverage records found in ${lcovPath}.`);
    process.exitCode = 2;
    return;
  }

  let failed = false;

  if (values.min !== undefined) {
    const minPct = Number(values.min);
    if (!Number.isFinite(minPct) || minPct < 0 || minPct > 100) {
      console.error(`check-coverage: --min must be a number in 0..100, got ${values.min}`);
      process.exitCode = 2;
      return;
    }
    const diff = readGitDiff(values.base);
    if (diff === null) {
      console.error("check-coverage: failed to read git diff.");
      process.exitCode = 2;
      return;
    }
    const { added } = parseUnifiedDiff(diff);
    const changed = changedLineCoverage(added, lcov);
    if (changed.total === 0) {
      console.log("check-coverage: no changed executable src/ lines");
    } else {
      console.log(
        `check-coverage: changed lines ${changed.percent.toFixed(1)}% (${changed.covered}/${changed.total}, min ${minPct}%)`,
      );
      if (changed.percent < minPct) {
        for (const loc of changed.uncovered.slice(0, 20)) console.error(`  uncovered: ${loc}`);
        failed = true;
      }
    }
  }

  if (values.ratchet) {
    const constraintsPath = values.constraints ?? "CONSTRAINTS.md";
    if (!fs.existsSync(constraintsPath)) {
      console.error(`check-coverage: missing ${constraintsPath} for ratchet baseline.`);
      process.exitCode = 2;
      return;
    }
    const ratchet = parseRatchetBaseline(fs.readFileSync(constraintsPath, "utf8"));
    if (!ratchet) {
      console.error(
        `check-coverage: could not find overall coverage baseline in ${constraintsPath}.`,
      );
      process.exitCode = 2;
      return;
    }
    const floor = ratchet.baseline - ratchet.tolerance;
    console.log(
      `check-coverage: overall ${overall.percent.toFixed(2)}% (${overall.covered}/${overall.total}, baseline ${ratchet.baseline}%, floor ${floor.toFixed(2)}%)`,
    );
    if (overall.percent < floor) {
      console.error(
        `check-coverage: overall coverage dropped below ratchet floor ${floor.toFixed(2)}%.`,
      );
      failed = true;
    }
  }

  if (failed) process.exitCode = 1;
}

if (import.meta.main) main();
