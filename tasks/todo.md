# Tasks: 统一命令参数管道与必填 Adapter 能力契约

Source spec: `SPEC-unified-command-and-adapter-contract.md`
Plan: `tasks/plan.md`

---

## Task 1: 定义必填 `AdapterCapabilities` 契约与顶层 TOML 读取 helper

**Description:** 在 `src/types.ts` 中导出 `ADAPTER_IDS` 关联类型、`OptionCapability<TValue, TResolved>` 三态类型、`UsageCapability`、`ModelDiscoveryCapability`、`RuleSupport`（增加 `importSource`）与必填的 `AdapterCapabilities`；更新 `Adapter` 接口以 `capabilities: AdapterCapabilities` 取代散落的可选属性，并更新 `build()` 入参为经分派器解析后的结构化选项。在 `src/adapters/common.ts` 抽出 `readTopLevelTomlString(filePath, key)` 供 `codex` 与 `kimi` 共用。

**Acceptance criteria:**
- [ ] `Adapter.capabilities` 为必填对象，包含 `model`、`effort`、`readonly`、`usage`、`modelDiscovery`、`rules` 六大必填项
- [ ] 任一 adapter 若漏填任意能力字段，`tsc --noEmit` 必须报编译错误
- [ ] `readTopLevelTomlString()` 支持读取顶层双引号/单引号 TOML 字符串并忽略注释与 `[section]` 以下内容

**Verification:**
- [ ] Typecheck (expected to flag unmigrated adapters until Task 2): `npm run typecheck`

**Dependencies:** None

**Files likely touched:**
- `src/types.ts`
- `src/adapters/common.ts`

**Estimated scope:** Small (2 files)

---

## Task 2: 升级 5 个 Adapter 至必填 `capabilities` 并补齐能力缺口

**Description:** 将 `codex.ts`、`claude.ts`、`cursor.ts`、`agy.ts`、`kimi.ts` 全部迁移至必填 `capabilities` 契约：
- `agy.ts`：补齐 `--model` 支持（`capabilities.model` 为 `supported`，fresh 与 resume 均传 `--model <id>` 并返回 `modelArg`）；补齐 `rules.importSource`。
- `kimi.ts`：补齐 `modelDiscovery`（通过 `readTopLevelTomlString` 读取 `KIMI_HOME/config.toml` 或 `~/.kimi-code/config.toml` 的 `default_model`）；补齐 `rules.importSource`；`effort` 拉齐为 `unsupported`；`readonly` 声明为 `degraded`（`enforcement: "none"`）。
- `cursor.ts`：`effort` 声明为 `unsupported`（附 `hint` 提示使用带 tier 的 `--model`）；`model` 声明为 `supported`；移除对核心层暴露的 `resolveCursorModelArg` 耦合。
- `codex.ts` / `claude.ts`：迁移 `model`、`effort`、`readonly`、`usage`、`modelDiscovery`、`rules`（含 `importSource`）至 `capabilities`。

**Acceptance criteria:**
- [ ] 全部 5 个 adapter 满足新的必填 `Adapter` 接口，无 `build()` 内手写 per-agent 不支持分支
- [ ] `agy.build()` 在 fresh 和 resume 轮次均正确传入 `--model <id>` 并输出 `modelArg`
- [ ] `kimi.capabilities.modelDiscovery` 正确从 `config.toml` 读取顶层 `default_model`
- [ ] `cursor` 与 `kimi` 的 `effort` 均统一声明为 `unsupported`

**Verification:**
- [ ] Typecheck on adapters: `npx oxlint --type-aware src/adapters/`

**Dependencies:** Task 1

**Files likely touched:**
- `src/adapters/agy.ts`
- `src/adapters/claude.ts`
- `src/adapters/codex.ts`
- `src/adapters/cursor.ts`
- `src/adapters/kimi.ts`

**Estimated scope:** Medium (5 files)

---

## Task 3: 实现统一分派器 `resolveAdapterOptions()`、`summarizeCapabilities()` 与契约矩阵测试

**Description:** 在 `src/adapters/index.ts` 中导出 `ADAPTER_IDS` 常量元组、类型安全的 `adapters: Record<Target, Adapter>`、`resolveAdapterOptions(adapter, input)`（统一处理 `supported` / `degraded` / `unsupported` 与 `--allow-weak` 校验）、`summarizeCapabilities(adapter)` 以及动态文案 helper（如 `targetsSupporting(capability)`）。新增 `test/adapters/capabilities-contract.test.ts` 遍历全部注册 adapter 自动验证能力契约、`agy --model`、`kimi default_model` 与拉齐后的不支持报错行为，并同步更新 `test/adapters/cursor-model.test.ts`、`test/adapters/kimi.test.ts`、`test/adapters/adapters.test.ts`。

