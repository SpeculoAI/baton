import os from "node:os";
import path from "node:path";

import { configTargets, loadJsoncObject, type RulesyncConfig } from "./rules.ts";

const BATON_GIT = "https://github.com/SpeculoAI/baton.git";
const HTTPS_BASE = "https://github.com/speculoai/baton";
const SHORT_BASE = "speculoai/baton";

export type GlobalConfigResult =
  | { global: true; targets: RulesyncConfig["targets"] }
  | "missing"
  | "error"
  | "not-global";

type Kind = "yes" | "version" | "no";
type Prop = { key: string; valueAt: number };
type Obj = { open: number; props: Prop[] };

function fail(message: string): never {
  throw new Error(message);
}

function batonEntry(ref: string): string {
  return `{ "source": ${JSON.stringify(BATON_GIT)}, "transport": "git", "ref": ${JSON.stringify(ref)}, "skills": ["*"] }`;
}

function classifySource(value: string): Kind {
  const lower = value.toLowerCase();
  for (const base of [HTTPS_BASE, SHORT_BASE]) {
    if (lower === base || lower === `${base}.git`) return "yes";
    if (lower.startsWith(`${base}@`) || lower.startsWith(`${base}.git@`)) return "version";
  }
  return "no";
}

/** Same length as `text`. String bodies and comments become fillers; quotes and brackets stay. */
function maskJsonc(text: string): string {
  const out = text.split("");
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          out[i] = "x";
          i += 1;
          if (i < text.length) out[i] = "x";
          i += 1;
          continue;
        }
        if (text[i] === '"') break;
        out[i] = "x";
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        out[i] = " ";
        i += 1;
      }
      if (i < text.length) out[i] = " ";
      i += 1;
      if (i < text.length) out[i] = " ";
      i += 1;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

function skipWs(mask: string, i: number): number {
  while (i < mask.length && /\s/.test(mask[i]!)) i += 1;
  return i;
}

function matchClose(mask: string, open: number, openCh: "{" | "[", closeCh: "}" | "]"): number {
  let depth = 0;
  for (let i = open; i < mask.length; i++) {
    const ch = mask[i]!;
    if (ch === '"') {
      i += 1;
      while (i < mask.length && mask[i] !== '"') i += 1;
      if (i >= mask.length)
        fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
}

function endOfValue(mask: string, i: number): number {
  const ch = mask[i];
  if (ch === '"') {
    let j = i + 1;
    while (j < mask.length && mask[j] !== '"') j += 1;
    if (j >= mask.length)
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    return j + 1;
  }
  if (ch === "{") return matchClose(mask, i, "{", "}") + 1;
  if (ch === "[") return matchClose(mask, i, "[", "]") + 1;
  let j = i;
  while (j < mask.length && !/[\s,}\]]/.test(mask[j]!)) j += 1;
  if (j === i) fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
  return j;
}

function readString(text: string, mask: string, quote: number): { value: string; end: number } {
  if (mask[quote] !== '"')
    fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
  const end = endOfValue(mask, quote);
  try {
    const value = JSON.parse(text.slice(quote, end)) as unknown;
    if (typeof value !== "string")
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    return { value, end };
  } catch {
    fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
  }
}

function readObject(text: string, mask: string, open: number): Obj {
  if (mask[open] !== "{")
    fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
  const close = matchClose(mask, open, "{", "}");
  const props: Prop[] = [];
  let i = skipWs(mask, open + 1);
  while (i < close) {
    if (mask[i] !== '"')
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    const key = readString(text, mask, i);
    i = skipWs(mask, key.end);
    if (mask[i] !== ":")
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    i = skipWs(mask, i + 1);
    const valueAt = i;
    const valueEnd = endOfValue(mask, i);
    props.push({ key: key.value, valueAt });
    i = skipWs(mask, valueEnd);
    if (i >= close) break;
    if (mask[i] !== ",")
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    i = skipWs(mask, i + 1);
  }
  return { open, props };
}

function elementIndent(text: string, index: number): string {
  let i = index;
  while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i -= 1;
  if (i === 0 || text[i - 1] === "\n" || text[i - 1] === "\r") return text.slice(i, index);
  return "";
}

function insertEntry(text: string, mask: string, arrayOpen: number, ref: string): string {
  const entry = batonEntry(ref);
  const close = matchClose(mask, arrayOpen, "[", "]");
  const next = skipWs(mask, arrayOpen + 1);
  const at = arrayOpen + 1;
  if (next >= close) return text.slice(0, at) + entry + text.slice(at);
  const indent = elementIndent(text, next);
  let chunk = `\n${indent}${entry},`;
  if (!text.slice(at, next).includes("\n")) chunk += `\n${indent}`;
  return text.slice(0, at) + chunk + text.slice(at);
}

