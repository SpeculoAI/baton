# Implementation Plan: 统一命令参数管道与必填 Adapter 能力契约

Source spec: `SPEC-unified-command-and-adapter-contract.md`
Task list: `tasks/todo.md`

## Overview

通过两根支柱从架构层面彻底消灭“逐参数散落校验”和“核心层按单个 agent 特判”：
1. 在 `Adapter` 上建立必填的声明式 `capabilities` 契约（三态选项 `supported` / `degraded` / `unsupported` + 必填 `usage` / `modelDiscovery` / `rules`）和唯一通用分派器 `resolveAdapterOptions()`，并补齐 `agy --model`、`kimi default_model`、`agy`/`kimi` 的 `rules init` 导入源以及 `list_agents` 的只读能力摘要。
2. 在 `src/core/command-schemas.ts` 建立统一的 Zod 命令参数 Schema 管道，让 `src/cli.ts` 和 `src/mcp.ts` 退化为纯传输薄层，所有 target 列表、选项支持文案和规则源动态从 `adapters` 注册表派生。
3. 清零 `CONSTRAINTS.md` 例外 E2，在 `oxlint.config.ts` 中新增静态规则禁止核心层与入口层按 agent 名称字面量硬编码分支，并在规范文档写入“PR 合并前删除 `SPEC-*.md` 与 `tasks/*`”规则（于本 PR 最终收尾阶段一并执行清理）。

## Architecture Decisions

- **严守单目录 ≤ 7 业务文件约束**：`src/adapters/` 已有 7 个文件，因此 `resolveAdapterOptions()` 与 `summarizeCapabilities()` 放入 `src/adapters/index.ts`（统一作为适配器边界入口），公共顶层 TOML 键读取函数 `readTopLevelTomlString()` 放入 `src/adapters/common.ts`（供 `codex` 与 `kimi` 共用），不新增第 8 个文件。`src/core/` 新增 `command-schemas.ts` 后为 7 个文件，仍在上限内。
- **三态能力语义严格分层**：
  - `supported`：CLI 原生支持，提供 `resolve()`。
  - `degraded`：CLI 不原生支持，但 Baton 提供明确替代兜底（如 `kimi --mode readonly` 的 git post-check），默认报错拒绝，显式传 `--allow-weak` 才放行并写 `warning`。
  - `unsupported`：CLI 不支持且 Baton 无法替代（如 `cursor --effort`、`kimi --effort`），一律报错拒绝并附 `reason` / `hint`。
- **单源派生消除文案与清单漂移**：`ADAPTER_IDS` 在 `src/adapters/index.ts` 与 `src/types.ts` 对齐；`RULE_ENTRIES`（`src/rules/rules.ts`）、`SOURCES`（`src/rules/rulesync-setup.ts`）、帮助文案支持矩阵（`src/install/usage.ts`）、MCP tool 描述与枚举（`src/mcp.ts`）、`list_agents` 能力摘要（`src/core/tasks.ts`）全部由 `adapters` 注册表动态生成。
- **静态检查层面永久否决 per-agent 分支**：删除 `oxlint.config.ts` 和 `CONSTRAINTS.md` 的临时例外 E2，并在 `oxlint.config.ts` 针对 `src/core/**/*.ts`、`src/cli.ts`、`src/mcp.ts` 加 `no-restricted-syntax` 拦截任何将变量与 `"codex" | "claude" | "cursor" | "agy" | "kimi"` 字面量做 `===` / `!==` / `switch case` 比较的代码。
- **兼容性边界**：`start()`、`reply()`、`status()` 等核心函数保持对外调用兼容（内部统一走 `parseCommandInput` 校验，直接函数调用的单测不受破坏）；`kimi --effort` 拉齐为拒绝后同步更新对应单测与 skill/docs 说明。

## Dependency Graph

```text
T1 类型契约与公共 helper（types.ts + adapters/common.ts 的 TOML 读取与分派类型）
 └── T2 迁移 5 个 Adapter 至必填 capabilities（补齐 agy --model、kimi default_model、5 家 importSource）
      └── T3 注册表统一分派器 resolveAdapterOptions() + 契约矩阵测试（adapters/index.ts + capabilities-contract.test.ts）
           │
           ▼  [Checkpoint A: Adapter 能力契约全绿，编译期强制全部 5 家表态]
           ├── T4 动态派生规则源（rules.ts 的 RULE_ENTRIES + rulesync-setup.ts 的 SOURCES）
           ├── T5 统一 Zod 命令参数管道（src/core/command-schemas.ts + command-schemas.test.ts）
           └── T6 核心层收口（tasks.ts + supervisor.ts + metrics.ts：消除特判、list_agents 附 capabilities）
                └── T7 入口层薄化（cli.ts + mcp.ts + usage.ts：零 as 强转、动态支持列表）
                     │
                     ▼  [Checkpoint B: 核心与双端入口全面走统一契约，核心测试全通]
                     └── T8 静态护栏升级（移除例外 E2 + Oxlint 禁核心层按 target 字面量分支）
                          └── T9 更新规范/文档/skills 并同步 rulesync（含 PR 合并前删 spec/tasks 规则）
                               └── T10 全量验证（check:fast、knip、dist、覆盖率棘轮）+ 合并前清理 SPEC-*.md 与 tasks/*
                                    ▼  [Checkpoint C: Complete]
```

## Parallelization Opportunities

