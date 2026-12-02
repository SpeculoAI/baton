# Spec: 统一命令参数管道与必填 Adapter 能力契约 — V1

Status: approved

## Objective

从架构层面彻底消灭两类结构性腐化：
1. **指令参数散落重复处理**：同一组参数在 `usage.ts`、`cli.ts`、`mcp.ts`、`tasks.ts` 被手写 4 遍，CLI 入口裸做 `as` 强转，`start` 与 `reply` 各自手工校验，文档与枚举容易漂移。
2. **核心层按单个 agent 特判与能力覆盖割裂**：`--model`、`--effort`、`--mode readonly`、`usage`、`modelDiscovery`、`rules` 在 5 个 agent 上的支持度与“不支持时的行为”完全不统一（有的在 `tasks.ts` 硬编码白名单并直接 import `adapters/cursor.ts`，有的在 adapter 里抛错，有的静默忽略塞 warning，有的单独发明 `--allow-weak`），且新增参数或新增 agent 时编译器不会强制所有 agent 表态。

**目标**：
- 建立 **单一 Zod 命令入参管道**，让 `cli.ts` 和 `mcp.ts` 退化为纯传输薄层，消除裸 `as` 强转与重复手写校验；
- 建立 **必填的声明式 `AdapterCapabilities` 契约 + 唯一通用分派器 `resolveAdapterOptions()`**，在 TypeScript 编译期与 Oxlint 静态检查层面同时否决“漏实现”与“按具体 agent 硬编码特判”；
- **拉齐“不支持参数”的统一处理语义**（Fail-Closed 默认拒绝 + 统一降级出口）；
- **补齐已验证的现存能力缺口**（`agy --model`、`kimi defaultModel` 读取 `config.toml` 的 `default_model`、`agy`/`kimi` 的 `rules init` 导入源），并清零 `CONSTRAINTS.md` 中的临时例外 **E2**。

**目标用户**：通过 CLI 或 MCP 调用 `baton` 的宿主 AI Agent、人类开发者及后续新增 CLI adapter 的贡献者。

---

## Tech Stack

- **运行时与语言**：Node.js `>=20.17`（开发/CI Node 24），TypeScript `7.0.2`（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`），ESM。
- **已有依赖（零新增依赖）**：`zod@^4.6.7`、`@modelcontextprotocol/sdk`、`cross-spawn`、`picomatch`、`@clack/prompts`。
- **质量门禁（遵循 `CONSTRAINTS.md`）**：`tsc --noEmit`、`oxlint --type-aware`、`oxfmt --check`、`knip`、`scripts/floor-guard.ts`、`scripts/check-coverage.ts`（变更行 ≥ 70%，整体 ≥ 92.35% 容差 0.5%）。

---

## Commands

```bash
# 快速门禁（<= 10s）
npm run check:fast

# 任务级门禁（<= 90s）
npm run check:task

# 聚焦单测
node --test "test/adapters/*.test.ts" "test/core/*.test.ts" test/mcp.test.ts

# 构建与产物验证
npm run build && node --test test/cli/dist.test.ts
```

---

## Architecture Design

### 一、必填的声明式 `AdapterCapabilities` 契约（编译期防漏）

将原本散落在 `Adapter` 上的可选字段（`readonlyEnforcement?`、`usage?`、`usageCumulative?`、`modelFrom?`、`defaultModel?`、`rules?`）以及藏在 `tasks.ts` 的 `resolveModelFields` 全部收敛为 `Adapter` 上的**必填属性 `capabilities`**。

#### 1. 统一选项支持三态模型（`OptionCapability<TValue, TResolved>`）

所有通过任务参数下发给具体 CLI 的选项（`model`、`effort`、`readonly`），在每个 adapter 中都必须显式声明为以下三种形态之一：

```ts
export type UnsupportedOption = {
  support: "unsupported";
  /** 为什么该 CLI 不支持此参数 */
  reason: string;
  /** 可选替代建议，例如 cursor --effort 提示改用带 tier 的 --model */
  hint?: string;
};

