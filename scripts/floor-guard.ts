import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export type AddedLine = { file: string; line: number; text: string };
export type DiffData = {
  added: AddedLine[];
  removed: Array<{ file: string; text: string }>;
  deletedFiles: string[];
  addedOrRenamedFiles: string[];
  removedTests: string[];
};
export type Finding = { rule: string; file: string; line?: number; detail: string };

const LINE_RULES: Array<[name: string, pattern: RegExp]> = [
  ["suppressed-ts", new RegExp(`@${"ts"}-(ignore|expect-error|nocheck)`)],
  ["suppressed-lint", new RegExp(`(${"oxlint"}|eslint|biome)-disable`)],
  ["suppressed-coverage", new RegExp(`\\b(${"v8"}|c8|istanbul)\\s+ignore\\b`)],
  ["suppressed-gitleaks", new RegExp(`${"gitleaks"}:allow`)],
  [
    "unsafe-any-cast",
    new RegExp(`\\bas\\s+${"any"}\\b(?=\\s*[;,)}\\]?:.\\[=]|$)|(?<![\\w>])<${"any"}>`),
  ],
  ["double-cast", new RegExp(`\\bas\\s+${"unknown"}\\s+as\\b`)],
  [
    "skipped-or-only-test",
    new RegExp(
      `\\b(it|test|describe)(\\.\\w+)*\\.(${"skip"}|only|todo|skipIf)\\b|\\bx(it|describe)\\(`,
    ),
  ],
  ["empty-catch", new RegExp(`${"catch"}\\s*(\\([^)]*\\))?\\s*\\{\\s*\\}`)],
  [
    "unimplemented-stub",
    new RegExp(`throw new Error\\(\\s*["'\`][^"'\`]*(${"not implemented"}|todo)`, "i"),
  ],
];

const ALLOW_COMMENT = /\/\/\s*allow:\s*\S/;
const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const KEBAB_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEBAB_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:test|config|d))?\.[cm]?[jt]sx?$/;

export function isCodeFile(filePath: string): boolean {
  return CODE_FILE.test(filePath);
}

