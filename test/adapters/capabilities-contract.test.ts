import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ADAPTER_IDS,
  adapters,
  resolveAdapterOptions,
  summarizeCapabilities,
  targetsSupporting,
} from "#src/adapters/index";
import type {
  Adapter,
  AdapterCapabilities,
  DegradableOption,
  Effort,
  ModelDiscoveryCapability,
  RulesCapability,
  SupportedOption,
  UnsupportedOption,
  UsageCapability,
} from "#src/types";

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "ultra"];
const DOMAINS = ["model", "effort", "readonly", "usage", "modelDiscovery", "rules"] as const;

function supportedRules(adapter: Adapter) {
  const rules = adapter.capabilities.rules;
  assert.equal(rules.support, "supported", adapter.id);
  if (rules.support !== "supported") throw new Error(adapter.id);
  return rules;
}

test("every registered adapter declares all six capability domains", () => {
  assert.deepEqual(
    ADAPTER_IDS.map((id) => adapters[id].id),
    [...ADAPTER_IDS],
  );
  for (const adapter of Object.values(adapters)) {
    const caps: AdapterCapabilities = adapter.capabilities;
    const modelOption:
      | SupportedOption<string, string>
      | DegradableOption<string, string>
      | UnsupportedOption = caps.model;
    const usage: UsageCapability = caps.usage;
    const discovery: ModelDiscoveryCapability = caps.modelDiscovery;
    const rulesCap: RulesCapability = caps.rules;
    assert.equal(modelOption.support, caps.model.support, adapter.id);
    assert.equal(usage.support, caps.usage.support, adapter.id);
    assert.equal(discovery.support, caps.modelDiscovery.support, adapter.id);
    assert.equal(rulesCap.support, caps.rules.support, adapter.id);
    for (const domain of DOMAINS) {
      const cap = caps[domain];
      assert.equal(typeof cap, "object", `${adapter.id} ${domain}`);
      assert.ok("support" in cap, `${adapter.id} ${domain}`);
    }
    const rules = supportedRules(adapter);
    assert.ok(rules.importSource, `${adapter.id} importSource`);
    assert.ok(rules.importSource.files.length > 0, `${adapter.id} importSource.files`);
    assert.ok(rules.importSource.label, `${adapter.id} importSource.label`);
    const summary = summarizeCapabilities(adapter);
    assert.equal(summary.model, adapter.capabilities.model.support === "supported");
    assert.equal(summary.effort, adapter.capabilities.effort.support === "supported");
    assert.equal(summary.usage, adapter.capabilities.usage.support === "supported");
    if (adapter.capabilities.readonly.support === "degraded")
      assert.equal(summary.readonly, "degraded");
    if (adapter.capabilities.readonly.support === "supported") {
      const enforcement = adapter.capabilities.readonly.resolve(true);
      assert.equal(summary.readonly, enforcement);
    }
  }
});