export type DegradableOption<TValue, TResolved> = {
  support: "degraded";
  /** 降级后的实际保障说明（会出现在拒绝报错与允许降级后的 warning 中） */
  reason: string;
  /** 可选替代建议 */
  hint?: string;
  /** 当调用方显式允许降级时执行的映射（例如仅产出 warning 或退化为 post-check） */
  resolve(value: TValue): TResolved;
};

export type SupportedOption<TValue, TResolved> = {
  support: "supported";
  resolve(value: TValue): TResolved;
};

export type OptionCapability<TValue, TResolved> =
  | SupportedOption<TValue, TResolved>
  | DegradableOption<TValue, TResolved>
  | UnsupportedOption;
```

#### 2. 拉齐后的统一“不支持”处理策略

核心层只通过 **1 个通用函数 `resolveAdapterOptions(adapter, input)`** 处理全部任务级选项（`start` 与 `reply` 复用同一条链路），零按 target 特判：

1. **当选项为 `supported`**：直接调用 `cap.resolve(value)`，收集其产出的规范化字段、CLI 参数信息（如 `modelArg`、`enforcement`）与可选提示。
2. **当选项为 `unsupported`**（CLI 不支持且 Baton 无法提供替代兜底，如 `cursor --effort`、`kimi --effort`）：
   - **一律抛出统一格式错误**（Fail-Closed）：`<target> does not support --<option>: <reason>. (<hint>)`。
   - 即便调用方传了 `--allow-weak` 也不能绕过。
3. **当选项为 `degraded`**（CLI 不原生支持，但 Baton 提供明确替代兜底，如 `kimi --mode readonly` 退化为 git post-check）：
   - **默认一律拒绝并抛出统一错误**（Fail-Closed）：`<target> cannot natively enforce --<option>: <reason>. Pass --allow-weak to proceed in degraded mode.`
   - **仅当调用方显式传入 `--allow-weak`（MCP `allow_weak: true`）**时放行，调用 `cap.resolve(value)`，并**强制把降级说明记入 `meta.warning`**。
   - 当本次请求中**没有任何**选项命中 `degraded` 却传了 `--allow-weak` 时，统一报错提示不需要 `--allow-weak`（防止误用）。
4. **跨选项约束声明**（如 `cursor` 同时考虑 `model` 与 `effort` 时）：
   - 不再在 `tasks.ts` import `resolveCursorModelArg`；`cursor` 只需声明 `effort: { support: "unsupported", reason: "...", hint: "..." }` 与 `model: { support: "supported", resolve: ... }`，通用分派器自动先拦掉 `effort`，`model` 正常处理，彻底消灭跨层耦合！

#### 3. 完整必填能力矩阵（5 家 CLI 实测对齐）

`AdapterCapabilities` 除上述 3 个任务选项外，还将可观测与规则能力全部设为必填显式声明（支持或 `{ support: "unsupported", reason }`）：

| 能力字段 | `codex` (0.172) | `claude` (2.1.334) | `cursor` (2026.12.01) | `agy` (1.5.21) | `kimi` (2.8.0) |
|---|---|---|---|---|---|
| `model` | `supported` (`-m`) | `supported` (`--model`) | `supported` (`--model`) | **`supported` (`--model`，本次补齐)** | `supported` (`-m`) |
| `effort` | `supported` (`-c model_reasoning_effort`) | `supported` (`--effort`, `ultra→max`) | `unsupported` (tier 嵌在 model id) | `supported` (`--effort`, `ultra→max`) | **`unsupported`** (无 CLI effort flag，统一直接拒绝) |
| `readonly` | `supported` (`os-sandbox`) | `supported` (`agent-enforced`: `plan`) | `supported` (`agent-enforced`: `ask`) | `supported` (`agent-enforced`: `plan`) | `degraded` (`none`：退化为 git post-check，需 `--allow-weak`) |
| `usage` | `supported` (`cumulative: true`) | `supported` (`cumulative: false`) | `supported` (`cumulative: false`) | `supported` (`cumulative: true`) | `unsupported` (流式输出无 usage) |
| `modelDiscovery` | `supported` (`config`: `config.toml` `model`) | `supported` (`stream`: `init`/`assistant`) | `supported` (`stream`: `init`) | `unsupported` (`init` 事件无 model 字段) | **`supported` (`config`: `config.toml` `default_model`，本次补齐)** |
| `rules` | `supported` (`AGENTS.md`, `codexcli`, importSource) | `supported` (`CLAUDE.md`, `claudecode`, importSource) | `supported` (`.cursor/rules`, `cursor`, importSource) | `supported` (`AGENTS.md`/`GEMINI.md`/`.agents/rules`, `antigravity-cli`, **补齐 importSource**) | `supported` (`AGENTS.md`/`.kimi-code/AGENTS.md`, `kimi-code`, **补齐 importSource**) |

- `Adapter.build()` 接收经 `resolveAdapterOptions()` 解析后的强类型结构化选项（不再自己在 `build()` 里重复校验/抛 `cursor` 错误或生成 `kimi` effort warning）。
- **单源派生**：
  - `src/rules/rules.ts` 的 `RULE_ENTRIES` 从 `adapters` 注册表动态聚合，不再手工重复维护。
  - `src/rules/rulesync-setup.ts` 的 `SOURCES` 从 `adapters` 的 `capabilities.rules.importSource` 动态派生（自动覆盖全部 5 家）。
  - `src/install/usage.ts` 与 `src/mcp.ts` 中的 target 枚举与 `--model` / `--effort` 支持说明从 `adapters` 注册表动态生成。
  - `baton agents` / `list_agents` 输出保留既有字段（`id`、`installed`、`bin`、`version`），并新增自动派生的只读 `capabilities` 摘要字段（`{ model: boolean, effort: boolean, readonly: "os-sandbox" | "agent-enforced" | "degraded" | "unsupported", usage: boolean }`），便于宿主 AI 在委派前直接了解每个 agent 的真实参数支持矩阵。

---

### 二、统一 Zod 命令参数管道（`src/core/command-schemas.ts`）

1. **单一真源 Schema**：
   - 新增 `src/core/command-schemas.ts`，集中导出所有命令的 Zod Schema 与推导类型（`z.infer`）：
     - 基础枚举：`TargetSchema`（从 `ADAPTER_IDS` 派生）、`EffortSchema`、`TaskModeSchema`、`ScopeOnViolationSchema`、`RulesModeSchema`、`AuthorSchema`、`InstallChoiceSchema`、`ViaChannelSchema`。
     - 命令入参：`StartInputSchema`、`ReplyInputSchema`、`WaitInputSchema`、`ResultInputSchema`、`DiffInputSchema`、`ApplyInputSchema`、`ListInputSchema`、`StatsInputSchema`、`PruneInputSchema`、`WorktreeAddInputSchema`、`WorktreeRmInputSchema`、`ReportInputSchema`、`RulesInitInputSchema`、`InstallInputSchema`。
     - 跨字段互斥规则全部通过 `.superRefine()` 在 Schema 内声明：
       - `start`：`mode === "readonly"` 与 `isolate`/`allowDirty` 互斥；`isolate` 与 `allowDirty` 互斥；`prompt` trim 后非空；`idleTimeout`/`maxDuration` 为有限正数。
       - `wait`：`untilDone` 与 `forSeconds` 互斥；`taskIds` 至少 1 项。
       - `apply`：`message` 与 `messageFile` 互斥。
       - `rules init`：`source` 与 `template` 互斥。
   - 统一错误格式化 helper（`parseCommandInput(schema, raw)`），将 `ZodError` 转换为清晰可读的单行错误信息（不含原始 JSON 堆栈噪声）。

2. **CLI 与 MCP 变为纯传输薄层**：
   - `src/cli.ts`：
     - 将 300 行的 `if / else if` 精简为按命令名分发的映射，所有命令入参一律经过 `parseCommandInput(...)` 校验后再调用 `core/`/`git/`/`rules/`/`install/` 函数。
     - **彻底删除** `src/cli.ts` 中全部 `as Effort`、`as TaskMode`、`as ScopeOnViolation`、`as Author`、`as RulesMode`、`as Action` 强转，以及手写的 `installChoice()`、`viaChoice()` 与零散互斥判断。
   - `src/mcp.ts`：
     - 所有 tool 的 `inputSchema` 复用 `command-schemas.ts` 中的共享 Zod 字段与 `TargetSchema`，删掉全部 `as Effort` / `as TaskMode` / `as ScopeOnViolation` / `as RulesMode` / `as Author` 强转。
   - `src/core/tasks.ts`：
     - 入口 `start()` 与 `reply()` 直接接受经 Schema 校验（或内部 `parseCommandInput` 兜底，兼容直接函数调用的单测）的标准输入；删除 `positive()`、手写枚举数组判断、`resolveModelFields()` 与 `resolveReadonlyEnforcement()`，全部交由 `resolveAdapterOptions()` 统一执行。

---

### 三、静态护栏升级（从工具层面否决单 agent 特判）

1. **清零临时例外 E2**：
   - 移除 `src/core/tasks.ts` 对 `#src/adapters/cursor` 的直接 import；
   - 从 `oxlint.config.ts` 和 `CONSTRAINTS.md` 删除例外 E2。