export function findLineViolation(text: string): string | null {
  if (ALLOW_COMMENT.test(text)) return null;
  return LINE_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

export function isValidKebabPath(filePath: string): boolean {
  const posix = filePath.split(path.sep).join("/");
  if (!/^(src|scripts|test)\//.test(posix)) return true;
  if (/^test\/(fixtures|tmp-[^/]+)\//.test(posix)) return true;
  if (!CODE_FILE.test(posix)) return true;
  const parts = posix.split("/");
  const fileName = parts.pop() ?? "";
  for (const dir of parts) {
    if (!KEBAB_SEGMENT.test(dir)) return false;
  }
  return KEBAB_FILE.test(fileName);
}

function normalizeHeaderPath(raw: string): string {
  const trimmed = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  if (unquoted === "/dev/null") return "";
  return unquoted.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(
  diff: string,
): Pick<DiffData, "added" | "removed" | "deletedFiles"> {
  const added: AddedLine[] = [];
  const removed: Array<{ file: string; text: string }> = [];
  const deletedFiles: string[] = [];
  let file = "";
  let oldFile = "";
  let lineNum = 0;
  let inHeader = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff ")) {
      inHeader = true;
    } else if (row.startsWith("@@")) {
      inHeader = false;
      lineNum = Number(/\+(\d+)/.exec(row)?.[1] ?? 0);
    } else if (inHeader) {
      if (row.startsWith("--- ")) oldFile = normalizeHeaderPath(row.slice(4));
      else if (row.startsWith("+++ ")) {
        const next = normalizeHeaderPath(row.slice(4));
        file = next || oldFile;
        if (!next && oldFile) deletedFiles.push(oldFile);
      }
    } else if (row.startsWith("+") && file) {
      added.push({ file, line: lineNum, text: row.slice(1) });
      lineNum += 1;
    } else if (row.startsWith("-") && file) {
      removed.push({ file, text: row.slice(1) });
    }
  }
  return { added, removed, deletedFiles };
}

export function parseNameStatus(
  nameStatus: string,
): Pick<DiffData, "addedOrRenamedFiles" | "removedTests"> {
  const addedOrRenamedFiles: string[] = [];
  const addedTestBasenames = new Set<string>();
  const deletedTests: string[] = [];
  const renamedNonTests: string[] = [];
  for (const row of nameStatus.split("\n")) {
    if (!row.trim()) continue;
    const [status, first, second] = row.split("\t");
    if (!status || !first) continue;
    if (status === "A") {
      addedOrRenamedFiles.push(first);
      if (TEST_FILE.test(first)) addedTestBasenames.add(path.posix.basename(first));
    }
    if (status.startsWith("R") && second) {
      addedOrRenamedFiles.push(second);
      if (TEST_FILE.test(first) && !TEST_FILE.test(second)) {
        renamedNonTests.push(`${first} renamed to non-test ${second}`);
      }
    }
    if (status === "D" && TEST_FILE.test(first)) {
      deletedTests.push(first);
    }
  }
  const removedTests = [
    ...renamedNonTests,
    ...deletedTests
      .filter((file) => !addedTestBasenames.has(path.posix.basename(file)))
      .map((file) => `${file} deleted`),
  ];
  return { addedOrRenamedFiles, removedTests };
}

const MIN_HINTS = /(>=|>|≥|至少|不低于|不许下降|must not fall|at least|\bmin\b)/i;
const MAX_HINTS = /(<=|<|≤|至多|不超过|不许增长|must not grow|at most|\bmax\b)/i;

function ruleKey(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    const cells = trimmed
      .split("|")
      .map((cell) => cell.trim())
      .filter(Boolean);
    if (!cells.length || cells.every((cell) => /^-+$/.test(cell))) return null;
    return cells[0] ?? null;
  }
  if (/^[-*] /.test(trimmed)) return trimmed.slice(2).split(/[:：]/)[0]?.trim() ?? null;
  return null;
}

function isExceptionRow(line: string): boolean {
  return /^\|\s*[EW]\d+\s*\|/.test(line.trim());
}

function extractThresholds(line: string): Array<{ value: number; dir: "min" | "max" | null }> {
  const out: Array<{ value: number; dir: "min" | "max" | null }> = [];
  const re = /\d+(?:\.\d+)?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const before = line.slice(Math.max(0, match.index - 24), match.index);
    const after = line.slice(match.index + match[0].length, match.index + match[0].length + 28);
    const ctx = `${before} ${after}`;
    const dir = MIN_HINTS.test(ctx) ? "min" : MAX_HINTS.test(ctx) ? "max" : null;
    out.push({ value: Number(match[0]), dir });
  }
  return out;
}

