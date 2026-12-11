import fs from "node:fs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { targetsSupporting } from "#src/adapters/index";
import {
  AuthorSchema,
  EffortSchema,
  FilesSchema,
  ReplyEffortSchema,
  RulesModeSchema,
  ScopeOnViolationSchema,
  TargetSchema,
  TaskModeSchema,
} from "#src/core/command-schemas";
import {
  agents,
  apply,
  cancel,
  diff,
  ls,
  reply,
  result,
  start,
  status,
  wait,
} from "#src/core/tasks";
import { redact } from "#src/shared/redact";

const MAX_WAIT_SECONDS = 55;
const PROGRESS_MS = 15_000;
const DEFAULT_PACKAGE_JSON = new URL("../package.json", import.meta.url);
function listed(ids: readonly string[]): string {
  if (ids.length < 2) return ids.join("");
  return `${ids.slice(0, -1).join(", ")} or ${ids[ids.length - 1]}`;
}

const modelTargets = listed(targetsSupporting("model"));
const effortTargets = listed(targetsSupporting("effort"));
const FILES_SCHEMA = FilesSchema.describe(
  "Files to focus on. Use path:N or path:N-M to inline excerpts. Sensitive files are rejected for excerpts.",
);

function readPackageVersion(packageJsonPath: string | URL): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function withStaleVersionWarning(
  value: unknown,
  startedVersion: string,
  packageJsonPath: string | URL,
): unknown {
  const currentVersion = readPackageVersion(packageJsonPath);
  if (!currentVersion || currentVersion === startedVersion) return value;
  const note = `Baton was updated on disk (${startedVersion} -> ${currentVersion}). Restart this host session to load the updated skills and MCP.`;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const warning = typeof obj.warning === "string" && obj.warning ? `${obj.warning}\n${note}` : note;
  return { ...obj, warning };
}