**Acceptance criteria:**
- [ ] `resolveAdapterOptions()` 零按 target 名称分支，完全数据驱动查表 `adapter.capabilities`
- [ ] `unsupported` 选项即便传 `allowWeak: true` 也抛出含 `target`、`option`、`reason`、`hint` 的错误
- [ ] `degraded` 选项默认抛错并提示 `--allow-weak`；传 `allowWeak: true` 放行并产出非空 `warnings`
- [ ] 无 `degraded` 命中却传 `allowWeak: true` 统一报错
- [ ] `test/adapters/capabilities-contract.test.ts` 遍历全部 5 家 adapter 通过

**Verification:**
- [ ] Tests pass: `node --test "test/adapters/*.test.ts"`

**Dependencies:** Task 2

**Files likely touched:**
- `src/adapters/index.ts`
- `test/adapters/capabilities-contract.test.ts`
- `test/adapters/adapters.test.ts`
- `test/adapters/cursor-model.test.ts`
- `test/adapters/kimi.test.ts`

**Estimated scope:** Medium (5 files)

---

## Checkpoint A: After Tasks 1–3
- [ ] 5 个 adapter 全部实现必填 `capabilities`，无缺失字段
- [ ] `node --test "test/adapters/*.test.ts"` 全绿（含 `agy --model`、`kimi default_model`、`kimi --effort` 拒绝、契约矩阵）

---

## Task 4: 动态派生 `RULE_ENTRIES` 与 `rules init` 的 `SOURCES`

**Description:** 改造 `src/rules/rules.ts`，让 `RULE_ENTRIES`（及 `DIR_ENTRIES` 判定）从 `adapters` 注册表的 `capabilities.rules` 自动去重聚合，不再手工维护另一份清单；改造 `src/rules/rulesync-setup.ts`，让 `SOURCES` 从 `adapters` 的 `capabilities.rules.importSource` 动态派生（自动覆盖 `codex`、`claude`、`cursor`、`agy`、`kimi` 全部 5 家）。补充测试验证 `agy` 与 `kimi` 可被 `detectSources` 正确发现。

**Acceptance criteria:**
- [ ] `src/rules/rules.ts` 无硬编码各 CLI 规则文件名清单，全部由 `adapters` 聚合
- [ ] `src/rules/rulesync-setup.ts` 无硬编码 3 家 `SOURCES`，全部由 `adapters` 派生并覆盖全部 5 家
- [ ] `test/rules/*.test.ts` 全部通过并覆盖 `agy` / `kimi` 导入源

**Verification:**
- [ ] Tests pass: `node --test "test/rules/*.test.ts"`

**Dependencies:** Checkpoint A

**Files likely touched:**
- `src/rules/rules.ts`
- `src/rules/rulesync-setup.ts`
- `test/rules/rules.test.ts`
- `test/rules/rulesync-setup.test.ts`

**Estimated scope:** Medium (4 files)

---

## Task 5: 新增统一 Zod 命令参数管道 `src/core/command-schemas.ts` 及单元测试

**Description:** 新增 `src/core/command-schemas.ts`，集中定义所有命令入参的 Zod Schema、从 `ADAPTER_IDS` 派生的 `TargetSchema`、数字/枚举/非空串校验、全部跨字段 `.superRefine()` 互斥校验（`readonly` vs `isolate`/`allowDirty`、`isolate` vs `allowDirty`、`untilDone` vs `forSeconds`、`message` vs `messageFile`、`source` vs `template`）以及友好的错误格式化入口 `parseCommandInput(schema, raw)`。编写 `test/core/command-schemas.test.ts` 覆盖全量正反用例。

**Acceptance criteria:**
- [ ] `TargetSchema` 从 `ADAPTER_IDS` 派生，零手写 target 枚举字符串
- [ ] 覆盖 `start`、`reply`、`wait`、`result`、`diff`、`apply`、`ls`、`stats`、`prune`、`worktree add/rm`、`report`、`rules init`、`install/update/uninstall` 入参校验
- [ ] `parseCommandInput()` 产出清晰简洁的单行报错信息
- [ ] `test/core/command-schemas.test.ts` 覆盖全部互斥与边界用例且通过

**Verification:**
- [ ] Tests pass: `node --test test/core/command-schemas.test.ts`
- [ ] Typecheck & lint pass: `npx tsc --noEmit && npx oxlint --type-aware src/core/command-schemas.ts test/core/command-schemas.test.ts`

**Dependencies:** Checkpoint A

**Files likely touched:**
- `src/core/command-schemas.ts`
- `test/core/command-schemas.test.ts`

**Estimated scope:** Small (2 files)

---

## Task 6: 核心层收口（`tasks.ts`、`supervisor.ts`、`metrics.ts`）

