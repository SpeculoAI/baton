import {
  ADAPTER_IDS,
  type Adapter,
  type Effort,
  type Enforcement,
  type OptionCapability,
  type Target,
  type TaskMode,
} from "#src/types";

import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { cursor } from "./cursor.ts";
import { kimi } from "./kimi.ts";

export { ADAPTER_IDS };

export const adapters = { codex, claude, cursor, agy, kimi } satisfies Record<Target, Adapter>;

export function getAdapter(id: string): Adapter | null {
  const target = ADAPTER_IDS.find((candidate) => candidate === id);
  return target ? adapters[target] : null;
}

export type AdapterOptionInput = {
  model?: string | null;
  effort?: Effort | null;
  mode?: TaskMode | null;
  allowWeak?: boolean;
};

export type ResolvedAdapterOptions = {
  model?: string;
  effort?: string;
  readonly?: Enforcement;
  warnings: string[];
};

export type CapabilitySummary = {
  model: boolean;
  effort: boolean;
  readonly: "os-sandbox" | "agent-enforced" | "degraded" | "unsupported";
  usage: boolean;
};

function applyOption<TValue, TResolved>(
  adapter: Adapter,
  option: string,
  cap: OptionCapability<TValue, TResolved>,
  value: TValue | undefined,
  allowWeak: boolean | undefined,
  warnings: string[],
  markDegraded: () => void,
): TResolved | undefined {
  if (value === undefined) return undefined;
  if (cap.support === "unsupported") {
    const hint = cap.hint ? ` (${cap.hint})` : "";
    throw new Error(`${adapter.id} does not support --${option}: ${cap.reason}.${hint}`);
  }
  if (cap.support === "degraded") {
    if (!allowWeak) {
      throw new Error(
        `${adapter.id} cannot natively enforce --${option}: ${cap.reason}. Pass --allow-weak to proceed in degraded mode.`,
      );
    }
    markDegraded();
    warnings.push(`${adapter.id} cannot natively enforce --${option}: ${cap.reason}.`);
    return cap.resolve(value);
  }
  return cap.resolve(value);
}

/** One dispatcher for model, effort, and readonly. No per-target branches. */
export function resolveAdapterOptions(
  adapter: Adapter,
  input: AdapterOptionInput,
): ResolvedAdapterOptions {
  const warnings: string[] = [];
  let usedDegraded = false;
  const markDegraded = () => {
    usedDegraded = true;
  };
  const modelText = input.model?.trim();
  const model = applyOption(
    adapter,
    "model",
    adapter.capabilities.model,
    modelText ? modelText : undefined,
    input.allowWeak,
    warnings,
    markDegraded,
  );
  const effort = applyOption(
    adapter,
    "effort",
    adapter.capabilities.effort,
    input.effort ?? undefined,
    input.allowWeak,
    warnings,
    markDegraded,
  );
  const readonly =
    input.mode === "readonly"
      ? applyOption(
          adapter,
          "readonly",
          adapter.capabilities.readonly,
          true,
          input.allowWeak,
          warnings,
          markDegraded,
        )
      : undefined;
  if (input.allowWeak && !usedDegraded) {
    throw new Error(`${adapter.id} does not need --allow-weak for the requested options.`);
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(readonly !== undefined ? { readonly } : {}),
    warnings,
  };
}

export function summarizeCapabilities(adapter: Adapter): CapabilitySummary {
  const readonly = adapter.capabilities.readonly;
  let readonlySummary: CapabilitySummary["readonly"];
  if (readonly.support === "unsupported") readonlySummary = "unsupported";
  else if (readonly.support === "degraded") readonlySummary = "degraded";
  else {
    const enforcement = readonly.resolve(true);
    readonlySummary = enforcement === "none" ? "degraded" : enforcement;
  }
  return {
    model: adapter.capabilities.model.support === "supported",
    effort: adapter.capabilities.effort.support === "supported",
    readonly: readonlySummary,
    usage: adapter.capabilities.usage.support === "supported",
  };
}

export function targetsSupporting(
  domain: "model" | "effort" | "readonly" | "usage" | "modelDiscovery" | "rules",
): Target[] {
  return ADAPTER_IDS.filter((id) => adapters[id].capabilities[domain].support === "supported");
}