- **必须串行**：T1 → T2 → T3（先定类型再逐个改 adapter 再收口分派器）；T6 → T7（核心签名稳后再改 CLI/MCP 薄入口）；T8 → T9 → T10（收尾验证）。
- **可并行**：通过 Checkpoint A 后，T4（规则源派生）与 T5（`command-schemas.ts`）互不依赖，可并行完成。

## Task List

### Phase 1: 必填 Adapter 能力契约与能力补齐
- [ ] Task 1: 在 `src/types.ts` 定义 `OptionCapability` / `AdapterCapabilities` 契约，在 `src/adapters/common.ts` 抽出顶层 TOML 键读取 helper
- [ ] Task 2: 升级 5 个 adapter 实现必填 `capabilities`，补齐 `agy --model`、`kimi defaultModel` 及 5 家 `rules.importSource`，拉齐 `kimi --effort` 为 `unsupported`
- [ ] Task 3: 在 `src/adapters/index.ts` 实现 `resolveAdapterOptions()` 与 `summarizeCapabilities()`，编写 `test/adapters/capabilities-contract.test.ts`

### Checkpoint A（Task 1–3 之后）
- [ ] `npm run typecheck` 通过（删任意 adapter 的任意能力字段必报编译错）
- [ ] `node --test "test/adapters/*.test.ts"` 全部通过

### Phase 2: 统一 Zod 参数管道与核心/入口层解耦
- [ ] Task 4: 让 `src/rules/rules.ts` 的 `RULE_ENTRIES` 与 `src/rules/rulesync-setup.ts` 的 `SOURCES` 从 `adapters` 动态派生，并补齐 `agy`/`kimi` 测试
- [ ] Task 5: 新增 `src/core/command-schemas.ts`（全部命令入参 Zod Schema 与互斥校验）及 `test/core/command-schemas.test.ts`
- [ ] Task 6: 改造 `src/core/tasks.ts`、`src/core/supervisor.ts`、`src/core/metrics.ts` 全面走 `resolveAdapterOptions()` 与 `capabilities`，移除 `cursor.ts` 直连，为 `agents()` 增加 `capabilities` 摘要
- [ ] Task 7: 薄化 `src/cli.ts`、`src/mcp.ts`、`src/install/usage.ts`：全量经 `command-schemas.ts` 校验、清除裸 `as` 强转、动态派生 target 与选项支持说明

### Checkpoint B（Task 4–7 之后）
- [ ] `npm run check:fast` 与 `npm run knip` 通过
- [ ] `node --test "test/core/*.test.ts" "test/rules/*.test.ts" "test/install/*.test.ts" test/mcp.test.ts` 通过（受拉齐影响的既有断言已同步更新）

### Phase 3: 静态护栏收紧、文档同步与最终清理验收
- [ ] Task 8: 清除 `oxlint.config.ts` 与 `CONSTRAINTS.md` 中的例外 E2，并新增 Oxlint 规则禁止 `src/core/`、`src/cli.ts`、`src/mcp.ts` 按具体 target 字面量分支
- [ ] Task 9: 更新 `docs/rules/coding-standards.md`、`.rulesync/rules/project.md`（加入 PR 合并前删除 `SPEC-*.md` 与 `tasks/*` 规则）、相关 `skills/` / `docs/reference*.md`，并执行 `rulesync generate`
- [ ] Task 10: 运行全量验证（`check:fast`、`knip`、`osv-scanner`、`build`、`test/cli/dist.test.ts`、隔离 `BATON_HOME` 全量 `test:coverage` + 覆盖率棘轮），验证通过后在创建/合并 PR 前按新规则清理 `SPEC-*.md` 与 `tasks/*`

### Checkpoint C: Complete
- [ ] `SPEC-unified-command-and-adapter-contract.md` 7 条 Success Criteria 全部满足
- [ ] 全量 CI 门禁本地通过，准备提交并创建 PR（合并前已按规则清理 `SPEC-*.md` 与 `tasks/*`）

## Risks and Mitigations

| 风险 | 影响 | 应对 |
|---|---|---|
| 拉齐 `kimi --effort` 为 `unsupported`（直接拒绝）会改变既有行为，触发 `test/adapters/kimi.test.ts` 断言失败 | 中：预期内的行为拉齐 | 在 Task 2/6 同步更新 `kimi.test.ts` 及 `skills/` / `docs/reference*.md` 明确记录新语义 |
| 既有测试断言某些精确错误信息文案（如 `resolveReadonlyEnforcement`、`resolveCursorModelArg`、`--model` 不支持报错） | 中：单测文案匹配失败 | 改造时统一检索所有匹配旧错误文案的测试，同步断言新的结构化清晰错误（保持 `target`、`option`、`hint`、`--allow-weak` 等关键信息完整） |
| `baton agents` / `list_agents` 新增 `capabilities` 字段可能影响使用 `assert.deepEqual` 精确比对返回对象的既有测试 | 低：仅少量测试受影响 | Task 6 全局 grep `agents()` / `list_agents` 测试用例，核对并更新断言 |
| `oxlint` 的 `no-restricted-syntax` 规则误伤注释或错误提示字符串 | 低 | 只针对 `BinaryExpression`（`===`/`!==`）和 `SwitchCase` 的 `Literal` 节点精确匹配 5 个 target 名称，并做正/负向验证 |
| `CONSTRAINTS.md` 删例外 E2 时触发 `floor-guard` | 无 | `floor-guard` 设计上“删除例外是收紧，自动静默放行”（已有单测覆盖），Task 8 实测确认 |