2. **新增 Oxlint 架构规则（禁止核心层与入口层按 target 名字硬编码分支）**：
   - 在 `oxlint.config.ts` 针对 `src/core/**/*.ts`、`src/cli.ts`、`src/mcp.ts` 新增 `no-restricted-syntax`（或 AST 规则）与单测守卫，禁止出现与具体 agent 名称字面量（`"codex" | "claude" | "cursor" | "agy" | "kimi"`）做 `===` / `!==` / `switch case` 的分支判断。
   - 新增专门的架构契约测试 `test/adapters/capabilities-contract.test.ts`，遍历 `Object.values(adapters)` 对全部 5 家自动执行统一的参数矩阵测试（`supported` / `degraded` / `unsupported`、fresh & resume `--model`、降级开关报错与放行）。

---

## Project Structure

严格遵守 `docs/rules/coding-standards.md`（单目录 ≤ 7 个业务文件、`#src/` 导入、零 `../`）：

```text
src/
  types.ts                      # 精简共享类型 + AdapterCapabilities / OptionCapability 契约
  adapters/
    index.ts                    # ADAPTER_IDS, adapters 注册表, getAdapter, resolveAdapterOptions
    common.ts                   # 公共 helper（含顶层 TOML 键读取，供 codex & kimi 共用）
    capabilities.ts             # （可选合并入 index.ts 以保持 adapters/ 7 文件上限！）
    agy.ts, claude.ts, codex.ts, cursor.ts, kimi.ts
  core/
    command-schemas.ts          # 统一 Zod 命令入参 Schema 与互斥校验（core/ 现有 6 文件 → 7 文件，严守 ≤ 7 上限）
    tasks.ts                    # 零 per-agent 特判，复用 resolveAdapterOptions
    supervisor.ts               # 通过 capabilities.usage / capabilities.modelDiscovery 统一调用
    store.ts, contract.ts, metrics.ts, tail.ts
  rules/
    rules.ts                    # RULE_ENTRIES 从 adapters 注册表动态聚合
    rulesync-setup.ts           # SOURCES 从 adapters.capabilities.rules.importSource 动态派生
    rulesync-channel.ts
  install/
    usage.ts                    # 支持列表从 adapters 动态生成
    install.ts, install-ui.ts, report.ts
  cli.ts                        # 薄入口，全量走 command-schemas.ts
  mcp.ts                        # 薄入口，复用 command-schemas.ts 与注册表派生描述

test/
  adapters/
    capabilities-contract.test.ts   # 遍历全部注册 adapter 的统一契约矩阵测试
  core/
    command-schemas.test.ts         # 全部命令 Schema 正常/非法/互斥校验测试
```