/** Set the baton source `ref` in a rulesync.jsonc document. Does not reformat the rest. */
export function setBatonRef(text: string, ref: string): { text: string; from: string | null } {
  const mask = maskJsonc(text);
  const rootAt = mask.indexOf("{");
  if (rootAt < 0) {
    fail(
      `No top-level "sources" array. Add it yourself, for example: "sources": [ ${batonEntry(ref)} ]`,
    );
  }
  const root = readObject(text, mask, rootAt);
  const sources = root.props.find((prop) => prop.key === "sources");
  if (!sources) {
    fail(
      `No top-level "sources" array. Add it yourself, for example: "sources": [ ${batonEntry(ref)} ]`,
    );
  }
  if (mask[sources.valueAt] !== "[") {
    fail(`"sources" is not an array. Replace it with an array that includes ${batonEntry(ref)}`);
  }
  const close = matchClose(mask, sources.valueAt, "[", "]");
  const hits: { kind: Kind; source: string; obj: Obj }[] = [];
  let i = skipWs(mask, sources.valueAt + 1);
  while (i < close) {
    const start = i;
    const end = endOfValue(mask, i);
    if (mask[start] === "{") {
      const obj = readObject(text, mask, start);
      const sourceProp = obj.props.find((prop) => prop.key === "source");
      if (sourceProp && mask[sourceProp.valueAt] === '"') {
        const source = readString(text, mask, sourceProp.valueAt);
        const kind = classifySource(source.value);
        if (kind !== "no") hits.push({ kind, source: source.value, obj });
      }
    }
    i = skipWs(mask, end);
    if (i >= close) break;
    if (mask[i] !== ",")
      fail("Could not read this rulesync.jsonc. Fix the JSONC syntax, then retry.");
    i = skipWs(mask, i + 1);
  }
  if (hits.length >= 2) {
    fail(
      `Found ${hits.length} baton sources. Keep one SpeculoAI/baton entry, delete the others, then retry.`,
    );
  }
  if (hits.length === 0) return { text: insertEntry(text, mask, sources.valueAt, ref), from: null };
  const hit = hits[0]!;
  if (hit.kind === "version") {
    fail(
      `Source ${JSON.stringify(hit.source)} pins a baton version in the source string. Move that version onto the "ref" key.`,
    );
  }
  const refProp = hit.obj.props.find((prop) => prop.key === "ref");
  if (!refProp) {
    const at = hit.obj.open + 1;
    const chunk = `"ref": ${JSON.stringify(ref)}, `;
    return { text: text.slice(0, at) + chunk + text.slice(at), from: null };
  }
  if (mask[refProp.valueAt] !== '"') {
    fail(`The baton entry's "ref" is not a string. Set "ref" to a branch, tag, or commit.`);
  }
  const current = readString(text, mask, refProp.valueAt);
  return {
    text: text.slice(0, refProp.valueAt) + JSON.stringify(ref) + text.slice(current.end),
    from: current.value,
  };
}

/** Read `<dir>/rulesync.jsonc`. `global` is strict `true`. Targets match `readRulesyncConfig`, including its default. */
export function readGlobalConfig(dir: string): GlobalConfigResult {
  const parsed = loadJsoncObject(path.join(dir, "rulesync.jsonc"));
  if (parsed === "missing" || parsed === "error") return parsed;
  if (parsed.global !== true) return "not-global";
  const targets = configTargets(parsed);
  if (!targets) return "error";
  return { global: true, targets };
}

/** Expand a leading `~` or `~/` to `home`, then return an absolute path. `~user` is left as a relative path. */
export function resolveRulesyncDir(dir: string, home = os.homedir()): string {
  let expanded = dir;
  if (dir === "~") expanded = home;
  else if (dir.startsWith("~/") || (path.sep !== "/" && dir.startsWith(`~${path.sep}`)))
    expanded = path.join(home, dir.slice(2));
  return path.resolve(expanded);
}

/** `<home>/.aiglobal` when its rulesync.jsonc is global, otherwise null. */
export function findAiglobal(home: string = os.homedir()): string | null {
  const dir = path.join(home, ".aiglobal");
  return typeof readGlobalConfig(dir) === "object" ? dir : null;
}

export type ChannelPromptInput = {
  via?: "plugin" | "rulesync";
  hasRecord: boolean;
  /** install, TTY, no `--only`. `--dry-run` still counts. */
  interactive: boolean;
  rulesyncOnPath: boolean;
  /** `findAiglobal`: the directory, or null. */
  aiglobal: string | null;
};

/** Ask about the rulesync channel, or null to keep the default (flag, record, or plugins). */
export function channelPrompt(
  input: ChannelPromptInput,
): { confirm: string } | { askDir: true } | null {
  if (!input.interactive || input.via || input.hasRecord || !input.rulesyncOnPath) return null;
  if (input.aiglobal) return { confirm: input.aiglobal };
  return { askDir: true };
}