test("resolveAdapterOptions follows supported, degraded, and unsupported for every adapter", () => {
  for (const adapter of Object.values(adapters)) {
    const model = adapter.capabilities.model;
    assert.equal(model.support, "supported", adapter.id);
    if (model.support !== "supported") continue;
    assert.equal(resolveAdapterOptions(adapter, { model: "  m1  " }).model, "m1");
    assert.equal(resolveAdapterOptions(adapter, { model: "   " }).model, undefined);
    for (const sessionId of [null, "sess"]) {
      const spec = adapter.build({
        bin: "b",
        cwd: "/w",
        prompt: "p",
        sessionId,
        reasoningEffort: null,
        model: "m1",
        mode: null,
      });
      assert.equal(spec.modelArg, "m1", `${adapter.id} ${sessionId ?? "fresh"}`);
      assert.ok(spec.args.includes("m1"), adapter.id);
    }

    const effort = adapter.capabilities.effort;
    if (effort.support === "unsupported") {
      assert.throws(
        () => resolveAdapterOptions(adapter, { effort: "high", allowWeak: true }),
        (error: Error) => {
          assert.match(error.message, new RegExp(`${adapter.id} does not support --effort:`));
          assert.ok(error.message.includes(effort.reason), error.message);
          if (effort.hint) assert.ok(error.message.includes(effort.hint), error.message);
          return true;
        },
      );
    } else if (effort.support === "supported") {
      for (const level of EFFORTS) {
        const token = resolveAdapterOptions(adapter, { effort: level }).effort;
        assert.equal(token, effort.resolve(level), `${adapter.id} ${level}`);
        const spec = adapter.build({
          bin: "b",
          cwd: "/w",
          prompt: "p",
          sessionId: null,
          reasoningEffort: level,
          model: null,
          mode: null,
        });
        assert.ok(
          spec.args.some((arg) => arg === token || arg.includes(`"${token}"`)),
          `${adapter.id} ${level} ${token}`,
        );
      }
    }

    const readonly = adapter.capabilities.readonly;
    if (readonly.support === "degraded") {
      assert.throws(
        () => resolveAdapterOptions(adapter, { mode: "readonly" }),
        /Pass --allow-weak to proceed in degraded mode/,
      );
      const allowed = resolveAdapterOptions(adapter, { mode: "readonly", allowWeak: true });
      assert.equal(allowed.readonly, "none");
      assert.ok(allowed.warnings.length > 0);
      assert.throws(
        () => resolveAdapterOptions(adapter, { allowWeak: true }),
        /does not need --allow-weak/,
      );
    } else if (readonly.support === "supported") {
      const allowed = resolveAdapterOptions(adapter, { mode: "readonly" });
      assert.equal(allowed.readonly, readonly.resolve(true));
      assert.equal(allowed.warnings.length, 0);
      assert.throws(
        () => resolveAdapterOptions(adapter, { mode: "readonly", allowWeak: true }),
        /does not need --allow-weak/,
      );
    } else {
      assert.throws(
        () => resolveAdapterOptions(adapter, { mode: "readonly", allowWeak: true }),
        new RegExp(`${adapter.id} does not support --readonly:`),
      );
    }
  }
});

test("targetsSupporting lists only adapters whose domain is supported", () => {
  assert.deepEqual(targetsSupporting("model"), [...ADAPTER_IDS]);
  assert.deepEqual(targetsSupporting("effort"), ["codex", "claude", "agy"]);
  assert.deepEqual(targetsSupporting("readonly"), ["codex", "claude", "cursor", "agy"]);
  assert.deepEqual(targetsSupporting("usage"), ["codex", "claude", "cursor", "agy"]);
  assert.deepEqual(targetsSupporting("modelDiscovery"), ["codex", "claude", "cursor", "kimi"]);
  assert.deepEqual(targetsSupporting("rules"), [...ADAPTER_IDS]);
});

test("kimi modelDiscovery reads top-level default_model from KIMI_HOME/config.toml", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-kimi-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kimi = adapters.kimi;
  const discovery = kimi.capabilities.modelDiscovery;
  assert.equal(discovery.support, "supported");
  if (discovery.support !== "supported" || discovery.source !== "config") return;
  assert.equal(discovery.read({ KIMI_HOME: dir }), null);

  fs.writeFileSync(
    path.join(dir, "config.toml"),
    [
      "# comment",
      'default_model = "kimi-for-coding" # inline',
      "",
      "[thinking]",
      'effort = "high"',
      'default_model = "ignored"',
    ].join("\n"),
  );
  assert.equal(discovery.read({ KIMI_HOME: dir }), "kimi-for-coding");

  fs.writeFileSync(path.join(dir, "config.toml"), "default_model = 'kimi-code/k3'\n");
  assert.equal(discovery.read({ KIMI_HOME: dir }), "kimi-code/k3");

  fs.writeFileSync(path.join(dir, "config.toml"), "[models]\ndefault_model = 'nope'\n");
  assert.equal(discovery.read({ KIMI_HOME: dir }), null);
});
