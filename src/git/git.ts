import type { GitChanges, ScopeBaseline } from "#src/types";
export type Snapshot = {
  head: string | null;
  porcelain: Map<string, string>;
  digests: Map<string, string>;
};
type SnapshotInput = Snapshot | Map<string, string> | null;
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function digestFile(cwd: string, filePath: string) {
  try {
    const full = path.join(cwd, filePath);
    const data = fs.readFileSync(full);
    return crypto.createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  }
}

function revParseHead(cwd: string): string | null {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5000 });
  if (result.error || result.status !== 0) return null;
  const head = (result.stdout || "").trim();
  return head || null;
}

export function gitRepoRoot(cwd: string): string | null {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  const root = (result.stdout || "").trim();
  return root || null;
}

function normalizeSnapshot(snapshot: SnapshotInput): Snapshot | null {
  if (!snapshot) return null;
  if (!(snapshot instanceof Map) && snapshot.porcelain instanceof Map) {
    return {
      head: snapshot.head ?? null,
      porcelain: snapshot.porcelain,
      digests: snapshot.digests ?? new Map(),
    };
  }
  if (snapshot instanceof Map) return { head: null, porcelain: snapshot, digests: new Map() };
  return null;
}

/** Paths from `git status --porcelain -uall` (repo-wide). Null outside a git repo. No content digests. */
export function dirtyPaths(cwd: string): string[] | null {
  const result = spawnSync("git", ["status", "--porcelain", "-uall"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  const paths: string[] = [];
  for (const line of result.stdout.split("\n")) {
    if (line.length < 4) continue;
    const body = line.slice(3);
    const filePath = body.includes(" -> ") ? body.split(" -> ").pop()! : body;
    paths.push(filePath);
  }
  return paths.sort();
}

export function gitSnapshot(cwd: string): Snapshot | null {
  const result = spawnSync("git", ["status", "--porcelain", "-uall"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  // Porcelain paths are relative to the repo root, even when cwd is a subdirectory.
  const root = gitRepoRoot(cwd) ?? cwd;
  const porcelain = new Map<string, string>();
  const digests = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    if (line.length < 4) continue;
    const body = line.slice(3);
    const filePath = body.includes(" -> ") ? body.split(" -> ").pop()! : body;
    porcelain.set(filePath, line);
    const digest = digestFile(root, filePath);
    if (digest) digests.set(filePath, digest);
  }
  return { head: revParseHead(cwd), porcelain, digests };
}

export function snapshotToBaseline(snapshot: Snapshot): ScopeBaseline {
  if (!snapshot.head) throw new Error("scope baseline requires a valid HEAD.");
  return {
    head: snapshot.head,
    porcelain: Object.fromEntries(snapshot.porcelain),
    digests: Object.fromEntries(snapshot.digests),
  };
}

export function baselineToSnapshot(baseline: ScopeBaseline): Snapshot {
  return {
    head: baseline.head,
    porcelain: new Map(Object.entries(baseline.porcelain)),
    digests: new Map(Object.entries(baseline.digests)),
  };
}

function workingTreeChanged(before: Snapshot, after: Snapshot): string[] {
  const paths: string[] = [];
  for (const key of new Set([...before.porcelain.keys(), ...after.porcelain.keys()])) {
    const lineChanged = before.porcelain.get(key) !== after.porcelain.get(key);
    const digestChanged =
      before.digests.get(key) !== after.digests.get(key) &&
      (before.digests.has(key) || after.digests.has(key));
    if (lineChanged || digestChanged) paths.push(key);
  }
  return paths;
}

/** Committed path names between two HEADs; renames contribute both sides. Throws if git diff fails while HEADs differ. */
function committedNames(cwd: string, fromHead: string, toHead: string): string[] {
  if (!fromHead || !toHead || fromHead === toHead) return [];
  const result = spawnSync("git", ["diff", "--name-status", "-M", `${fromHead}..${toHead}`], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || "").trim();
    throw new Error(
      `git diff ${fromHead.slice(0, 7)}..${toHead.slice(0, 7)} failed: ${detail || `exit ${result.status}`}`,
    );
  }
  const paths = new Set<string>();
  for (const line of (result.stdout || "").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      if (parts[1]) paths.add(parts[1]);
      if (parts[2]) paths.add(parts[2]);
    } else if (parts[1]) {
      paths.add(parts[1]);
    }
  }
  return [...paths];
}

/** Task-level net change: commits since baseline HEAD ∪ working-tree digest/porcelain diff. */
export function pathsSinceBaseline(cwd: string, baseline: Snapshot, current: Snapshot): string[] {
  const set = new Set<string>();
  if (baseline.head && current.head) {
    for (const p of committedNames(cwd, baseline.head, current.head)) set.add(p);
  }
  for (const p of workingTreeChanged(baseline, current)) set.add(p);
  return [...set];
}

function untrackedInsertions(cwd: string, filePath: string) {
  try {
    const text = fs.readFileSync(path.join(cwd, filePath), "utf8");
    if (!text) return 0;
    const lines = text.split("\n");
    return text.endsWith("\n") ? Math.max(lines.length - 1, 0) : lines.length;
  } catch {
    return 0;
  }
}

function parseNumstat(stdout: string): {
  files: number;
  insertions: number;
  deletions: number;
} {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [ins, del] = line.split("\t");
    files++;
    if (ins && ins !== "-" && /^\d+$/.test(ins)) insertions += Number(ins);
    if (del && del !== "-" && /^\d+$/.test(del)) deletions += Number(del);
  }
  return { files, insertions, deletions };
}

function headTreePaths(cwd: string, head: string): Set<string> {
  const result = spawnSync(
    "git",
    ["-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", head],
    { cwd, encoding: "utf8", timeout: 10_000 },
  );
  if (result.error || result.status !== 0) return new Set();
  return new Set((result.stdout || "").split("\n").filter(Boolean));
}

