import assert from "node:assert/strict";
import test from "node:test";

import { cursor } from "#src/adapters/cursor";
import { resolveAdapterOptions } from "#src/adapters/index";

test("cursor --effort is unsupported even with --allow-weak", () => {
  for (const effort of ["ultra", "low", "high"] as const) {
    assert.throws(
      () => resolveAdapterOptions(cursor, { effort, allowWeak: true }),
      (error: Error) => {
        assert.match(error.message, /cursor does not support --effort/);
        assert.match(error.message, /--list-models/);
        return true;
      },
    );
  }
});

test("cursor model resolves to the trimmed id and is omitted when blank", () => {
  assert.equal(resolveAdapterOptions(cursor, { model: "grok-4.7-xhigh" }).model, "grok-4.7-xhigh");
  assert.equal(resolveAdapterOptions(cursor, { model: "  gpt-5.2  " }).model, "gpt-5.2");
  assert.equal(resolveAdapterOptions(cursor, { model: null }).model, undefined);
  assert.equal(resolveAdapterOptions(cursor, {}).model, undefined);
});

test("cursor.build: model passed once; effort is not an argv flag", () => {
  const onlyModel = cursor.build({
    bin: "c",
    cwd: "/w",
    prompt: "p",
    sessionId: null,
    reasoningEffort: null,
    model: "grok-4.7-xhigh",
  });
  assert.equal(onlyModel.args.filter((arg) => arg === "--model").length, 1);
  assert.ok(onlyModel.args.includes("grok-4.7-xhigh"));
  const none = cursor.build({
    bin: "c",
    cwd: "/w",
    prompt: "p",
    sessionId: null,
    reasoningEffort: null,
    model: null,
  });
  assert.equal(none.args.includes("--model"), false);
  const effort = cursor.build({
    bin: "c",
    cwd: "/w",
    prompt: "p",
    sessionId: null,
    reasoningEffort: "low",
    model: null,
  });
  assert.equal(
    effort.args.some((arg) => /effort/.test(arg)),
    false,
  );
});
