import { z } from "zod";

import { validateScopeGlob } from "#src/git/scope";
import { ADAPTER_IDS } from "#src/types";

export const TargetSchema = z.enum(ADAPTER_IDS, {
  error: (issue) => `Unknown target: ${String(issue.input)}`,
});
export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "ultra"], "Unknown effort.");
export const ReplyEffortSchema = z.enum(
  ["low", "medium", "high", "xhigh", "ultra", ""],
  "Unknown effort.",
);
export const TaskModeSchema = z.enum(["readonly", "write"], "mode must be readonly or write.");
export const ScopeOnViolationSchema = z.enum(
  ["warn", "fail"],
  "scope-on-violation must be warn or fail.",
);
export const RulesModeSchema = z.enum(
  ["check", "pointer", "off"],
  "rules must be check, pointer, or off.",
);
export const AuthorSchema = z.enum(["host", "human"], "as must be host or human.");
export const InstallChoiceSchema = z.enum(
  ["project", "global", "skip"],
  "--install must be project, global or skip.",
);
export const ViaChannelSchema = z.enum(["plugin", "rulesync"], "--via must be plugin or rulesync.");
export const FilesSchema = z.array(z.string()).optional();

const RulesyncChoiceSchema = z.enum(
  ["project", "global", "skip"],
  "--rulesync must be project, global or skip.",
);

type IssueCtx = { addIssue(issue: string): void };

type WriteSafety = {
  mode?: "readonly" | "write";
  isolate?: boolean;
  allowDirty?: boolean;
};

function refineWriteSafety(value: WriteSafety, ctx: IssueCtx): void {
  if (value.mode === "readonly" && (value.isolate || value.allowDirty)) {
    ctx.addIssue("--isolate and --allow-dirty are only for --mode write.");
    return;
  }
  if (value.isolate && value.allowDirty) {
    ctx.addIssue("--isolate and --allow-dirty cannot be combined.");
  }
}

function refinePositive(value: number | undefined, name: string, ctx: IssueCtx): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value <= 0) ctx.addIssue(`${name} must be a positive number.`);
}

export const WriteSafetySchema = z
  .object({
    mode: TaskModeSchema.optional(),
    isolate: z.boolean().optional(),
    allowDirty: z.boolean().optional(),
  })
  .superRefine(refineWriteSafety);

export const StartInputSchema = z
  .object({
    target: TargetSchema,
    prompt: z.string("prompt is missing."),
    cwd: z.string().optional(),
    files: FilesSchema,
    reasoningEffort: EffortSchema.optional(),
    model: z.string().optional(),
    idleTimeout: z.number("idle_timeout must be a positive number.").optional(),
    maxDuration: z.number("max_duration must be a positive number.").optional(),
    scope: z.array(z.string()).optional(),
    scopeOnViolation: ScopeOnViolationSchema.optional(),
    mode: TaskModeSchema.optional(),
    allowWeak: z.boolean().optional(),
    isolate: z.boolean().optional(),
    allowDirty: z.boolean().optional(),
    rules: RulesModeSchema.optional(),
    check: z.string().optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.prompt.trim()) {
      ctx.addIssue("prompt is missing.");
      return;
    }
    refinePositive(value.idleTimeout, "idle_timeout", ctx);
    refinePositive(value.maxDuration, "max_duration", ctx);
    refineWriteSafety(value, ctx);
  });

export const ReplyInputSchema = z
  .object({
    taskId: z.string().min(1, "reply requires one task_id."),
    prompt: z.string("prompt is missing."),
    author: AuthorSchema.optional(),
    files: FilesSchema,
    scope: z.array(z.string()).optional(),
    addScope: z.array(z.string()).optional(),
    scopeOnViolation: ScopeOnViolationSchema.optional(),
    check: z.string().optional(),
    model: z.string().optional(),
    effort: ReplyEffortSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.prompt.trim()) ctx.addIssue("prompt is missing.");
    if (value.addScope === undefined) return;
    if (value.scope !== undefined) {
      ctx.addIssue("--scope and --add-scope cannot be used together.");
      return;
    }
    if (value.addScope.length === 0 || value.addScope.some((glob) => !glob.trim())) {
      ctx.addIssue("add-scope must not be empty.");
      return;
    }
    for (const glob of value.addScope) {
      try {
        validateScopeGlob(glob);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        ctx.addIssue(error.message);
      }
    }
  });

