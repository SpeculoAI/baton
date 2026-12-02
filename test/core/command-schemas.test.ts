import assert from "node:assert/strict";
import test from "node:test";

import {
  ApplyInputSchema,
  AuthorSchema,
  CancelInputSchema,
  DiffInputSchema,
  EffortSchema,
  FilesSchema,
  InstallChoiceSchema,
  InstallInputSchema,
  LsInputSchema,
  parseCommandInput,
  PruneInputSchema,
  ReplyInputSchema,
  ReportInputSchema,
  ResultInputSchema,
  RulesInitInputSchema,
  RulesModeSchema,
  ScopeOnViolationSchema,
  StartInputSchema,
  StatsInputSchema,
  StatusInputSchema,
  TailInputSchema,
  TargetSchema,
  TaskModeSchema,
  ViaChannelSchema,
  WaitInputSchema,
  WorktreeAddInputSchema,
  WorktreeLsInputSchema,
  WorktreeRmInputSchema,
  WriteSafetySchema,
} from "#src/core/command-schemas";

const fail = (schema: Parameters<typeof parseCommandInput>[0], raw: unknown) =>
  assert.throws(
    () => parseCommandInput(schema, raw),
    (error: unknown) => {
      const message = (error as Error).message;
      assert.equal(message.includes("\n"), false);
      assert.equal(message.includes("ZodError"), false);
      return true;
    },
  );

test("parseCommandInput accepts a valid start and keeps one-line errors", () => {
  const parsed = parseCommandInput(StartInputSchema, { target: "kimi", prompt: "ship it" });
  assert.equal(parsed.target, "kimi");
  assert.equal(parsed.prompt, "ship it");
  assert.equal(parsed.idleTimeout, undefined);

  assert.throws(
    () => parseCommandInput(StartInputSchema, { target: "nope", prompt: "x" }),
    (error: unknown) => {
      const message = (error as Error).message;
      assert.equal(message, "Unknown target: nope");
      assert.equal(message.includes("\n"), false);
      return true;
    },
  );
});

test("field schemas reject invalid enums", () => {
  assert.equal(parseCommandInput(TargetSchema, "agy"), "agy");
  assert.throws(() => parseCommandInput(EffortSchema, "max"), /Unknown effort/);
  assert.throws(() => parseCommandInput(TaskModeSchema, "ask"), /mode must be readonly or write/);
  assert.throws(
    () => parseCommandInput(ScopeOnViolationSchema, ""),
    /scope-on-violation must be warn or fail/,
  );
  assert.throws(
    () => parseCommandInput(RulesModeSchema, "on"),
    /rules must be check, pointer, or off/,
  );
  assert.throws(() => parseCommandInput(AuthorSchema, "user"), /as must be host or human/);
  assert.throws(
    () => parseCommandInput(InstallChoiceSchema, "local"),
    /--install must be project, global or skip/,
  );
  assert.throws(
    () => parseCommandInput(ViaChannelSchema, "npm"),
    /--via must be plugin or rulesync/,
  );
  assert.equal(parseCommandInput(EffortSchema, "xhigh"), "xhigh");
  assert.equal(
    parseCommandInput(ReplyInputSchema, { taskId: "t", prompt: "go", effort: "xhigh" }).effort,
    "xhigh",
  );
  assert.equal(
    parseCommandInput(ReplyInputSchema, { taskId: "t", prompt: "go", effort: "" }).effort,
    "",
  );
  assert.throws(
    () => parseCommandInput(ReplyInputSchema, { taskId: "t", prompt: "go", effort: "turbo" }),
    /Unknown effort/,
  );
  assert.deepEqual(parseCommandInput(FilesSchema, ["a"]), ["a"]);
});