**Description:**
- 改造 `src/core/tasks.ts`：删除 `import { resolveCursorModelArg } from "#src/adapters/cursor"`、删除 `resolveModelFields()`、`resolveReadonlyEnforcement()`、`resolveWriteSafety()`、`positive()` 与手写枚举校验；`start()` 与 `reply()` 统一通过 `parseCommandInput()` + `resolveAdapterOptions()` 处理全部选项；`agents()` 返回值新增自动派生的只读 `capabilities: summarizeCapabilities(adapter)` 字段。
- 改造 `src/core/supervisor.ts` 与 `src/core/metrics.ts`：统一从 `adapter.capabilities.usage`、`adapter.capabilities.modelDiscovery`、`adapter.capabilities.rules` 读取能力，不再访问旧可选字段。
- 更新 `test/core/model-start.test.ts`、`test/core/readonly.test.ts` 等测试验证 `agy --model` 成功、统一错误语义及 `agents()` 能力摘要。

**Acceptance criteria:**
- [ ] `src/core/tasks.ts`、`src/core/supervisor.ts`、`src/core/metrics.ts` 零 `import` 具体 adapter、零按 target 名称字符串分支
- [ ] `start` 与 `reply` 共用 `resolveAdapterOptions()`，参数处理逻辑完全一致
- [ ] `agents()` 返回包含 `capabilities` 摘要的对象
- [ ] `test/core/*.test.ts` 全部通过

**Verification:**
- [ ] Tests pass: `node --test "test/core/*.test.ts"`

**Dependencies:** Task 4, Task 5

**Files likely touched:**
- `src/core/tasks.ts`
- `src/core/supervisor.ts`
- `src/core/metrics.ts`
- `test/core/model-start.test.ts`
- `test/core/readonly.test.ts`

**Estimated scope:** Medium (5 files)

---

## Task 7: 薄化 `cli.ts`、`mcp.ts` 与 `usage.ts`

**Description:**
- 改造 `src/cli.ts`：所有子命令入参统一经 `src/core/command-schemas.ts` 的 `parseCommandInput()` 解析，彻底删除全部 `as Effort` / `as TaskMode` / `as ScopeOnViolation` / `as Author` / `as RulesMode` / `as Action` 强转，删除手写 `installChoice()`、`viaChoice()` 与零散互斥判断。
- 改造 `src/mcp.ts`：复用 `command-schemas.ts` 中的 `TargetSchema` 与共享枚举字段，删掉全部 `as` 强转，tool 描述中的模型/能力支持列表由 `adapters` 注册表动态生成。
- 改造 `src/install/usage.ts`：`--target`、`--model`、`--effort` 的帮助描述由 `adapters` 注册表动态生成（不再硬编码过期的 agent 列表）。

**Acceptance criteria:**
- [ ] `src/cli.ts` 与 `src/mcp.ts` 零 `as Effort` / `as TaskMode` / `as ScopeOnViolation` / `as Author` / `as RulesMode` 强转
- [ ] `src/install/usage.ts` 与 `src/mcp.ts` 不再手写任何 `(cursor, codex, claude and kimi)` 等静态 agent 支持清单
- [ ] `test/mcp.test.ts`、`test/install/help.test.ts`、`test/cli/*.test.ts` 全部通过

**Verification:**
- [ ] Tests pass: `node --test test/mcp.test.ts "test/install/*.test.ts" "test/cli/*.test.ts"`
- [ ] Static gates pass: `npm run check:fast && npm run knip`

**Dependencies:** Task 6

**Files likely touched:**
- `src/cli.ts`
- `src/mcp.ts`
- `src/install/usage.ts`
- `test/mcp.test.ts`
- `test/install/help.test.ts`

**Estimated scope:** Medium (5 files)

---

## Checkpoint B: After Tasks 4–7
- [ ] `npm run check:fast` 与 `npm run knip` 0 错误通过
- [ ] `test/adapters/`、`test/core/`、`test/rules/`、`test/install/`、`test/cli/`、`test/mcp.test.ts` 全部通过

---

## Task 8: 清除例外 E2 并强化 Oxlint 防 per-agent 分支规则

**Description:**
- 从 `oxlint.config.ts` 删除针对 `src/core/tasks.ts` 的临时例外 E2 `overrides`。
- 在 `oxlint.config.ts` 中对 `src/core/**/*.ts`、`src/cli.ts`、`src/mcp.ts` 新增 `no-restricted-syntax` 规则，禁止将表达式与具体 agent 名称字面量（`"codex" | "claude" | "cursor" | "agy" | "kimi"`）做 `===` / `!==` / `switch case` 分支比较。
- 从 `CONSTRAINTS.md` 的 Exceptions 表中移除已清零的 E2（仅保留 E1），验证 `floor-guard.ts` 将删例外识别为收紧并自动放行。