// Each tool only delegates to tasks.ts; the MCP process keeps no task state, so tasks remain readable after a restart.
async function respond(
  run: () => unknown,
  startedVersion: string,
  packageJsonPath: string | URL,
): Promise<{ content: { type: "text"; text: string }[] }> {
  let value: unknown;
  try {
    value = await run();
  } catch (error) {
    value = { status: "failed", summary: redact((error as Error).message) };
  }
  value = withStaleVersionWarning(value, startedVersion, packageJsonPath);
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function createServer(options: { packageJsonPath?: string | URL } = {}): McpServer {
  const packageJsonPath = options.packageJsonPath ?? DEFAULT_PACKAGE_JSON;
  const startedVersion = readPackageVersion(packageJsonPath) ?? "0.0.0";
  const call = (run: () => unknown) => respond(run, startedVersion, packageJsonPath);
  const server = new McpServer({ name: "baton", version: startedVersion });
  server.registerTool(
    "list_agents",
    { description: "List local CLIs available for delegation and whether each is installed." },
    () => call(() => ({ agents: agents() })),
  );
  server.registerTool(
    "delegate_task",
    {
      description:
        "Delegate a bounded task to another local AI CLI. Returns task_id immediately (status=running); the task runs in a separate process and survives exit of this MCP process or the host session. Then use task_wait for a bounded wait.",
      inputSchema: {
        target_agent: TargetSchema,
        prompt: z.string(),
        files: FILES_SCHEMA,
        reasoning_effort: EffortSchema.optional().describe(
          `Reasoning effort (${effortTargets}; ultra maps to max on claude and agy).`,
        ),
        model: z
          .string()
          .optional()
          .describe(`Per-task model (${modelTargets}; stored in meta and carried over by reply).`),
        idle_timeout_seconds: z
          .number()
          .optional()
          .describe("Stop after this long with no output at all; default 600."),
        max_duration_seconds: z
          .number()
          .optional()
          .describe("Maximum total duration per turn; default unlimited."),
        cwd: z.string().optional(),
        scope: z
          .array(z.string())
          .optional()
          .describe(
            "Path globs allowed to change (repeatable); checked against the net changes after the task ends.",
          ),
        scope_on_violation: ScopeOnViolationSchema.optional().describe(
          "Out-of-scope policy; default warn.",
        ),
        mode: TaskModeSchema.optional().describe(
          "Permission mode; default write. readonly maps to each CLI's read-only flags.",
        ),
        allow_weak: z
          .boolean()
          .optional()
          .describe(
            "Explicitly allow --mode readonly only when the target cannot enforce read-only.",
          ),
        isolate: z
          .boolean()
          .optional()
          .describe("Create a git worktree and run the write job there (default false)."),
        allow_dirty: z
          .boolean()
          .optional()
          .describe("Allow in-place write on a dirty working tree (default false)."),
        rules: RulesModeSchema.optional().describe(
          "Project rules discovery; default check. pointer injects unread rule paths into the first-turn prompt.",
        ),
        check: z
          .string()
          .optional()
          .describe(
            "Shell command Baton runs in the task cwd after each successful turn; a non-zero exit ends the turn as check_failed.",
          ),
      },
    },
    (args) =>
      call(() =>
        start({
          target: args.target_agent,
          prompt: args.prompt,
          files: args.files,
          cwd: args.cwd,
          reasoningEffort: args.reasoning_effort,
          model: args.model,
          idleTimeout: args.idle_timeout_seconds,
          maxDuration: args.max_duration_seconds,
          scope: args.scope,
          scopeOnViolation: args.scope_on_violation,
          mode: args.mode,
          allowWeak: args.allow_weak,
          isolate: args.isolate,
          allowDirty: args.allow_dirty,
          rules: args.rules,
          check: args.check,
        }),
      ),
  );
  server.registerTool(
    "task_status",
    {
      description:
        "Get a task's current status. While running, includes liveness (active/quiet/orphaned) and quiet_for_s.",
      inputSchema: { task_id: z.string() },
    },
    (args) => call(() => status(args.task_id)),
  );
  server.registerTool(
    "task_wait",
    {
      description: `Bounded wait: returns as soon as any task leaves running; if still running at wait_seconds (default 50, max ${MAX_WAIT_SECONDS}), returns running and the caller can simply call again.`,
      inputSchema: { task_ids: z.array(z.string()).min(1), wait_seconds: z.number().optional() },
    },
    (args, extra) =>
      call(async () => {
        const seconds = Math.min(Math.max(args.wait_seconds ?? 50, 0), MAX_WAIT_SECONDS);
        const token = extra?._meta?.progressToken;
        let step = 0;
        const timer =
          token == null
            ? null
            : setInterval(() => {
                step += 1;
                const quiet = args.task_ids
                  .map((id) => {
                    try {
                      return `${id.slice(0, 8)} ${status(id).quiet_for_s ?? "?"}s without output`;
                    } catch {
                      return id;
                    }
                  })
                  .join("; ");
                extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: { progressToken: token, progress: step, message: quiet },
                  })
                  .catch(() => {});
              }, PROGRESS_MS);
        try {
          return await wait(args.task_ids, seconds);
        } finally {
          if (timer) clearInterval(timer);
        }
      }),
  );
  server.registerTool(
    "task_result",
    {
      description:
        "Get the agent's full final message of a finished turn (default: the latest), without the tool-call transcript. task_status/task_wait only carry the one-line summary.",
      inputSchema: { task_id: z.string(), turn: z.number().int().optional() },
    },
    (args) => call(() => result(args.task_id, args.turn)),
  );
  server.registerTool(
    "task_diff",
    {
      description:
        "Net change of an --isolate task since its worktree was created (worker commits, edits, and new non-ignored files). stat=true returns a diffstat instead of the patch.",
      inputSchema: { task_id: z.string(), stat: z.boolean().optional() },
    },
    (args) =>
      call(() => ({ task_id: args.task_id, diff: diff(args.task_id, { stat: args.stat }) })),
  );
  server.registerTool(
    "task_apply",
    {
      description:
        "Bring an --isolate task's net change onto the source repo's current branch as one local commit (three-way cherry-pick; never pushes). The repository's Git hooks run on commit. Refusals leave the source repo unchanged, including on hook rejection, staged changes, overlapping dirty or untracked files, an operation in progress, or a conflict. remove=true deletes the worktree and branch after a successful apply. Only with the user's consent.",
      inputSchema: {
        task_id: z.string(),
        remove: z.boolean().optional(),
        message: z.string().optional().describe("Full commit message. Baton appends its trailers."),
        trailers: z
          .array(z.string())
          .optional()
          .describe("Commit trailers ('Key: Value', repeatable), merged with Baton's trailers."),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Explicit env vars forwarded only to git commit hooks (dangerous system/git variables are rejected).",
          ),
      },
    },
    (args) =>
      call(() =>
        apply(args.task_id, {
          remove: args.remove,
          message: args.message,
          trailers: args.trailers,
          env: args.env,
        }),
      ),
  );
  server.registerTool(
    "task_reply",
    {
      description:
        "Start the next turn when the task has a session and its status is needs_input, success, scope_violation, readonly_violation, check_failed, quota_exceeded, not_authenticated, or failed with failure_reason in supervisor_exit, model_unavailable, pre_work_failed. Use as=human for the user's words. The default is host. Returns busy while running.",
      inputSchema: {
        task_id: z.string(),
        prompt: z.string(),
        as: AuthorSchema.optional(),
        files: FILES_SCHEMA,
        scope: z
          .array(z.string())
          .optional()
          .describe("Replace the allowed path globs and take a new scope baseline."),
        add_scope: z
          .array(z.string())
          .optional()
          .describe("Append allowed path globs to the existing scope and keep its baseline."),
        scope_on_violation: ScopeOnViolationSchema.optional().describe(
          "Change the out-of-scope policy for a new or existing scope.",
        ),
        check: z
          .string()
          .optional()
          .describe(
            "Replace the check command for future turns. Pass an empty string to clear it.",
          ),
        model: z
          .string()
          .optional()
          .describe(
            `Override the model for future turns (${modelTargets}). Pass an empty string to clear it.`,
          ),
        reasoning_effort: ReplyEffortSchema.optional().describe(
          `Override reasoning effort for future turns (${effortTargets}; ultra maps to max on claude and agy). Pass an empty string to clear it.`,
        ),
      },
    },
    (args) =>
      call(() =>
        reply(args.task_id, args.prompt, args.as ?? "host", args.files, {
          scope: args.scope,
          addScope: args.add_scope,
          scopeOnViolation: args.scope_on_violation,
          check: args.check,
          model: args.model,
          effort: args.reasoning_effort,
        }),
      ),
  );
  server.registerTool(
    "task_cancel",
    {
      description: "Stop a running task (kills the whole process group).",
      inputSchema: { task_id: z.string() },
    },
    (args) => call(() => cancel(args.task_id)),
  );
  server.registerTool(
    "task_list",
    {
      description:
        "List tasks, newest update first. By default lists only tasks under cwd (or BATON_CWD); all=true lists everything.",
      inputSchema: { all: z.boolean().optional(), cwd: z.string().optional() },
    },
    (args) =>
      call(() => ({
        tasks: ls(args.all ?? false, args.cwd ?? process.env.BATON_CWD ?? process.cwd()),
      })),
  );
  return server;
}

export async function startMcp(): Promise<void> {
  await createServer().connect(new StdioServerTransport());
}
