import assert from "node:assert/strict";
import test from "node:test";

import { agents } from "#src/core/tasks";

test("agents() includes a capability summary for every target", () => {
  const list = agents({ PATH: "" });
  assert.deepEqual(
    list.map((agent) => agent.id),
    ["codex", "claude", "cursor", "agy", "kimi"],
  );
  const byId = Object.fromEntries(list.map((agent) => [agent.id, agent]));
  for (const agent of list) {
    assert.equal(agent.installed, false);
    assert.equal(agent.bin, null);
    assert.equal(agent.version, null);
  }
  assert.deepEqual(byId.kimi?.capabilities, {
    model: true,
    effort: false,
    readonly: "degraded",
    usage: false,
  });
  assert.equal(byId.cursor?.capabilities.effort, false);
  assert.equal(byId.cursor?.capabilities.readonly, "agent-enforced");
  assert.equal(byId.codex?.capabilities.readonly, "os-sandbox");
  assert.equal(byId.codex?.capabilities.effort, true);
  assert.equal(byId.agy?.capabilities.model, true);
  assert.equal(byId.claude?.capabilities.usage, true);
});
