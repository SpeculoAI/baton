import assert from "node:assert/strict";
import test from "node:test";

import { interpret, buildPrompt, OUTPUT_CONTRACT } from "#src/core/contract";

const SOURCE_TAG_RULES = [
  "- [read …], [ran …], [user] and code excerpts are current: use them directly; do not re-read or broad-scan the repository to re-confirm them.",
  "- [mem …], [codegraph] and [guess] may be stale or wrong: verify them before relying on them.",
  "- If what you see contradicts a fact, stop and ask with BATON_DECISION.",
].join("\n");

test("interpret reads the last decision or result block", () => {
  const legacy = interpret(
    "noise\nAPA_DECISION\nquestion: Use Redis?\noptions: Redis | Memory\nAPA_END\n",
  );
  assert.deepEqual(legacy, {
    kind: "decision",
    question: "Use Redis?",
    options: ["Redis", "Memory"],
  });
  const decision = interpret(
    "noise\nBATON_DECISION\nquestion: Use Redis?\noptions: Redis | Memory\nBATON_END\n",
  );
  assert.deepEqual(decision, {
    kind: "decision",
    question: "Use Redis?",
    options: ["Redis", "Memory"],
  });
  const result = interpret("BATON_RESULT\nsummary: Changed auth.ts\nBATON_END");
  assert.ok(result && result.kind === "result");
  assert.equal(result.summary, "Changed auth.ts");
  assert.deepEqual(interpret("APA_RESULT\nsummary: legacy marker\nAPA_END"), {
    kind: "result",
    summary: "legacy marker",
  });
  assert.equal(interpret("no marker"), null);
});

test("buildPrompt keeps files and output contract", () => {
  assert.equal(buildPrompt(" hi "), `hi\n\n${OUTPUT_CONTRACT}`);
  assert.match(buildPrompt(" hi ", ["src/a.ts"]), /Focus on these files:\n- src\/a.ts\n\nhi/);
});

test("buildPrompt prepends [Baton handoff] for every source tag before Focus and body", () => {
  for (const tag of [
    "[read src/a.ts:12]",
    "[ran npm test]",
    "[user]",
    "[mem Hindsight]",
    "[codegraph]",
    "[guess]",
  ]) {
    const prompt = `Known facts\n${tag} The file exists.`;
    assert.equal(
      buildPrompt(prompt, ["src/a.ts"]),
      `[Baton handoff]\n${SOURCE_TAG_RULES}\n\nFocus on these files:\n- src/a.ts\n\n${prompt}\n\n${OUTPUT_CONTRACT}`,
      tag,
    );
  }
});

test("buildPrompt triggers source-tag contract when hasExcerpts is true", () => {
  assert.equal(
    buildPrompt("inspect excerpt", undefined, { hasExcerpts: true }),
    `[Baton handoff]\n${SOURCE_TAG_RULES}\n\ninspect excerpt\n\n${OUTPUT_CONTRACT}`,
  );
});

test("buildPrompt skips source-tag trust rules in readonly mode but keeps post-turn check", () => {
  const tagged = "[read src/a.ts:1] Review this module.";
  assert.equal(
    buildPrompt(tagged, undefined, { mode: "readonly", hasExcerpts: true }),
    `${tagged}\n\n${OUTPUT_CONTRACT}`,
  );
  assert.equal(
    buildPrompt(tagged, undefined, {
      mode: "readonly",
      hasExcerpts: true,
      checkCommand: "npm test",
    }),
    `[Baton handoff]\n- Post-turn check: Baton runs \`npm test\` automatically after your turn ends; run focused tests as needed, but do not re-run this full gate at the end.\n\n${tagged}\n\n${OUTPUT_CONTRACT}`,
  );
});

test("buildPrompt injects post-turn check alone, combined with source tags, and safely formats special chars", () => {
  assert.equal(
    buildPrompt("fix bug", undefined, { checkCommand: "  npm run check:task  " }),
    `[Baton handoff]\n- Post-turn check: Baton runs \`npm run check:task\` automatically after your turn ends; run focused tests as needed, but do not re-run this full gate at the end.\n\nfix bug\n\n${OUTPUT_CONTRACT}`,
  );
  assert.equal(
    buildPrompt("[read a.ts:1] fix bug", undefined, { checkCommand: "npm test" }),
    `[Baton handoff]\n${SOURCE_TAG_RULES}\n- Post-turn check: Baton runs \`npm test\` automatically after your turn ends; run focused tests as needed, but do not re-run this full gate at the end.\n\n[read a.ts:1] fix bug\n\n${OUTPUT_CONTRACT}`,
  );
  const special = buildPrompt("fix", undefined, { checkCommand: "echo `hi`\n&& npm test" });
  assert.match(special, /Post-turn check: Baton runs `` echo `hi` && npm test `` automatically/);
  assert.equal(buildPrompt("fix", undefined, { checkCommand: "   " }), `fix\n\n${OUTPUT_CONTRACT}`);
});

test("buildPrompt preserves the previous bytes for untagged prompts, even with a tag in Focus", () => {
  assert.equal(
    buildPrompt("  hi [readme] [x]\n[read\ncontinued]  ", ["src/[user].ts"]),
    `Focus on these files:
- src/[user].ts

hi [readme] [x]
[read
continued]

Before finishing, end with one of the two endings below. Each marker must be on its own line.
If the user must make a choice, stop; do not guess and do not continue with later steps:
BATON_DECISION
question: <one question>
options: <option A> | <option B>
BATON_END

When done:
BATON_RESULT
summary: <what you did>
BATON_END

Do not call other agents.`,
  );
});
