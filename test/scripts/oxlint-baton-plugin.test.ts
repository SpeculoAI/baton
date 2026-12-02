import assert from "node:assert/strict";
import test from "node:test";

import plugin from "#scripts/oxlint-baton-plugin";

type AstNode = {
  type: string;
  operator?: string;
  value?: unknown;
  left?: AstNode;
  right?: AstNode;
  test?: AstNode | null;
  expressions?: unknown[];
  quasis?: { value?: { cooked?: string | null; raw?: string } }[];
};

const rule = plugin.rules["no-per-target-branch"];

function messages(kind: "BinaryExpression" | "SwitchCase", node: AstNode): string[] {
  const found: string[] = [];
  const visitors = rule.create({
    report(descriptor) {
      found.push(descriptor.message);
    },
  });
  visitors[kind](node);
  return found;
}

const literal = (value: string): AstNode => ({ type: "Literal", value });
const ident = (name: string): AstNode => ({ type: "Identifier", value: name });
const bareTemplate = (value: string): AstNode => ({
  type: "TemplateLiteral",
  expressions: [],
  quasis: [{ value: { cooked: value, raw: value } }],
});

test("flags equality and switch cases on adapter id literals", () => {
  assert.match(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: "===",
      left: ident("target"),
      right: literal("codex"),
    })[0] ?? "",
    /codex/,
  );
  assert.match(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: "!==",
      left: literal("kimi"),
      right: ident("target"),
    })[0] ?? "",
    /kimi/,
  );
  assert.match(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: "==",
      left: ident("target"),
      right: bareTemplate("cursor"),
    })[0] ?? "",
    /cursor/,
  );
  assert.match(
    messages("SwitchCase", { type: "SwitchCase", test: literal("agy") })[0] ?? "",
    /agy/,
  );
  assert.match(
    messages("SwitchCase", { type: "SwitchCase", test: bareTemplate("claude") })[0] ?? "",
    /claude/,
  );
});

test("ignores non-target strings and unrelated comparisons", () => {
  assert.deepEqual(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: "===",
      left: ident("mode"),
      right: literal("write"),
    }),
    [],
  );
  assert.deepEqual(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: ">",
      left: ident("n"),
      right: literal("codex"),
    }),
    [],
  );
  assert.deepEqual(
    messages("BinaryExpression", {
      type: "BinaryExpression",
      operator: "===",
      left: ident("target"),
      right: {
        type: "TemplateLiteral",
        expressions: [ident("id")],
        quasis: [{ value: { cooked: "", raw: "" } }, { value: { cooked: "", raw: "" } }],
      },
    }),
    [],
  );
  assert.deepEqual(messages("SwitchCase", { type: "SwitchCase", test: literal("low") }), []);
  assert.deepEqual(messages("SwitchCase", { type: "SwitchCase", test: null }), []);
});
