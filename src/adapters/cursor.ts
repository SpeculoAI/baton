import { redact } from "#src/shared/redact";
import type { Adapter, BatonEvent, EventData, ToolKind, TurnUsage } from "#src/types";

import { authHit, shellIntent, usageEvent, which } from "./common.ts";

const AUTH = ["not authenticated", "please log in", "agent login"];
const KINDS = new Map<string, ToolKind>([
  ["read", "read"],
  ["grep", "search"],
  ["glob", "search"],
  ["edit", "edit"],
  ["delete", "edit"],
  ["shell", "shell"],
]);

function normalizeUsage(raw: TurnUsage["raw"]): Omit<TurnUsage, "raw"> | undefined {
  const {
    inputTokens,
    cacheReadTokens: cached_input,
    cacheWriteTokens,
    outputTokens: output,
    reasoningTokens: reasoning,
  } = raw;
  const input = inputTokens + cached_input + cacheWriteTokens;
  if (![input, cached_input, output].every(Number.isFinite)) return undefined;
  return { input, cached_input, output, ...(reasoning === undefined ? {} : { reasoning }) };
}

function event(data: EventData): BatonEvent[] {
  return [{ ts: new Date().toISOString(), turn: 0, ...data }];
}

function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function modelFrom(line: string): string | null {
  const obj = parse(line);
  return obj?.type === "system" &&
    obj.subtype === "init" &&
    typeof obj.model === "string" &&
    obj.model.trim()
    ? obj.model.trim()
    : null;
}

export const cursor: Adapter = {
  id: "cursor",
  capabilities: {
    model: {
      support: "supported",
      listHint: "run `cursor-agent --list-models` to list available models",
      resolve: (value) => value.trim(),
    },
    // Verified 2026-11-23 (cursor-agent 2026.11.22): any `<id>[effort=…]` form is rejected ("Cannot use this model");
    // the tier lives in the model id itself (e.g. gpt-5.3-codex-high), so `--effort` cannot be mapped.
    effort: {
      support: "unsupported",
      reason: "the tier is embedded in the model id",
      hint: "pick a model id that embeds the tier (see `cursor-agent --list-models`), e.g. --model gpt-5.3-codex-high",
    },
    readonly: { support: "supported", resolve: () => "agent-enforced" },
    usage: { support: "supported", cumulative: false, normalize: normalizeUsage },
    modelDiscovery: { support: "supported", source: "stream", read: modelFrom },
    // Verified 2026-11-21: AGENTS.md, .cursor/rules/*.mdc, .cursorrules. --approve-mcps defaults false.
    rules: {
      support: "supported",
      files: ["AGENTS.md", ".cursor/rules", ".cursorrules"],
      rulesyncTarget: "cursor",
      importSource: { label: ".cursor/rules", files: [".cursor/rules", ".cursorrules"] },
      gates: {
        mcp: "Project MCP servers need --approve-mcps; Baton only passes --trust, so project MCP may not load.",
      },
    },
  },
  resolve(env) {
    // The cursor-agent name does not collide with the IDE's `cursor` and is matched before any other `agent` on PATH.
    return which(["cursor-agent", "agent"], env);
  },
  build({ bin, cwd, prompt, sessionId, model, mode }) {
    const args = ["--print"];
    if (mode === "readonly") args.push("--mode", "ask");
    else args.push("--force");
    args.push("--trust", "--output-format", "stream-json", "--workspace", cwd);
    const modelArg = model?.trim() || undefined;
    if (modelArg) args.push("--model", modelArg);
    if (sessionId) args.push("--resume", sessionId);
    // Prompt on stdin, not argv (keeps multi-line prompts safe across shells).
    return { command: bin, args, stdin: prompt, ...(modelArg ? { modelArg } : {}) };
  },
  sessionIdFrom(line) {
    const obj = parse(line);
    return obj?.type === "system" && obj.subtype === "init" && typeof obj.session_id === "string"
      ? obj.session_id
      : null;
  },
  parseLine(line) {
    const obj = parse(line);
    if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return null;
    // init is handled by sessionIdFrom; user is the prompt echo; thinking is a per-character increment that would only flood the output.
    if (["system", "user", "thinking"].includes(obj.type)) return [];
    if (obj.type === "assistant") {
      const text = (obj.message?.content ?? [])
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("");
      return text ? event({ type: "message", text }) : [];
    }
    if (obj.type === "tool_call" && obj.tool_call && typeof obj.tool_call === "object") {
      const key = Object.keys(obj.tool_call)[0];
      if (!key) return null;
      const call = obj.tool_call[key] ?? {};
      const name = key.replace(/ToolCall$/, "");
      const args = call.args ?? {};
      const kind = KINDS.get(name) ?? "other";
      const intent =
        obj.subtype === "started" && kind === "shell" && typeof args.command === "string"
          ? shellIntent(args.command)
          : undefined;
      const detail = redact(String(args.command ?? args.path ?? JSON.stringify(args))).slice(
        0,
        200,
      );
      if (obj.subtype === "started")
        return event({ type: "tool_call", name, kind, ...(intent ? { intent } : {}), detail });
      if (obj.subtype === "completed")
        return event({ type: "tool_result", name, ok: Boolean(call.result?.success), detail });
      return null;
    }
    if (obj.type === "result") {
      // The assistant event already carries the final text.
      const errors = obj.is_error
        ? event({
            type: "error",
            text: redact(String(obj.result ?? "cursor returned an error")),
            terminal: true,
          })
        : [];
      const usage = usageEvent(obj.usage, normalizeUsage);
      return usage ? [...errors, ...event(usage)] : errors;
    }
    return null;
  },
  isAuthFailure(text) {
    return authHit(text, AUTH);
  },
};