*注意目录文件数约束：`src/adapters/` 已有 7 个文件（`index`, `common`, `agy`, `claude`, `codex`, `cursor`, `kimi`），因此 `resolveAdapterOptions()` 放在 `src/adapters/common.ts` 或 `src/adapters/index.ts` 中，不新增第 8 个文件，严格遵守每目录 ≤ 7 个业务文件。`src/core/` 新增 `command-schemas.ts` 后为 7 个文件，仍在上限内。*

---

## Code Style

遵循 `CONSTRAINTS.md` 与 `docs/rules/coding-standards.md`（Oxlint `--type-aware`、Oxfmt `printWidth: 100`、Knip、`#src/` 导入、禁 `../`、禁新增 `any`）。

统一分派示例：

```ts
// src/adapters/common.ts (or index.ts)
export function resolveAdapterOptions(
  adapter: Adapter,
  input: AdapterOptionInput,
): ResolvedAdapterOptions {
  const warnings: string[] = [];
  let usedDegraded = false;

  const model = resolveOption(adapter, "model", input.model, input.allowWeak, warnings, () => {
    usedDegraded = true;
  });
  const effort = resolveOption(adapter, "effort", input.effort, input.allowWeak, warnings, () => {
    usedDegraded = true;
  });
  const readonly =
    input.mode === "readonly"
      ? resolveOption(adapter, "readonly", true, input.allowWeak, warnings, () => {
          usedDegraded = true;
        })
      : undefined;

  if (input.allowWeak && !usedDegraded) {
    throw new Error(`${adapter.id} does not need --allow-weak for the requested options.`);
  }
  return { model, effort, readonly, warnings };
}
```

