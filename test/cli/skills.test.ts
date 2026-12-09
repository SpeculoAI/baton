import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (name: string) =>
  fs.readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), "utf8");

test("skills have correct frontmatter and English body", () => {
  const rescue = read("baton-rescue");
  const orchestrate = read("baton-orchestrate");
  assert.match(rescue, /^name:\s*baton-rescue\s*$/m);
  assert.match(orchestrate, /^name:\s*baton-orchestrate\s*$/m);
  assert.match(rescue, /baton-orchestrate/);
  assert.doesNotMatch(rescue, /\p{Script=Han}/u);
  assert.doesNotMatch(orchestrate, /\p{Script=Han}/u);
});

test("both skills document the handoff brief template, source tags, and exceptions", () => {
  for (const name of ["baton-rescue", "baton-orchestrate"]) {
    const text = read(name);
    const brief = text.split(/^## /m).find((section) => section.startsWith("Handoff brief\n"));
    assert.ok(brief, `${name}: missing Handoff brief`);
    for (const section of [
      "Goal",
      "Done when",
      "Known facts",
      "Already ruled out",
      "Change points",
      "Constraints",
      "Tools hint",
    ]) {
      assert.match(brief, new RegExp(`^${section}:`, "m"), name);
    }
    for (const tag of [
      "[read <path>:<lines>]",
      "[ran <cmd>]",
      "[user]",
      "[mem <source>]",
      "[codegraph]",
      "[guess]",
    ]) {
      assert.ok(brief.includes(`\`${tag}\``), `${name}: missing ${tag}`);
    }
    assert.match(
      brief,
      /Use `reply` first for follow-ups, rework, and questions about the same work\./,
      name,
    );
    assert.match(
      brief,
      /For independent reviews and adversarial checks, give only the goal and scope\. Omit the host's conclusions\./,
      name,
    );
  }
});

test("skills are shell-command first and cover the 0.3.0 status and reply flow", () => {
  for (const text of [read("baton-rescue"), read("baton-orchestrate")]) {
    for (const needle of [
      "baton ",
      " start ",
      "wait",
      "--for 50",
      "reply",
      "--as human",
      "tail -f",
      "needs_input",
      "quota_exceeded",
      "orphaned",
      "busy",
    ]) {
      assert.ok(text.includes(needle), `missing ${needle}`);
    }
    assert.doesNotMatch(text, /src\/cli\.ts|plugin-root|setup\.mjs/);
    // MCP is only a fallback entry point; it must not require the host to spawn background sub-agents.
    assert.match(text, /MCP/);
    assert.doesNotMatch(text, /must open a (host )?background sub-agent/i);
  }
});

test("skills no longer contain the legacy 0.2.x usage", () => {
  for (const text of [read("baton-rescue"), read("baton-orchestrate")]) {
    for (const old of [
      "task_wait_any",
      "timeout_seconds",
      "effective_timeout_seconds",
      "1800",
      "needs_decision",
      "session_id",
      "gemini",
    ]) {
      assert.ok(!text.includes(old), `still contains legacy usage ${old}`);
    }
  }
});

test("orchestrate: transport success is not acceptance (#35)", () => {
  const orchestrate = read("baton-orchestrate");
  assert.doesNotMatch(orchestrate, /skip review/i);
  assert.doesNotMatch(
    orchestrate,
    /clean `success` is a pass|success[`'"]?\s+as\s+pass|success[`'"]?\s+status\s+is\s+enough/i,
  );
  assert.match(orchestrate, /minimal task-matched verification/i);
  assert.match(orchestrate, /execution complete/i);
  assert.match(orchestrate, /verified pass/i);
  assert.match(orchestrate, /acceptance failed/i);
  assert.match(orchestrate, /never treat transport/i);
  assert.match(orchestrate, /do not unblock dependents that need a verified pass/i);
  assert.match(orchestrate, /dependents that need acceptance wait/i);
  assert.match(orchestrate, /## Review \(project-owned gate \+ minimal default\)/);
});

test("orchestrate: scope_violation can be replied to; non-empty violations under warn do not count as pass (#37)", () => {
  const orchestrate = read("baton-orchestrate");
  assert.match(orchestrate, /--scope/);
  assert.match(orchestrate, /scope_violation/);
  assert.match(orchestrate, /scope_violations/);
  assert.match(orchestrate, /mistake fence/i);
  assert.doesNotMatch(orchestrate, /scope_violation[\s\S]{0,80}next vendor/i);
});

test("rescue: --model + scope_violation terminal state; orchestrate brief covers worktree/model", () => {
  const rescue = read("baton-rescue");
  const orchestrate = read("baton-orchestrate");
  assert.match(rescue, /--model <id>/);
  assert.match(rescue, /Cursor, Codex, Claude, Agy and Kimi/);
  assert.match(rescue, /Cursor and Kimi reject `--effort`/);
  assert.match(rescue, /scope_violation/);
  assert.match(rescue, /scope_violations/);
  assert.match(
    rescue,
    /success`, `needs_input`, `scope_violation`, `readonly_violation`, `check_failed`, `quota_exceeded`, or `not_authenticated` when the task has a session/,
  );
  assert.match(rescue, /do \*\*not\*\* re-run that command yourself/);
  assert.match(orchestrate, /do not re-run the same command/);
  assert.match(orchestrate, /check_failed/);
  assert.match(orchestrate, /--model <id>/);
  assert.match(orchestrate, /worktree/);
  assert.match(
    orchestrate,
    /agents, start, wait, status, result, tail, reply, cancel, ls, diff, apply/,
  );
});

test("skills: --until-done and --mode readonly; --for 50 is still kept", () => {
  for (const text of [read("baton-rescue"), read("baton-orchestrate")]) {
    assert.match(text, /--until-done/);
    assert.match(text, /--mode readonly/);
    assert.ok(text.includes("--for 50"));
  }
});

test("skills: --isolate and dirty_worktree guidance (#51)", () => {
  const rescue = read("baton-rescue");
  const orchestrate = read("baton-orchestrate");
  for (const text of [rescue, orchestrate]) {
    assert.match(text, /--isolate/);
    assert.match(text, /dirty_worktree/);
  }
  assert.match(rescue, /--allow-dirty/);
  assert.match(
    rescue,
    /Do \*\*not\*\* pick `--allow-dirty` on your own|do not choose `--allow-dirty` yourself/i,
  );
  assert.match(rescue, /uncommitted/i);
  assert.match(orchestrate, /start --isolate/);
});

test("setup: Node >= 20.17; installs the global package when the command is missing", () => {
  const setup = read("setup");
  assert.match(setup, /Node\.js >= 20\.17/);
  assert.match(setup, /@speculoai\/baton/);
  assert.doesNotMatch(setup, /setup\.mjs/);
  assert.match(setup, /baton-rescue/);
  assert.match(setup, /baton-orchestrate/);
  assert.match(setup, /--model/);
  assert.match(setup, /--scope/);
});

test("worker skills document Worktrunk isolation and the Git fallback", () => {
  for (const name of ["baton-rescue", "baton-orchestrate"]) {
    const text = read(name);
    assert.doesNotMatch(text, /\.baton\.json|pnpm install --offline|baton worktree rm/, name);
    assert.match(text, /--isolate/, name);
    assert.ok(text.includes("Worktrunk (`wt`)"), name);
    assert.ok(text.includes('worktree.provider: "worktrunk"'), name);
    assert.ok(text.includes('worktree.provider: "git"'), name);
    assert.ok(text.includes("$BATON_HOME/worktrees/"), name);
    assert.match(text, /BATON_WORKTREE_PROVIDER/, name);
    assert.match(text, /--rules off/, name);
  }
});

test("references omit retired worktree setup instructions", () => {
  for (const name of ["reference.md", "reference.zh-CN.md"]) {
    const text = fs.readFileSync(new URL(`../../docs/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /pnpm install --offline|\.baton\.json/, name);
  }
});

test("skills warn without blocking when CLI is newer (#119)", () => {
  for (const name of ["baton-rescue", "baton-orchestrate"]) {
    const text = read(name);
    assert.match(text, /newer version than this skill[\s\S]{0,160}restart/i, name);
    assert.match(text, /do not self-update[\s\S]{0,80}do not block/i, name);
  }
});
