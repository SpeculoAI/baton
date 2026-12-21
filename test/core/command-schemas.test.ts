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
  parseEnvEntries,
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
  WriteSafetySchema,
} from "#src/core/command-schemas";
import { reply } from "#src/core/tasks";
import { sandbox } from "#test/helpers";

const fail = (
  schema: Parameters<typeof parseCommandInput>[0],
  raw: unknown,
  expected?: string,
  hidden: string[] = [],
) =>
  assert.throws(
    () => parseCommandInput(schema, raw),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "Error");
      assert.doesNotMatch(error.message, /[\r\n]|ZodError/);
      if (expected !== undefined) assert.equal(error.message, expected);
      for (const value of hidden) assert.equal(error.message.includes(value), false);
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
  fail(StartInputSchema, { target: "bad\r\ntarget", prompt: "x" }, "Unknown target: bad target");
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
        source: "codexcli",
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

test("reply preserves addScope and rejects its combination with scope", () => {
  const reply = { taskId: "t", prompt: "next" };
  const addScope = ["src/**", "docs/*.md"];
  assert.deepEqual(parseCommandInput(ReplyInputSchema, { ...reply, addScope }).addScope, addScope);
  assert.deepEqual(parseCommandInput(ReplyInputSchema, { ...reply, scope: [] }).scope, []);
  fail(
    ReplyInputSchema,
    { ...reply, scope: [], addScope },
    "--scope and --add-scope cannot be used together.",
  );
});

test("reply rejects empty, blank, negated, and non-string scope additions", () => {
  const reply = { taskId: "t", prompt: "next" };
  for (const addScope of [[], [""], ["src/**", " \t\n"]]) {
    fail(ReplyInputSchema, { ...reply, addScope }, "add-scope must not be empty.");
  }
  fail(
    ReplyInputSchema,
    { ...reply, addScope: ["src/**", "  !src/private/**"] },
    "scope does not support ! negation patterns.",
  );
  fail(ReplyInputSchema, { ...reply, addScope: "src/**" });
  fail(ReplyInputSchema, { ...reply, addScope: [1] });
});

test("apply accepts optional trailers and env overrides", () => {
  const trailers = ["   Co-authored-by: Example Person <example@example.org>  ", "Note: a:b"];
  const env = { _LABEL_2: "a=b", EMPTY: "", PATH_EXTRA: "allowed", GIT: "allowed" };
  const parsed = parseCommandInput(ApplyInputSchema, { taskId: "t", trailers, env });
  assert.deepEqual(parsed.trailers, trailers);
  assert.deepEqual(parsed.env, env);
  assert.deepEqual(parseCommandInput(ApplyInputSchema, { taskId: "t" }), { taskId: "t" });
});

test("apply rejects malformed trailers and reserved keys", () => {
  for (const trailer of [
    "",
    " \t ",
    "Missing colon",
    ": Value",
    "Bad Key: Value",
    "Bad_Key: Value",
    "Note : Value",
    "Note:",
    "Note: \t",
    "Note: first\nsecond",
    "Note: first\rsecond",
    "Note: first\0second",
    "\nNote: value",
    "Note: value\n",
    "\rNote: value",
    "Note: value\r",
    "baton-task: t",
    " BaToN-TaRgEt: codex ",
  ]) {
    fail(ApplyInputSchema, { taskId: "t", trailers: ["Note: valid", trailer] });
  }
  fail(ApplyInputSchema, { taskId: "t", trailers: "Note: valid" });
  fail(ApplyInputSchema, { taskId: "t", trailers: [1] });
});

test("apply rejects malformed env entries without exposing values", () => {
  const hidden = ["env_value_to_hide"];
  const value = hidden[0];
  for (const key of ["", "1NAME", "BAD-NAME", "BAD NAME", "BAD\nNAME", "NAME\r"]) {
    fail(ApplyInputSchema, { taskId: "t", env: { [key]: value } }, undefined, hidden);
  }
  for (const env of [{ VALID: `${value}\0suffix` }, { VALID: { value } }, [value], value]) {
    fail(ApplyInputSchema, { taskId: "t", env }, undefined, hidden);
  }
});

test("apply blocks dangerous env names and prefixes regardless of case", () => {
  const names = [
    "Path",
    "pathext",
    "home",
    "xdg_config_home",
    "userprofile",
    "shell",
    "comspec",
    "ifs",
    "env",
    "bash_env",
    "tmpdir",
    "temp",
    "tmp",
    "editor",
    "visual",
    "gIt_config",
    "ld_preload",
    "dyld_insert",
    "node_options",
    "npm_config",
    "ssh_command",
    "gpg_agent",
    "baton_home",
  ];
  for (const name of names) {
    const value = "blocked_env_value";
    fail(ApplyInputSchema, { taskId: "t", env: { SAFE: "ok", [name]: value } }, undefined, [value]);
  }
});

test("parseEnvEntries splits the first equals sign and keeps the last duplicate", () => {
  assert.equal(parseEnvEntries(undefined), undefined);
  assert.equal(parseEnvEntries([]), undefined);
  assert.deepEqual(parseEnvEntries(["NAME=first", "EMPTY=", "NAME=a=b", "name=other"]), {
    NAME: "a=b",
    EMPTY: "",
    name: "other",
  });
  assert.throws(() => parseEnvEntries(["no_equals_sensitive_input"]), {
    name: "Error",
    message: "Invalid --env entry; expected KEY=VAL.",
  });
});

test("apply validates and preserves an own __proto__ env entry", () => {
  const entries = parseEnvEntries(["__proto__=literal"]);
  const parsed = parseCommandInput(ApplyInputSchema, { taskId: "t", env: entries });
  assert.deepEqual(parsed.env, { ["__proto__"]: "literal" });
  fail(
    ApplyInputSchema,
    { taskId: "t", env: { ["__proto__"]: "hidden_proto_value\0" } },
    undefined,
    ["hidden_proto_value"],
  );
  fail(
    ApplyInputSchema,
    { taskId: "t", env: { ["__proto__"]: { value: "hidden_proto_value" } } },
    undefined,
    ["hidden_proto_value"],
  );
});

test("reply rejects invalid effort before looking up the task", async (t) => {
  const { home } = sandbox(t);
  const originalEnv = process.env;
  process.env = { ...originalEnv, BATON_HOME: home, BATON_DELEGATION: "0" };
  t.after(() => {
    process.env = originalEnv;
  });

  await assert.rejects(
    () =>
      Reflect.apply(reply, undefined, [
        "11111111-1111-4111-8111-111111111111",
        "next",
        "host",
        undefined,
        { effort: "max" },
      ]),
    /Unknown effort\./,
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