---

## Testing Strategy

- **契约驱动测试**：`test/adapters/capabilities-contract.test.ts` 对 `Object.values(adapters)` 自动循环校验，确保未来新增第 6 个 adapter 时自动进入全套选项契约测试（`model`、`effort`、`readonly`、`usage`、`modelDiscovery`、`rules`）。
- **Schema 单元测试**：`test/core/command-schemas.test.ts` 覆盖每条命令的正常入参、边界值、非法枚举、数字校验和跨字段互斥错误。
- **能力补齐验证**：
  - `agy` `--model`：单测覆盖 fresh 与 resume 轮次传入 `--model <id>`、空 model 不传、`meta.model` / `meta.model_argv` 持久化与 `reply --model` 覆盖；
  - `kimi` `defaultModel`：单测覆盖从 `KIMI_HOME/config.toml` 读取顶层 `default_model`；
  - `kimi` `--effort`（拉齐后的新行为）：统一归为 `unsupported`，默认直接拒绝（即便传 `--allow-weak` 也不放行）；
  - `agy` / `kimi` 的 `rules init` `detectSources` 覆盖测试。
- **既有测试全量更新与回归**：同步更新受拉齐语义影响的单测（如 `kimi --effort` 原静默放行用例改为验证默认拒绝 + `--allow-weak` 放行，以及 `agy --model` 原报错用例改为验证成功传入），全量 `node --test` 与 Ubuntu CI 覆盖率棘轮（≥ 92.35%）及变更行覆盖率（≥ 70%）全部通过。

---

## Boundaries

- **Always**：
  - 所有新代码零 `any`、零 `../`、零核心层按 target 硬编码特判；
  - 每次提交通过 `npm run check:fast`，交付前通过 `npm run check:task` 与 `npm run build` + `test/cli/dist.test.ts`；
  - 更新受影响的 `skills/*/SKILL.md` / `docs/reference*.md`（如 `agy --model` 已支持、`--allow-weak` 统一降级语义）。
- **Ask First**：
  - 新增任何 npm 依赖（本 Spec 目标零新增依赖）；
  - 修改 `CONSTRAINTS.md` 阈值（本次只做收紧：删除例外 E2）。
- **Never**：
  - 不在 `src/core/`、`src/cli.ts`、`src/mcp.ts` 引入任何 `target === "..."` 特判；
  - 不使用 `--no-verify` 或新增压制注释；
  - 不把 `install.ts` 插件宿主清单（含无执行 adapter 的 `gemini`）强行塞入不匹配的 `Adapter` 执行接口。

---

## Success Criteria