export const WaitInputSchema = z
  .object({
    taskIds: z.array(z.string()).min(1, "task_ids is missing."),
    untilDone: z.boolean().optional(),
    forSeconds: z.number("for must be a non-negative number of seconds.").optional(),
  })
  .superRefine((value, ctx) => {
    if (value.untilDone && value.forSeconds !== undefined) {
      ctx.addIssue("--until-done and --for cannot be used together.");
      return;
    }
    if (
      value.forSeconds !== undefined &&
      (!Number.isFinite(value.forSeconds) || value.forSeconds < 0)
    ) {
      ctx.addIssue("for must be a non-negative number of seconds.");
    }
  });

function refineTurn(turn: number | undefined, ctx: IssueCtx): void {
  if (turn === undefined) return;
  if (!Number.isInteger(turn) || turn <= 0) ctx.addIssue("turn must be a positive integer.");
}

export const ResultInputSchema = z
  .object({
    taskId: z.string().min(1, "result requires one task_id."),
    turn: z.number("turn must be a positive integer.").optional(),
  })
  .superRefine((value, ctx) => {
    refineTurn(value.turn, ctx);
  });

export const DiffInputSchema = z.object({
  taskId: z.string().min(1, "diff requires one task_id."),
  stat: z.boolean().optional(),
});

const RESERVED_TRAILER_KEYS = new Set(["baton-task", "baton-target"]);
const BLOCKED_ENV_NAMES = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "XDG_CONFIG_HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "IFS",
  "ENV",
  "BASH_ENV",
  "TMPDIR",
  "TEMP",
  "TMP",
  "EDITOR",
  "VISUAL",
]);
const BLOCKED_ENV_PREFIXES = ["GIT_", "LD_", "DYLD_", "NODE_", "NPM_", "SSH_", "GPG_", "BATON_"];

const EnvRecordSchema = z.record(z.string(), z.string());
const ApplyEnvSchema = z.unknown().transform((input, ctx) => {
  const parsed = EnvRecordSchema.safeParse(input);
  if (!parsed.success) {
    ctx.addIssue("Invalid --env entries; expected a record of strings.");
    return z.NEVER;
  }
  // Zod 会丢弃 __proto__，这里按普通环境变量保留自有属性。
  if (
    typeof input === "object" &&
    input !== null &&
    "__proto__" in input &&
    Object.prototype.propertyIsEnumerable.call(input, "__proto__")
  ) {
    if (typeof input.__proto__ === "string") {
      return { ...parsed.data, ["__proto__"]: input.__proto__ };
    }
    ctx.addIssue("Invalid --env value for __proto__; expected a string.");
    return z.NEVER;
  }
  return parsed.data;
});

function refineTrailer(trailer: string, ctx: IssueCtx): void {
  const trimmed = trailer.trim();
  const separator = trimmed.indexOf(":");
  const key = trimmed.slice(0, separator);
  if (
    separator < 0 ||
    /[\r\n\0]/.test(trailer) ||
    !/^[A-Za-z0-9-]+$/.test(key) ||
    !trimmed.slice(separator + 1).trim()
  ) {
    ctx.addIssue("Invalid --trailer entry; expected a single-line Key: Value.");
  } else if (RESERVED_TRAILER_KEYS.has(key.toLowerCase())) {
    ctx.addIssue(`--trailer cannot use reserved key ${key}.`);
  }
}

