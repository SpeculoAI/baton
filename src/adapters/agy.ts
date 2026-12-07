import { redact } from "#src/shared/redact";
import type { Adapter, BatonEvent, Effort, EventData, ToolKind, TurnUsage } from "#src/types";

import { authHit, shellIntent, usageEvent, which } from "./common.ts";

const AUTH = ["not logged in", "please log in", "authentication required"];
const KINDS = new Map<string, ToolKind>([
  ["read_file", "read"],
  ["grep_search", "search"],
  ["find_by_name", "search"],
  ["edit_file", "edit"],
  ["write_file", "edit"],
  ["run_command", "shell"],
]);

function normalizeUsage(raw: TurnUsage["raw"]): Omit<TurnUsage, "raw"> | undefined {
  const {
    input_tokens,
    cache_read_tokens: cached_input,
    output_tokens: output,
    thinking_tokens: reasoning,
  } = raw;
  const input = input_tokens + cached_input;
  if (![input, cached_input, output].every(Number.isFinite)) return undefined;
  return { input, cached_input, output, ...(reasoning === undefined ? {} : { reasoning }) };
}

function effortArg(effort: Effort): string {
  return effort === "ultra" ? "max" : effort;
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

function parseJsonUnknown(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function parseAgyErrorLine(line: string): BatonEvent[] | null {
  const prefix = "AGY_ERROR:";
  const idx = line.indexOf(prefix);
  if (idx < 0) return null;
  const raw = parseJsonUnknown(line.slice(idx + prefix.length).trim());
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const text =
    typeof record.short_error === "string" && record.short_error.trim()
      ? record.short_error.trim()
      : typeof record.message === "string" && record.message.trim()
        ? record.message.trim()
        : line.trim();
  const code = typeof record.error_code === "number" ? record.error_code : undefined;
  const status = typeof record.status === "string" ? record.status : undefined;
  const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
  return event({
    type: "error",
    text: redact(text),
    terminal: true,
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(retryable === undefined ? {} : { retryable }),
  });
}

export const agy: Adapter = {
  id: "agy",
  capabilities: {
    model: {
      support: "supported",
      listHint: "run `agy models` to list available models",
      resolve: (value) => value.trim(),
    },
    effort: { support: "supported", resolve: effortArg },
    readonly: { support: "supported", resolve: () => "agent-enforced" },
    usage: { support: "supported", cumulative: true, normalize: normalizeUsage },
    modelDiscovery: {
      support: "unsupported",
      reason: "agy init events do not include a model field",
    },
    // Verified 2026-11-21: AGENTS.md / GEMINI.md / .agents/rules (and legacy .agent/rules). No load gates surveyed.
    rules: {
      support: "supported",
      files: [
        "AGENTS.md",
        "GEMINI.md",
        ".agents/AGENTS.md",
        ".agents/GEMINI.md",
        ".agents/rules",
        ".agent/rules",
      ],
      rulesyncTarget: "antigravity-cli",
      importSource: {
        label: "GEMINI.md",
        files: ["GEMINI.md", ".agents/rules", "AGENTS.md"],
      },
    },
  },
  resolve(env) {
    return which(["agy"], env);
  },
  build({ bin, prompt, sessionId, reasoningEffort, model, mode }) {
    // Verified 2026-11-25: agy has no plain-text stdin. `--print=` (empty) plus stream-json input reads one {"event":"user","message":{"content":…}} line per turn from stdin.
    const args = [
      "--print=",
      "--mode",
      mode === "readonly" ? "plan" : "accept-edits",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];
    if (reasoningEffort) args.push("--effort", effortArg(reasoningEffort));
    const modelArg = model?.trim() || undefined;
    if (modelArg) args.push("--model", modelArg);
    if (sessionId) args.push("--conversation", sessionId);
    return {
      command: bin,
      args,
      stdin: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
      ...(modelArg ? { modelArg } : {}),
    };
  },
  sessionIdFrom(line) {
    const obj = parse(line);
    return obj?.event === "init" && typeof obj.conversation_id === "string"
      ? obj.conversation_id
      : null;
  },
  parseLine(line) {
    const obj = parse(line);
    if (!obj || typeof obj !== "object" || typeof obj.event !== "string") return null;
    if (obj.event === "init") return [];
    if (obj.event === "step_update") {
      const step = obj.step_update ?? {};
      // agent_response text_delta events are per-character increments; the full reply appears once in result.response,
      // otherwise marker parsing would only see the last increment.
      if (step.step_type !== "tool") return [];
      const name = String(step.tool_name ?? step.tool_info?.name ?? "tool");
      const parameters = step.tool_info?.parameters ?? {};
      const kind = KINDS.get(name) ?? "other";
      const command = parameters.CommandLine;
      const intent =
        step.state === "ACTIVE" && kind === "shell" && typeof command === "string"
          ? shellIntent(command)
          : undefined;
      const detail = redact(JSON.stringify(parameters)).slice(0, 200);
      if (step.state === "ACTIVE")
        return event({ type: "tool_call", name, kind, ...(intent ? { intent } : {}), detail });
      return event({ type: "tool_result", name, ok: step.state === "DONE", detail });
    }
    if (obj.event === "result") {
      const result = obj.result ?? {};
      const error = typeof result.error === "string" ? result.error : result.error?.message;
      const isError =
        result.status !== "SUCCESS" || result.finished_reason === "error" || Boolean(error);
      const events = isError
        ? event({
            type: "error",
            text: redact(
              String(error || result.response || result.status || "agy returned an error"),
            ),
            terminal: true,
          })
        : typeof result.response === "string" && result.response
          ? event({ type: "message", text: result.response })
          : [];
      const usage = usageEvent(result.usage, normalizeUsage);
      return usage ? [...events, ...event(usage)] : events;
    }
    return null;
  },
  parseStderrLine(line) {
    return parseAgyErrorLine(line);
  },
  isAuthFailure(text) {
    return authHit(text, AUTH);
  },
};