1. **编译期强制全 agent 表态**：`Adapter.capabilities` 全部字段必填；删除任一 adapter 的任一能力字段会导致 `npm run typecheck` 失败。
2. **核心层零单 agent 特判**：`src/core/`、`src/cli.ts`、`src/mcp.ts` 中零对具体 agent 名称的 `===`/`!==`/`switch` 判断，且 `oxlint.config.ts` 与 `CONSTRAINTS.md` 中例外 **E2** 已彻底移除。
3. **统一参数管道生效**：`src/cli.ts` 与 `src/mcp.ts` 不再出现 `as Effort` / `as TaskMode` / `as ScopeOnViolation` / `as Author` / `as RulesMode` 强转；所有命令参数校验与互斥规则统一收口于 `src/core/command-schemas.ts`；`usage.ts` 与 `mcp.ts` 的 agent 列表与选项支持说明动态派生自 `adapters` 注册表。
4. **不支持策略全量拉齐**：`resolveAdapterOptions()` 统一处理 `supported` / `degraded` / `unsupported`：`cursor --effort` 与 `kimi --effort` 均直接拒绝并给原因/提示；`kimi --mode readonly` 归为 `degraded`（默认拒绝，传 `--allow-weak` 后退化为 git post-check 并记 `warning`）；无降级需求却传 `--allow-weak` 统一报错；`baton agents` / `list_agents` 返回自动派生的 `capabilities` 摘要。
5. **现存能力缺口补齐**：
   - `agy` 支持 `--model`（fresh & resume & `reply --model`）；
   - `kimi` 支持从 `config.toml` 读取 `default_model`；
   - `rules init` 的 `detectSources` 从 `adapters` 派生并覆盖全部 5 家（含 `agy` 与 `kimi`）；
   - `RULE_ENTRIES` 从 `adapters` 动态聚合。
6. **文档与 Spec 生命周期规范落地**：
   - 将“完成一个 spec 后，在最后 PR 合并前删除进行中的 `SPEC-*.md` 与 `tasks/*` 文件（原文留在 git 历史中）”写入 `docs/rules/coding-standards.md` 与 `.rulesync/rules/project.md` 并 `rulesync generate` 同步；
   - 在本 PR 验收通过、提交最终合并前，按新规则清理仓库中的 `SPEC-*.md` 与 `tasks/*` 文件。
7. **质量与覆盖率门禁全绿**：`npm run check:fast`、`npm run knip`、`npm run build`、`test/cli/dist.test.ts`、隔离 `BATON_HOME` 的全量 `test:coverage`（变更行 ≥ 70%，整体不低于棘轮 92.35% 容差 0.5%）全部通过。

---

## Out of Scope (Deferred)

- **V2 — 清理 4 个 adapter 的存量 9 处流式解析 `any`（移除例外 E1）**：本次聚焦命令入参管道与能力契约；上游 CLI JSONL `parseLine` 的 `unknown` 类型守卫重写留待下一独立 PR，避免单 PR 改动面过大。
- **V2 — `store.ts` / `.baton.json` / `installed.json` 落盘与配置文件全面 Zod 校验**：持久化格式校验与命令入参管道解耦，独立推进更易回归。
- **V2 — 拆分 `src/cli.ts` 与 `src/install/install.ts` 超 400 行文件 & 合并重复 spawn 运行器**：属于模块内部结构整理，不混入本次契约改造。
- **V2 — `gemini` 执行 Adapter**：`gemini` 目前仅在 `install.ts` 作为插件宿主存在，新增完整执行 adapter 需另行实测协议并单开 Spec。
- **独立 Bugfix — `test/install/install.test.ts:215` 宿主机 `BATON_HOME` 隔离**。

---

## Confirmed Decisions (Resolved Open Questions)

1. **降级开关命名**：保留 `--allow-weak` / `allow_weak`，仅用于 CLI 不原生支持但 Baton 提供替代兜底的 `degraded` 能力（目前为 `kimi --mode readonly`），不新增新开关名。
2. **`kimi --effort` 归类**：与 `cursor --effort` 一致归为 `unsupported`（永远拒绝，不悄悄忽略或降级）。
3. **`baton agents` / `list_agents` 输出**：保留 `{ id, installed, bin, version }`，并新增从 `adapter.capabilities` 自动派生的只读 `capabilities` 摘要字段。
4. **Spec 与 `tasks/*` 清理规则**：写入项目规范（`docs/rules/coding-standards.md`、`.rulesync/rules/project.md` 并同步各 CLI）——每次完成一个 spec 后，在 PR 合并前删除 `SPEC-*.md` 与 `tasks/*` 文件（原文留在 git 历史里）；本次 PR 验收完毕合并前同时清理仓库内已完成的旧 `SPEC-*.md` 与 `tasks/*`。