function refineEnvEntry(name: string, value: string, ctx: IssueCtx): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    ctx.addIssue("Invalid --env variable name; expected [A-Za-z_][A-Za-z0-9_]*.");
    return;
  }
  const upperName = name.toUpperCase();
  if (
    BLOCKED_ENV_NAMES.has(upperName) ||
    BLOCKED_ENV_PREFIXES.some((prefix) => upperName.startsWith(prefix))
  ) {
    ctx.addIssue(`--env cannot override ${name}.`);
  } else if (value.includes("\0")) {
    ctx.addIssue(`--env value for ${name} must not contain NUL.`);
  }
}

export const ApplyInputSchema = z
  .object({
    taskId: z.string().min(1, "apply requires one task_id."),
    remove: z.boolean().optional(),
    message: z.string().optional(),
    messageFile: z.string().optional(),
    trailers: z.array(z.string()).optional(),
    env: ApplyEnvSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.message !== undefined && value.messageFile !== undefined) {
      ctx.addIssue("--message and --message-file cannot be used together.");
    }
    for (const trailer of value.trailers ?? []) refineTrailer(trailer, ctx);
    for (const [name, entry] of Object.entries(value.env ?? {})) refineEnvEntry(name, entry, ctx);
  });

export function parseEnvEntries(entries: string[] | undefined): Record<string, string> | undefined {
  if (!entries?.length) return undefined;
  return Object.fromEntries(
    entries.map((entry) => {
      const separator = entry.indexOf("=");
      if (separator < 0) throw new Error("Invalid --env entry; expected KEY=VAL.");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );
}

export const LsInputSchema = z.object({
  all: z.boolean().optional(),
});

export const StatsInputSchema = z.object({
  target: TargetSchema.optional(),
  since: z.string().optional(),
  all: z.boolean().optional(),
});

export const PruneInputSchema = z
  .object({
    older: z.number("older must be a non-negative number of days.").optional(),
    positionals: z.array(z.string()),
  })
  .superRefine((value, ctx) => {
    if (value.positionals.length > 0 || value.older === undefined) {
      ctx.addIssue("prune requires --older days.");
      return;
    }
    if (!Number.isFinite(value.older) || value.older < 0) {
      ctx.addIssue("older must be a non-negative number of days.");
    }
  });

export const ReportInputSchema = z
  .object({
    taskId: z.string().optional(),
    title: z.string().optional(),
    body: z.string().optional(),
    label: z.array(z.string()).optional(),
    submit: z.boolean().optional(),
    count: z.number(),
  })
  .superRefine((value, ctx) => {
    if (value.count > 1) ctx.addIssue("report takes at most one task_id.");
  });

export const RulesInitInputSchema = z
  .object({
    install: InstallChoiceSchema.optional(),
    source: z.string().optional(),
    template: z.boolean().optional(),
    positionals: z.array(z.string()),
  })
  .superRefine((value, ctx) => {
    if (value.positionals.length > 0) {
      ctx.addIssue("rules init takes no positional arguments.");
      return;
    }
    if (value.source && value.template) {
      ctx.addIssue("--source and --template cannot be used together.");
    }
  });

export const InstallInputSchema = z
  .object({
    action: z.enum(["install", "update", "uninstall"]),
    only: z.array(z.string()).optional(),
    force: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    skipGlobal: z.boolean().optional(),
    via: ViaChannelSchema.optional(),
    rulesyncDir: z.string().optional(),
    syncCommand: z.string().optional(),
    rulesync: RulesyncChoiceSchema.optional(),
    positionals: z.array(z.string()),
  })
  .superRefine((value, ctx) => {
    if (value.positionals.length > 0)
      ctx.addIssue(`${value.action} takes no positional arguments.`);
  });

export const StatusInputSchema = z.object({
  taskId: z.string().min(1, "status requires one task_id."),
});

export const CancelInputSchema = z.object({
  taskId: z.string().min(1, "cancel requires one task_id."),
});

export const TailInputSchema = z.object({
  taskId: z.string().min(1, "tail requires one task_id."),
  follow: z.boolean().optional(),
  raw: z.boolean().optional(),
});

export function parseCommandInput<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues[0]?.message ?? "Invalid input.";
  throw new Error(message.replace(/[\r\n]+/g, " "));
}