export function evaluateDiff(data: DiffData): Finding[] {
  const findings: Finding[] = [];
  const isNewConstraints = data.addedOrRenamedFiles.includes("CONSTRAINTS.md");

  for (const item of data.added) {
    if (isCodeFile(item.file)) {
      const rule = findLineViolation(item.text);
      if (rule)
        findings.push({
          rule,
          file: item.file,
          line: item.line,
          detail: item.text.trim().slice(0, 120),
        });
    }
    if (!isNewConstraints && item.file === "CONSTRAINTS.md" && isExceptionRow(item.text)) {
      const removedSame = data.removed.some(
        (r) => r.file === "CONSTRAINTS.md" && ruleKey(r.text) === ruleKey(item.text),
      );
      if (!removedSame) {
        findings.push({
          rule: "new-constraint-exception",
          file: item.file,
          line: item.line,
          detail: item.text.trim().slice(0, 120),
        });
      }
    }
  }

  for (const detail of data.removedTests) {
    findings.push({ rule: "test-removed", file: detail.split(" ")[0] ?? "test", detail });
  }

  for (const file of data.addedOrRenamedFiles) {
    if (!isValidKebabPath(file)) {
      findings.push({
        rule: "non-kebab-filename",
        file,
        detail: `Path must use kebab-case: ${file}`,
      });
    }
  }

  const removedConstraints = data.removed.filter(
    (r) => r.file === "CONSTRAINTS.md" && ruleKey(r.text) !== null,
  );
  const addedConstraints = data.added.filter(
    (a) => a.file === "CONSTRAINTS.md" && ruleKey(a.text) !== null,
  );
  for (const removed of removedConstraints) {
    const key = ruleKey(removed.text);
    const replacement = addedConstraints.find((a) => ruleKey(a.text) === key);
    if (!replacement) {
      if (!isExceptionRow(removed.text)) {
        findings.push({
          rule: "constraint-removed",
          file: "CONSTRAINTS.md",
          detail: removed.text.trim().slice(0, 120),
        });
      }
      continue;
    }
    const before = extractThresholds(removed.text);
    const after = extractThresholds(replacement.text);
    for (const dir of ["min", "max", null] as const) {
      const was = before.filter((item) => item.dir === dir);
      const now = after.filter((item) => item.dir === dir);
      for (let i = 0; i < was.length; i++) {
        const prev = was[i]!;
        const next = now[i];
        if (!next) {
          findings.push({
            rule: "constraint-threshold-removed",
            file: "CONSTRAINTS.md",
            line: replacement.line,
            detail: replacement.text.trim().slice(0, 120),
          });
          break;
        }
        if (next.value === prev.value) continue;
        const loosened =
          dir === "min" ? next.value < prev.value : dir === "max" ? next.value > prev.value : true;
        if (loosened) {
          findings.push({
            rule: "constraint-weakened",
            file: "CONSTRAINTS.md",
            line: replacement.line,
            detail: replacement.text.trim().slice(0, 120),
          });
          break;
        }
      }
    }
  }

  return findings;
}

function runGit(args: string[], options: { allowDiffExit?: boolean } = {}): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const err = error as { status?: number; stdout?: string };
    if (options.allowDiffExit && err.status === 1 && typeof err.stdout === "string")
      return err.stdout;
    return null;
  }
}

function collectGitDiff(base?: string): DiffData | null {
  const top = runGit(["rev-parse", "--show-toplevel"])?.trim();
  if (!top) return null;
  process.chdir(top);

  const rangeArgs = base ? [runGit(["merge-base", base, "HEAD"])?.trim() ?? ""] : ["HEAD"];
  if (!rangeArgs[0]) return null;

  const trackedDiff = runGit(["diff", "--unified=0", "--no-color", ...rangeArgs, "--"]);
  const nameStatus = runGit(["diff", "--name-status", "-M20%", ...rangeArgs, "--"]);
  const untrackedRaw = runGit(["ls-files", "--others", "--exclude-standard"]);
  if (trackedDiff === null || nameStatus === null || untrackedRaw === null) return null;

  const untrackedFiles = untrackedRaw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  let untrackedDiff = "";
  for (const file of untrackedFiles) {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) continue;
    const diff = runGit(["diff", "--no-index", "--unified=0", "--no-color", "/dev/null", file], {
      allowDiffExit: true,
    });
    if (diff === null) return null;
    untrackedDiff += `\n${diff}`;
  }

  const parsed = parseUnifiedDiff(`${trackedDiff}\n${untrackedDiff}`);
  const statusInfo = parseNameStatus(nameStatus);
  return {
    ...parsed,
    addedOrRenamedFiles: [...statusInfo.addedOrRenamedFiles, ...untrackedFiles],
    removedTests: statusInfo.removedTests,
  };
}

export function main(argv: readonly string[] = process.argv.slice(2)): void {
  let values: { base?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (error) {
    console.error(`floor-guard: ${(error as Error).message}`);
    process.exitCode = 2;
    return;
  }

  if (values.help) {
    console.log("Usage: node scripts/floor-guard.ts [--base <ref>]");
    return;
  }

  const data = collectGitDiff(values.base);
  if (!data) {
    console.error("floor-guard: failed to collect git diff (not a git repo or invalid --base).");
    process.exitCode = 2;
    return;
  }

  const findings = evaluateDiff(data);
  if (findings.length === 0) {
    console.log("floor-guard: clean");
    return;
  }

  for (const finding of findings) {
    const loc = finding.line ? `${finding.file}:${finding.line}` : finding.file;
    console.error(`floor-guard [${finding.rule}] ${loc}: ${finding.detail}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) main();
