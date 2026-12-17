import fs from "node:fs";
import path from "node:path";

import type { EventData, ShellIntent, TurnUsage } from "#src/types";

export { which } from "#src/shared/process";

const VERIFY_COMMAND =
  /^(?:npm|pnpm|yarn|npx|node[ \t]+--test|vitest|jest|tsc|eslint|prettier|pytest|go[ \t]+test|cargo|make)(?=\s|$)/;
const EXPLORE_COMMAND =
  /^(?:rg|grep|cat|sed[ \t]+-n|head|tail|ls|find|fd|wc|nl|tree|stat|git[ \t]+(?:status|log|show|diff|grep|ls-files|blame)|codegraph)(?=\s|$)/;
const EDIT_COMMAND = /^(?:apply_patch(?=\s|$)|(?:sed|perl)[ \t]+(?:-[^\s]*i|--in-place)(?=\s|$))/;
const SCRIPT_RUNNER = /^(?:python3?|node)(?=\s|$)/;
const GENERIC_SCRIPT_WRITE =
  /\.(?:write_text|write_bytes)\s*\(|\b(?:writeFileSync|appendFileSync|writeFile)\s*\(|\bopen\s*\([^)\n]*,\s*['"][^'"]*[wa]/;
const SCRIPT_WRITE_TARGET =
  /(?:Path\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*write_(?:text|bytes)|(?:writeFileSync|appendFileSync|writeFile)\s*\(\s*(['"])([^'"]+)\3|\bopen\s*\(\s*(['"])([^'"]+)\5\s*,\s*['"][^'"]*[wa])/g;

function isTempTarget(raw: string): boolean {
  const target = raw.replace(/^['"]|['"]$/g, "");
  return /^(?:&|\/dev\/null$|\/tmp(?:\/|$)|\$TMPDIR\b|\$\{TMPDIR\})/.test(target);
}

function hasFileRedirect(segment: string): boolean {
  const pattern = /"(?:\\.|[^"\\])*"|'[^']*'|\\[^\r\n]|(\d*&?>>?\|?)[ \t]*([^\s;&|<>]+)/g;
  for (const match of segment.matchAll(pattern)) {
    const op = match[1];
    const target = match[2];
    if (!op || !target) continue;
    if (/^(?:2|&)/.test(op)) continue;
    if (!isTempTarget(target)) return true;
  }
  return false;
}

function isTeeFileWrite(segment: string): boolean {
  if (!/^tee(?=\s|$)/.test(segment)) return false;
  const args = segment.trim().split(/\s+/).slice(1);
  return args.some((arg) => !arg.startsWith("-") && !isTempTarget(arg));
}

function isInlineScriptWrite(rawBody: string, commands: string[]): boolean {
  if (!commands.some((segment) => SCRIPT_RUNNER.test(segment))) return false;
  if (!GENERIC_SCRIPT_WRITE.test(rawBody)) return false;
  const targets: string[] = [];
  for (const match of rawBody.matchAll(SCRIPT_WRITE_TARGET)) {
    const target = match[2] ?? match[4] ?? match[6];
    if (target) targets.push(target);
  }
  return targets.length === 0 || targets.some((target) => !isTempTarget(target));
}

export function shellIntent(command: string): ShellIntent | undefined {
  const text = command.trim();
  const wrapper = /^(?:[^\s]+\/)?(?:zsh|bash|sh)[ \t]+-(?:lc|c)[ \t]+(['"])([\s\S]*)\1$/.exec(text);
  const rawBody = wrapper?.[2] ?? text;
  // shortcut: skips common single heredocs, use a shell parser if complex syntax needs accurate classification.
  const body = rawBody.replace(
    /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\b\1([^\r\n]*)\r?\n[\s\S]*?^\t*\2\r?$/gm,
    "$3",
  );
  const segments: string[] = [];
  let start = 0;
  for (const match of body.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|\\[^\r\n]|(&&|\|\||[;|\n])/g)) {
    if (!match[1]) continue;
    segments.push(body.slice(start, match.index));
    start = match.index + match[0].length;
  }
  segments.push(body.slice(start));
  const commands = segments.map((segment) => segment.trim()).filter(Boolean);
  if (
    commands.some(
      (segment) =>
        EDIT_COMMAND.test(segment) || isTeeFileWrite(segment) || hasFileRedirect(segment),
    ) ||
    isInlineScriptWrite(rawBody, commands)
  ) {
    return "edit";
  }
  if (commands.some((segment) => VERIFY_COMMAND.test(segment))) return "verify";
  if (commands.length && commands.every((segment) => EXPLORE_COMMAND.test(segment)))
    return "explore";
  return undefined;
}

export function usageEvent(
  value: unknown,
  normalize: (raw: TurnUsage["raw"]) => Omit<TurnUsage, "raw"> | undefined,
): Extract<EventData, { type: "usage" }> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw: TurnUsage["raw"] = Object.fromEntries(
    Object.entries(value).filter(
      ([, count]) => typeof count === "number" && Number.isFinite(count),
    ),
  );
  const usage = normalize(raw);
  return usage && { type: "usage", ...usage, raw };
}

export function authHit(text: string, phrases: string[]) {
  const hay = String(text || "").toLowerCase();
  return phrases.some((phrase) => hay.includes(phrase));
}

// cmd.exe cuts a .cmd/.bat argument at the first newline and has no safe escaping for these.
const CMD_UNSAFE = /[\r\n&|<>^%!"()]/;
const WIN_CMDLINE_MAX = 32767;

/** For CLIs that take the prompt in argv: refuse what Windows would truncate or reinterpret, instead of running a damaged prompt. */
export function assertArgvSafe(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  hint?: string,
) {
  if (platform !== "win32") return;
  const base = path.win32.basename(bin);
  if (/\.(cmd|bat)$/i.test(base) && args.some((arg) => CMD_UNSAFE.test(arg))) {
    throw new Error(
      `${base} is a .cmd/.bat shim: Windows runs it through cmd.exe, which cuts a multi-line prompt at the first newline and cannot safely pass & | < > ^ % ! " ( ).${hint ? ` ${hint}` : ""}`,
    );
  }
  // shortcut: counts each argument plus quotes and a space, ignoring escape growth; exact enough to fail before CreateProcess does.
  const length = [bin, ...args].reduce((sum, arg) => sum + arg.length + 3, 0);
  if (length > WIN_CMDLINE_MAX)
    throw new Error(
      `The command line is ${length} characters; Windows allows at most ${WIN_CMDLINE_MAX}.`,
    );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Top-level quoted TOML string. Ignores comments and stops at the first `[section]`. */
export function readTopLevelTomlString(filePath: string, key: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const pattern = new RegExp(
    `^${escapeRegExp(key)}\\s*=\\s*(?:"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"|'([^']*)')`,
  );
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = pattern.exec(line);
    const value = (match?.[1] ?? match?.[2])?.trim();
    if (value) return value;
  }
  return null;
}