test("start rejects blank prompts, bad numbers, and write-safety conflicts", () => {
  fail(StartInputSchema, { target: "codex", prompt: "  " });
  assert.throws(
    () => parseCommandInput(StartInputSchema, { target: "codex", prompt: "" }),
    /prompt is missing/,
  );
  assert.throws(
    () => parseCommandInput(StartInputSchema, { target: "codex", prompt: "x", idleTimeout: 0 }),
    /idle_timeout must be a positive number/,
  );
  assert.throws(
    () =>
      parseCommandInput(StartInputSchema, {
        target: "codex",
        prompt: "x",
        idleTimeout: Number.POSITIVE_INFINITY,
      }),
    /idle_timeout must be a positive number/,
  );
  assert.throws(
    () => parseCommandInput(StartInputSchema, { target: "codex", prompt: "x", maxDuration: -1 }),
    /max_duration must be a positive number/,
  );
  assert.throws(
    () =>
      parseCommandInput(StartInputSchema, {
        target: "codex",
        prompt: "x",
        mode: "readonly",
        isolate: true,
      }),
    /only for --mode write/,
  );
  assert.throws(
    () =>
      parseCommandInput(StartInputSchema, {
        target: "codex",
        prompt: "x",
        mode: "readonly",
        allowDirty: true,
      }),
    /only for --mode write/,
  );
  assert.throws(
    () =>
      parseCommandInput(StartInputSchema, {
        target: "codex",
        prompt: "x",
        mode: "write",
        isolate: true,
        allowDirty: true,
      }),
    /cannot be combined/,
  );
  assert.equal(
    parseCommandInput(WriteSafetySchema, { mode: "write", isolate: true }).isolate,
    true,
  );
});

test("wait, apply, and rules init encode mutual exclusion", () => {
  assert.throws(
    () => parseCommandInput(WaitInputSchema, { taskIds: ["t"], untilDone: true, forSeconds: 10 }),
    /--until-done and --for cannot be used together/,
  );
  assert.throws(
    () => parseCommandInput(WaitInputSchema, { taskIds: ["t"], forSeconds: -1 }),
    /non-negative number of seconds/,
  );
  assert.equal(parseCommandInput(WaitInputSchema, { taskIds: ["t"] }).untilDone, undefined);

  assert.throws(
    () => parseCommandInput(ApplyInputSchema, { taskId: "t", message: "a", messageFile: "b" }),
    /--message and --message-file cannot be used together/,
  );
  assert.equal(parseCommandInput(ApplyInputSchema, { taskId: "t", remove: true }).remove, true);

  assert.throws(
    () =>
      parseCommandInput(RulesInitInputSchema, {
        source: "claude",
        template: true,
        positionals: [],
      }),
    /--source and --template cannot be used together/,
  );
  assert.equal(
    parseCommandInput(RulesInitInputSchema, { template: true, positionals: [] }).template,
    true,
  );
});

test("remaining command schemas accept their valid inputs", () => {
  assert.equal(
    parseCommandInput(ReplyInputSchema, { taskId: "t", prompt: "next" }).author,
    undefined,
  );
  assert.equal(parseCommandInput(ResultInputSchema, { taskId: "t", turn: 2 }).turn, 2);
  assert.throws(
    () => parseCommandInput(ResultInputSchema, { taskId: "t", turn: 1.5 }),
    /turn must be a positive integer/,
  );
  assert.equal(parseCommandInput(DiffInputSchema, { taskId: "t", stat: true }).stat, true);
  assert.equal(parseCommandInput(LsInputSchema, { all: true }).all, true);
  assert.equal(parseCommandInput(StatsInputSchema, { target: "cursor" }).target, "cursor");
  assert.equal(parseCommandInput(PruneInputSchema, { older: 0, positionals: [] }).older, 0);
  assert.throws(
    () => parseCommandInput(PruneInputSchema, { positionals: ["x"] }),
    /prune requires --older days/,
  );
  assert.equal(parseCommandInput(WorktreeAddInputSchema, { name: "job" }).name, "job");
  assert.equal(parseCommandInput(WorktreeRmInputSchema, { name: "job", force: true }).force, true);
  assert.deepEqual(parseCommandInput(WorktreeLsInputSchema, {}), {});
  assert.equal(
    parseCommandInput(ReportInputSchema, { taskId: "t", count: 1, submit: false }).taskId,
    "t",
  );
  assert.throws(
    () => parseCommandInput(ReportInputSchema, { count: 2 }),
    /report takes at most one task_id/,
  );
  assert.equal(
    parseCommandInput(InstallInputSchema, { action: "update", positionals: [] }).action,
    "update",
  );
  assert.equal(parseCommandInput(StatusInputSchema, { taskId: "t" }).taskId, "t");
  assert.equal(parseCommandInput(CancelInputSchema, { taskId: "t" }).taskId, "t");
  assert.equal(parseCommandInput(TailInputSchema, { taskId: "t", follow: true }).follow, true);
});