**Acceptance criteria:**
- [ ] `oxlint.config.ts` 与 `CONSTRAINTS.md` 中不再存在例外 E2
- [ ] 在 `src/core/tasks.ts` 故意写入 `if (target === "cursor")` 时 `npm run lint` 退出非 0，恢复后退出 0
- [ ] `npm run check:fast` 全绿通过

**Verification:**
- [ ] Gate check: `npm run check:fast`
- [ ] Negative test: 临时注入 `target === "codex"` 验证 `npm run lint` 拦下并清理恢复

**Dependencies:** Checkpoint B

**Files likely touched:**
- `oxlint.config.ts`
- `CONSTRAINTS.md`

**Estimated scope:** Small (2 files)

---

## Task 9: 更新文档、skills 与 Spec 清理规则并同步 rulesync

**Description:**
- 在 `docs/rules/coding-standards.md` 与 `.rulesync/rules/project.md` 中新增规则：**每次完成一个 Spec 后，在最终 PR 合并前删除进行中的 `SPEC-*.md` 与 `tasks/*` 文件（原文留在 git 历史中）**；同时更新文中关于统一 Zod 命令参数管道、必填 `AdapterCapabilities` 契约与禁止核心层按 target 字面量分支的说明。
- 运行 `rulesync generate` 同步到 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/project.mdc`。
- 检查并更新 `skills/*/SKILL.md` 及 `docs/reference*.md` 中受本次能力补齐与语义拉齐影响的说明（`agy` 现支持 `--model`、`kimi --effort` 统一直接拒绝、`list_agents` 返回 `capabilities`）。

**Acceptance criteria:**
- [ ] `docs/rules/coding-standards.md`、`.rulesync/rules/project.md` 及生成的 `CLAUDE.md`/`AGENTS.md`/`.cursor/rules/project.mdc` 均包含 PR 合并前清理 `SPEC-*.md` 与 `tasks/*` 规则
- [ ] `rulesync generate --check` 通过
- [ ] `test/cli/skills.test.ts` 与 `test/cli/manifests.test.ts` 全部通过

**Verification:**
- [ ] Sync check: `rulesync generate --check`
- [ ] Tests pass: `node --test test/cli/skills.test.ts test/cli/manifests.test.ts`

**Dependencies:** Task 8

**Files likely touched:**
- `docs/rules/coding-standards.md`
- `.rulesync/rules/project.md`
- `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/project.mdc`
- `skills/*/SKILL.md` / `docs/reference*.md`（按 grep 命中范围最小修改）

**Estimated scope:** Medium (5 files)

---

## Task 10: 全量验收与 PR 合并前清理 `SPEC-*.md` 和 `tasks/*`

**Description:** 执行完整本地验证（`npm run check:fast`、`npm run knip`、`osv-scanner scan source -r .`、`npm run build`、`node --test test/cli/dist.test.ts`、隔离 `BATON_HOME` 的 `npm run test:coverage` + `node scripts/check-coverage.ts --min 70 --ratchet`、`npm pack --dry-run --json`）。全部验收通过后，按新确立的规则删除仓库内所有已完成的 `SPEC-*.md` 与 `tasks/*` 文件，复跑 `npm run check:fast` 确认干净，准备提交与创建 PR。

**Acceptance criteria:**
- [ ] `npm run check:fast`、`npm run knip`、`osv-scanner` 全部退出 0
- [ ] 隔离 `BATON_HOME` 的全量单测 0 fail，变更行覆盖率 ≥ 70%，整体行覆盖率 ≥ 91.85%（基线 92.35% 容差 0.5%）
- [ ] `npm run build`、`test/cli/dist.test.ts`、`npm pack` 全部通过
- [ ] 仓库根目录不再残留 `SPEC-*.md`，`tasks/` 目录已清理（由 git 历史留档）

**Verification:**
- [ ] Full check: `npm run check:fast && npm run knip && osv-scanner scan source -r . && npm run build && node --test test/cli/dist.test.ts`
- [ ] Coverage check: 隔离 `BATON_HOME` 运行 `npm run test:coverage && node scripts/check-coverage.ts --min 70 --ratchet`

**Dependencies:** Task 9

**Files likely touched:**
- 删除 `SPEC-*.md` 与 `tasks/*`

**Estimated scope:** Small (verification & cleanup)

---

## Checkpoint C: Complete
- [ ] `SPEC-unified-command-and-adapter-contract.md` 7 条 Success Criteria 全部满足
- [ ] 所有门禁、覆盖率棘轮与构建验证通过
- [ ] `SPEC-*.md` 与 `tasks/*` 已按新规则清理，准备提交创建 PR