function diffTrackedChunk(
  cwd: string,
  baseRef: string | null,
  chunk: string[],
): { files: number; insertions: number; deletions: number; stat: string } {
  const baseArgs = baseRef ? [baseRef] : [];
  const numstat = spawnSync(
    "git",
    ["-c", "core.quotepath=false", "diff", "--numstat", ...baseArgs, "--", ...chunk],
    { cwd, encoding: "utf8", timeout: 5000 },
  );
  if (numstat.error || numstat.status !== 0) {
    return { files: 0, insertions: 0, deletions: 0, stat: "" };
  }
  const counts = parseNumstat(numstat.stdout || "");
  if (counts.files === 0) return { ...counts, stat: "" };
  const statRes = spawnSync(
    "git",
    ["-c", "core.quotepath=false", "diff", "--stat", ...baseArgs, "--", ...chunk],
    { cwd, encoding: "utf8", timeout: 5000 },
  );
  return { ...counts, stat: (statRes.stdout || "").trim() };
}

function diffTracked(
  cwd: string,
  baseRef: string | null,
  tracked: string[],
): { files: number; insertions: number; deletions: number; stat: string } {
  const CHUNK_SIZE = 50;
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  const stats: string[] = [];
  for (let i = 0; i < tracked.length; i += CHUNK_SIZE) {
    const part = diffTrackedChunk(cwd, baseRef, tracked.slice(i, i + CHUNK_SIZE));
    files += part.files;
    insertions += part.insertions;
    deletions += part.deletions;
    if (part.stat) stats.push(part.stat);
  }
  return { files, insertions, deletions, stat: stats.join("\n") };
}

export function gitChanges(
  cwd: string,
  beforeRaw: SnapshotInput,
  afterRaw: SnapshotInput,
): GitChanges | undefined {
  const before = normalizeSnapshot(beforeRaw);
  const after = normalizeSnapshot(afterRaw);
  if (!before || !after) return undefined;
  const root = gitRepoRoot(cwd) ?? cwd;
  const headChanged =
    before.head && after.head && before.head !== after.head
      ? { from: before.head, to: after.head }
      : undefined;
  let baselineUnavailable = false;
  const candidateSet = new Set(workingTreeChanged(before, after));
  if (headChanged) {
    try {
      for (const p of committedNames(root, headChanged.from, headChanged.to)) candidateSet.add(p);
    } catch {
      baselineUnavailable = true;
    }
  }

  // Filter out pre-dirty files whose on-disk content stayed byte-identical (e.g. staged or committed verbatim).
  const changedPaths: string[] = [];
  const currentDigests = new Map<string, string | null>();
  for (const filePath of candidateSet) {
    const currentDigest = digestFile(root, filePath);
    currentDigests.set(filePath, currentDigest);
    if (
      before.digests.has(filePath) &&
      currentDigest !== null &&
      currentDigest === before.digests.get(filePath)
    ) {
      continue;
    }
    changedPaths.push(filePath);
  }

  const headBanner = headChanged
    ? baselineUnavailable
      ? `HEAD moved ${headChanged.from.slice(0, 7)}..${headChanged.to.slice(0, 7)} (baseline commit unavailable)`
      : `HEAD moved ${headChanged.from.slice(0, 7)}..${headChanged.to.slice(0, 7)} (includes commits made during this turn)`
    : "";

  if (changedPaths.length === 0) {
    return {
      files_changed: 0,
      insertions: 0,
      deletions: 0,
      diff_stat: headBanner,
      ...(headChanged ? { head_changed: headChanged } : {}),
    };
  }

  const untrackedAdded: string[] = [];
  const maybeUntrackedDeleted: string[] = [];
  const tracked: string[] = [];
  for (const filePath of changedPaths) {
    const afterLine = after.porcelain.get(filePath);
    const beforeLine = before.porcelain.get(filePath);
    if (afterLine?.startsWith("??")) {
      untrackedAdded.push(filePath);
    } else if (
      !afterLine &&
      beforeLine?.startsWith("??") &&
      currentDigests.get(filePath) === null
    ) {
      maybeUntrackedDeleted.push(filePath);
    } else {
      tracked.push(filePath);
    }
  }

  const afterHeadSet =
    headChanged && maybeUntrackedDeleted.length > 0
      ? headTreePaths(root, headChanged.to)
      : new Set<string>();
  const untrackedDeleted = maybeUntrackedDeleted.filter((filePath) => !afterHeadSet.has(filePath));

  const baseRef = baselineUnavailable ? null : before.head;
  const trackedDiff = tracked.length
    ? diffTracked(root, baseRef, tracked)
    : { files: 0, insertions: 0, deletions: 0, stat: "" };

  let filesChanged = trackedDiff.files;
  let insertions = trackedDiff.insertions;
  const deletions = trackedDiff.deletions;
  const statParts: string[] = [];
  if (headBanner) statParts.push(headBanner);
  if (trackedDiff.stat) statParts.push(trackedDiff.stat);

  const extras: string[] = [];
  for (const filePath of untrackedAdded) {
    const added = untrackedInsertions(root, filePath);
    filesChanged++;
    insertions += added;
    extras.push(`${filePath} | untracked +${added}`);
  }
  for (const filePath of untrackedDeleted) {
    filesChanged++;
    extras.push(`${filePath} | untracked deleted`);
  }
  if (extras.length) statParts.push(extras.join("\n"));

  return {
    files_changed: filesChanged,
    insertions,
    deletions,
    diff_stat: statParts.join("\n"),
    ...(headChanged ? { head_changed: headChanged } : {}),
  };
}
