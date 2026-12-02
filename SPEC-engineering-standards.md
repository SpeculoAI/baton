# Spec: AI 工程规范、目录分层与质量门禁体系 — V1

Status: implemented

## Objective

为 `@speculoai/baton` 建立一套**可机械校验、毫秒级反馈、跨平台（macOS / Linux / Windows）**的工程规范与代码目录体系，让任何 AI Agent（Claude Code、Codex、Cursor、Antigravity 等）在本仓库写代码时有明确的书面契约和自动拦截门禁，避免架构腐化、风格分裂、幽灵依赖、绕过检查和文件平铺失控。

**要解决的现状问题**：
1. 仓库无 linter / formatter，无 `CONSTRAINTS.md`，`.rulesync/rules/project.md` 为空，CI 仅跑 `tsc --noEmit`、`node --test`、`npm pack` 与 `npm audit`。
2. `src/` 下 22 个 `.ts` 文件与 `test/` 下 34 个 `.test.ts` 文件几乎全部平铺，模块间呈网状相对路径引用，已出现跨层直连（`tasks.ts` 直接 import `adapters/cursor.ts`）和幽灵依赖（`mcp.ts` 使用 `zod` 但 `package.json` 未声明）。
3. 缺乏对 AI 常见偷懒/绕过行为（新增 `@ts-ignore`、`oxlint-disable`、`.skip`、空 `catch`、删测试、改弱阈值）的自动化拦截。

**目标用户**：在本仓库协作的人类维护者与所有本地 AI 编码代理。

---

## Tech Stack

- **运行时与语言**：Node.js `>=20.17`（开发/CI 主运行环境 Node 24，产物兼容 Node 20.17），TypeScript `7.0.2`（ESM、`strict: true`、`erasableSyntaxOnly: true`、`verbatimModuleSyntax: true`）。
- **运行时依赖增量**：显式声明 `zod@^4.0.0`（消除 `src/mcp.ts` 对 `@modelcontextprotocol/sdk` 传递依赖的幽灵引用）。
- **开发期质量工具链（不进入发布的 `dist/`）**：
  - `oxlint@^1.96.0` + `oxlint-tsgolint@^7.0.2009`：Rust 原生 Linter + `typescript-go` 类型感知规则 + `import` 分层与循环依赖检查。
  - `oxfmt@~0.81.0`：Rust 原生格式化器（锁小版本防止 0.x 边缘格式抖动）。
  - `knip@^6.50.0`：依赖卫生与死代码检查（未声明幽灵依赖、未用依赖、未用导出与孤儿文件）。
- **外部安全工具（机器安装 / CI 集成，不进 npm 依赖）**：
  - `gitleaks`：源码密钥扫描（强制 `--redact`）。
  - `osv-scanner`：锁文件依赖漏洞扫描（外部漏洞数据库视角）。
- **测试与覆盖率**：保留 Node 原生 `node --test` + `--experimental-test-coverage --test-reporter=lcov`，不引入 Vitest。
- **多 CLI 规则同步**：仓库已有 `rulesync`（`rulesync.jsonc`），从 `.rulesync/rules/project.md` 同步到 `claudecode`、`codexcli`、`cursor`、`antigravity-cli`。

---

## Commands

所有命令均为跨平台可执行命令（无 `.sh` 脚本，兼容 macOS / Linux / Windows）：

```bash
# 构建（含生成 dist/package.json 以原生解析 #/*）
npm run build

# 类型检查
npm run typecheck          # tsc --noEmit

# 静态检查与格式化
npm run lint               # oxlint --type-aware
npm run format             # oxfmt
npm run format:check       # oxfmt --check
npm run knip               # knip

# 单元测试与覆盖率（输出 .coverage/lcov.info）
npm test                   # tsc --noEmit && node --test "test/**/*.test.ts"
npm run test:coverage      # node --test --experimental-test-coverage --test-coverage-include="src/**/*.ts" --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=.coverage/lcov.info "test/**/*.test.ts"

# 三档质量门禁
npm run check:fast         # tsc + oxlint --type-aware + oxfmt --check + floor-guard + gitleaks（目标 <= 10s，pre-commit 入口）
npm run check:task         # check:fast + knip + test:coverage + check-coverage --min 70（目标 <= 90s，AI 交回前运行）
npm run check:full         # check:task + check-coverage --ratchet + osv-scanner（CI 运行）

# 规则同步
rulesync generate
```

---

## Project Structure

### 目标目录布局

核心原则：**按职责分层、单目录同级业务文件不超过 7 个、`test/` 目录严格镜像 `src/`、文件名与目录名统一 `kebab-case`**。

```text
src/
  cli.ts                   # CLI 主入口（保证 dist/cli.js 入口路径不变）
  mcp.ts                   # MCP Server 入口
  types.ts                 # 核心共享领域类型
  adapters/                # 各 CLI 适配器（7 文件：index, common, agy, claude, codex, cursor, kimi）
  core/                    # 任务编排与监督（6 文件：tasks, supervisor, store, contract, metrics, tail）
  git/                     # Git、Worktree、Scope 与代码片段（4 文件：git, worktree, scope, snippets）
  rules/                   # Rules 与 Rulesync 集成（3 文件：rules, rulesync-setup, rulesync-channel）
  install/                 # 安装、终端 UI、帮助与诊断报告（4 文件：install, install-ui, usage, report）
  shared/                  # 无业务依赖底层工具（3 文件：process, redact, version）

test/
  helpers.ts               # 共享测试辅助
  fake-cli/                # 伪造 CLI 夹具
  fixtures/                # 流式输出与测试数据夹具
  cli/                     # CLI 入口、打包与清单级测试（smoke, dist, manifests, skills, check）
  mcp.test.ts              # 镜像 src/mcp.ts
  adapters/                # 镜像 src/adapters/（adapters, cursor-model, kimi, prompt-stdin）
  core/                    # 镜像 src/core/（contract, lifecycle, metrics, model-start, observe, readonly, stats, store）
  git/                     # 镜像 src/git/（diff-apply, git, isolation, scope, scope-integration, snippets, snippets-start, worktree）
  rules/                   # 镜像 src/rules/（rules, rules-start, rulesync-channel, rulesync-setup）
  install/                 # 镜像 src/install/（help, install, report）
  shared/                  # 镜像 src/shared/（process）
  scripts/                 # 镜像 scripts/（floor-guard, check-coverage）

scripts/
  floor-guard.ts           # 跨平台 diff 底线与文件命名检查（~120 行）
  check-coverage.ts        # 跨平台 lcov 变更行覆盖率与整体覆盖率棘轮检查（~80 行）
  emit-dist-pkg.ts         # 构建后写入 dist/package.json，使 dist/ 原生解析 #/*

docs/rules/
  coding-standards.md      # 精简 AI 编码与架构约定（单一文档，防上下文膨胀）

.githooks/
  pre-commit               # 薄入口，只调用 npm run check:fast

CONSTRAINTS.md             # 项目质量契约与量化阈值（单一真源）
oxlint.config.ts           # Oxlint + tsgolint + 分层 import 边界配置
.oxfmtrc.json              # Oxfmt 格式配置
knip.json                  # Knip 依赖与死代码检查配置
.gitleaks.toml             # Gitleaks 配置与 allowlist
osv-scanner.toml           # OSV 漏洞扫描与到期豁免配置
```

### 引用路径协议（Subpath Imports `#/`）

1. **根 `package.json`**：
   ```json
   "imports": {
     "#/*": "./src/*.ts",
     "#test/*": "./test/*.ts",
     "#scripts/*": "./scripts/*.ts"
   }
   ```
2. **构建产物 `dist/package.json`**（由 `npm run build` 中的 `scripts/emit-dist-pkg.ts` 生成，纳入发布的 `dist/`）：
   ```json
   {
     "type": "module",
     "imports": {
       "#/*": "./*.js"
     }
   }
   ```
   - 原因：`npm` 不支持 `publishConfig.imports`，且 CI 的 `dist-floor` 在 Node 20.17 上直接运行 `node dist/cli.js`。利用 Node 向上查找最近 `package.json` 的原生机制，开发期 `src/` / `test/` 解析到 `./src/*.ts`，运行 `dist/`（本地、Node 20.17 CI、用户全局安装）自动解析到 `./dist/*.js`，零构建插件、零 `--conditions` 参数。
3. **路径写法规则**：
   - 跨目录引用统一使用无后缀 `#/<path>`（例如 `import { getAdapter } from "#/adapters/index"`、`import type { TaskMeta } from "#/types"`）；**禁止任何 `../` 相对导入**（`oxlint` `no-restricted-imports` 拦截）。
   - 同目录或直接子目录允许 `./`（同样建议统一或与 `tsc` 兼容；若跨目录必须用 `#/`）。
4. **搬迁必须同步更新的 4 处路径敏感逻辑**：
   - `src/core/tasks.ts` 启动 `_supervise` 子进程：`path.resolve(import.meta.dirname, "..", \`cli${path.extname(import.meta.filename)}\`)`（指向 `src/cli.ts` / `dist/cli.js`）。
   - 版本号读取统一收口到 `src/shared/version.ts`（读 `../../package.json`，`src/mcp.ts` 保留可注入 `packageJsonPath` 测试参数）。
   - `test/cli/dist.test.ts`：构建临时 `dist/` 时同步触发 `emit-dist-pkg.ts`（或走 `npm run build` 同逻辑），确保独立目录运行 `node dist/cli.js` 通过。
   - `test/core/lifecycle.test.ts`（复制 `src/` 到 `s.home/src` 的用例）：同时复制根 `package.json` 到 `s.home/package.json`，并将入口路径更新为 `core/tasks.ts`。

### 分层依赖方向（`oxlint.config.ts` 强制拦截）

单向无环：
`shared/` → `types.ts` → `adapters/`・`git/`・`rules/` → `core/` → `install/`・`cli.ts`・`mcp.ts`

- 禁止循环依赖（`import/no-cycle`）。
- 禁止 `src/adapters/index.ts` 与 `src/adapters/common.ts` 之外的任何业务文件直接 import 具体 `src/adapters/{agy,claude,codex,cursor,kimi}`（存量 1 处 `src/core/tasks.ts → #/adapters/cursor` 暂记入 `CONSTRAINTS.md` 例外 E2，到期 `2026-12-31`）。
- 禁止 `src/adapters/*` import `core/`、`install/`、`cli`、`mcp`。
- 禁止 `src/shared/*` 与 `src/types.ts` import 任何上层业务目录。

---

## Code Style

### 格式（`.oxfmtrc.json`）
- `printWidth: 100`，其余沿用 Oxfmt 默认值（双引号、分号、2 空格缩进），启用 import 排序，忽略 `dist/`、`.coverage/`、`test/fixtures/`、`package-lock.json`。
- 本次一次性全量运行 `oxfmt` 对齐存量代码格式，此后全量 `oxfmt --check` 零豁免。

### 静态规则（`oxlint.config.ts`，`options.typeAware: true`）
- **类型与正确性**：
  - `typescript/no-explicit-any`: `error`
  - `typescript/no-floating-promises`: `error`
  - `typescript/no-misused-promises`: `error`
  - `typescript/ban-ts-comment`: `error`（拦截 `@ts-ignore` / `@ts-nocheck`）
  - `typescript/consistent-type-assertions`: `error`
  - `eqeqeq`: `["error", "always", { "null": "ignore" }]`
  - `no-empty`: `error`（拦截空 `catch {}`）
- **模块与脚本规范**：
  - `import/no-cycle`: `error`
  - `import/no-default-export`: `error`（`*.config.ts` 等配置文件通过 `overrides` 放行）
  - `no-restricted-imports`: `error`（全局禁 `../` + 分层目录边界 `overrides`）
  - `no-restricted-properties`: `error`（禁 `process.exit()`，强制使用 `process.exitCode`）
  - `max-lines`: `["warn", { "max": 400, "skipBlankLines": true, "skipComments": true }]`（仅警告提醒，不硬拦）
- **不强制中文 JSDoc**（保持开源双语/英文代码注释习惯），不强卡外部协议 snake_case 字段解构命名。

### 示例风格

```ts
import { getAdapter } from "#/adapters/index";
import { redact } from "#/shared/redact";
import type { Target } from "#/types";

export function resolveBinary(target: Target, env: NodeJS.ProcessEnv): string | null {
  const adapter = getAdapter(target);
  if (!adapter) {
    throw new Error(redact(`Unknown target: ${target}`));
  }
  return adapter.resolve(env);
}
```

### AI 架构约定（写入 `docs/rules/coding-standards.md`）
1. **多 CLI 能力单一真源**：新增指令或能力必须在 `Adapter` 契约中对所有 target 显式表态（支持或明确不支持+原因），禁止在核心层按 `target === "..."` 硬编码特判。
2. **输入与落盘边界统一用 Zod**：新增 CLI 命令入参、MCP tool 入参、配置文件和持久化 JSON 读取必须通过 Zod Schema 校验并用 `z.infer` 推导类型，禁止裸 `JSON.parse(...) as T` 与裸 `as` 强转（上游 CLI 流式输出 `parseLine` 用 `unknown` + 类型守卫）。
3. **测试隔离**：所有测试必须隔离 `BATON_HOME`、`cwd` 和环境变量，不依赖宿主机 `~/.baton` 状态。

---

## Testing Strategy

- **框架**：保留 Node 原生 `node --test`，测试文件放在 `test/` 下并镜像 `src/` 目录结构，命名 `<module>.test.ts`。
- **覆盖率采集**：使用 Node 原生 `--experimental-test-coverage --test-reporter=lcov`，产物写入 `.coverage/lcov.info`（加入 `.gitignore`）。
- **两项覆盖率门槛（由 `scripts/check-coverage.ts` 执行）**：
  - **变更行覆盖率 ≥ 70%**（`check:task` 与 CI）：基于 `git diff` 新增可执行行与 `lcov.info` 求交集。
  - **整体行覆盖率棘轮 ≥ 92.91%**（CI，容差 0.5 个百分点，即不低于 92.41%）：基线取自当前仓库实测值 `92.91%`，提高后更新 `CONSTRAINTS.md`，不许回退。
- **门禁脚本自身单测**：
  - `test/scripts/floor-guard.test.ts`：覆盖全部底线规则（压制注释、`.skip`/`.only`、删测试、空 `catch`、未实现桩、削弱 `CONSTRAINTS.md`、非 `kebab-case` 命名）的正反用例。
  - `test/scripts/check-coverage.test.ts`：覆盖 lcov 解析、变更行交集计算、70% 阈值判定、棘轮容差判定和缺少 lcov 报错（退出码非 0）。
- **门禁实测验收（Step 4 强制项）**：每条强制规则在交付前必须执行一次“故意注入违规 → 确认报错退出非 0 + 恢复干净对照 → 确认退出 0”的真实端到端验证。

---

## Boundaries

### Always（必须遵守）
- 任何代码改动交付前至少通过 `npm run check:task`（快检 <10s，任务级 <90s）。
- 新增或修改目录/文件遵循 `kebab-case`、单目录 ≤ 7 个业务文件、`test/` 镜像 `src/`，跨目录引用统一用 `#/`。
- `CONSTRAINTS.md` 中每条量化规则都对应一个可执行的检查命令；所有例外必须登记负责人与到期日（不超过 90 天）。
- 同步更新 `.rulesync/rules/project.md` 并运行 `rulesync generate`，确保所有 CLI 工具读到最新指针。

### Ask First（先征求用户同意）
- 新增、升级或替换 `package.json` 依赖。
- 修改 `CONSTRAINTS.md` 中已有规则、调低阈值、新增例外或延期例外。
- 修改 `oxlint.config.ts`、`.oxfmtrc.json`、`knip.json`、`.github/workflows/ci.yml` 或 `scripts/floor-guard.ts` / `scripts/check-coverage.ts` 的放宽逻辑。
- 删除现有测试文件（除非对应功能整体下线）。

### Never（严格禁止）
- 禁止使用 `git commit --no-verify` 绕过本地门禁。
- 禁止为过检新增 `@ts-ignore`、`@ts-expect-error`、`@ts-nocheck`、`oxlint-disable`、`eslint-disable`、`v8 ignore`、`as any`、`as unknown as`、`.skip`/`.only`、空 `catch {}` 或未实现桩。
- 禁止提交密钥、token 或真实凭据（`gitleaks` 强制 `--redact` 不打印原值）。
- 禁止在 `dist/` 发布包中泄露 `src/`、`test/`、`scripts/`、`docs/`、`skills/`（保持 `ci.yml` 的 `pack` 检查通过）。

---

## Success Criteria

1. **目录与路径迁移完整**：`src/` 与 `test/` 按上述分层结构组织，无单目录超过 7 个业务文件；仓库内业务代码与测试中零 `../` 导入（`oxlint` 验证通过）。
2. **开发与构建双路径通过**：
   - `npm run build` 生成 `dist/cli.js` 及 `dist/package.json`；
   - `node dist/cli.js version`、`node dist/cli.js agents` 与 `test/cli/dist.test.ts` 通过；
   - `npm pack --dry-run --json` 仅包含 `dist/`、`README.md`、`LICENSE`、`package.json`，不泄露 `src/`、`test/`、`scripts/`。
3. **全部质量门禁一次通过**：
   - `npm run check:fast`（`tsc` + `oxlint --type-aware` + `oxfmt --check` + `floor-guard` + `gitleaks`）在干净工作区退出 0 且耗时 ≤ 10 秒；
   - `npm run knip` 退出 0（0 幽灵依赖，0 未用导出/文件）；
   - `osv-scanner scan source -r .` 退出 0；
   - `npm run test:coverage` 通过（已知宿主机隔离问题用例除外，见下）且 `check-coverage.ts` 正确输出变更行与整体覆盖率，整体行覆盖率 ≥ 92.41%。
4. **存量例外受控**：`CONSTRAINTS.md` 仅包含 2 项带负责人与到期日 `2026-12-31` 的临时例外（E1：4 个 adapter 的 9 处 `any`；E2：`src/core/tasks.ts → #/adapters/cursor`）。
5. **多 CLI 规则同步生效**：`CONSTRAINTS.md`、`docs/rules/coding-standards.md`、`.rulesync/rules/project.md` 落盘，且 `rulesync generate` 生成的各 CLI 规则文件均指向 `CONSTRAINTS.md`。
6. **负向验证通过**：对 `oxlint`（类型/分层/禁 `../`）、`oxfmt`、`knip`、`floor-guard`（压制注释/删测试/改弱 `CONSTRAINTS.md`/非 kebab 命名）、`check-coverage`（低于阈值/缺文件）均完成“故意违规退出非 0 + 干净对照退出 0”的实测记录。
7. **CI 集成完成**：`.github/workflows/ci.yml` 接入 `check:fast`、`knip`、覆盖率棘轮与 `osv-scanner`，且保留三平台单测、`dist-floor`（Node 20.17）和 `pack` 检查。

---

## Out of Scope (Deferred)

以下问题已识别但不纳入 V1，留待独立 Spec / PR 处理，以保持 V1 聚焦规范与路径基础设施：
- **V2 — Adapter 能力契约统一**：在 `Adapter` 中以必填 `capabilities` 替代可选属性，补齐 `agy` `--model` 等缺口，消除 `tasks.ts` 中的 `target === "..."` 特判与对 `adapters/cursor` 的直接引用（届时移除例外 E2）。
- **V2 — 边界校验全面 Zod 化**：新增 `src/schemas.ts`，收口 `cli.ts`、`mcp.ts`、`store.ts`、`.baton.json`、`installed.json` 的运行期校验并清掉 4 个 adapter 的 9 处 `any`（届时移除例外 E1）。
- **V2 — `cli.ts` 命令路由拆分与公共子进程运行器抽取**：拆分 300 行 `main()` 与合并 `install.ts`/`rulesync-setup.ts` 的 spawn 样板。
- **独立 Bugfix — `test/install/install.test.ts` 环境隔离**：`cancelling host selection does not run the install` 未隔离 `BATON_HOME` 导致读取宿主机 `~/.baton/installed.json`，需单开修复，不混入本 Spec。

---

## Confirmed Decisions (Resolved Open Questions)

1. **CI 中 `gitleaks` 与 `osv-scanner` 的接入方式**：
   - `osv-scanner`：使用官方 `google/osv-scanner-action`（Apache 2.0 开源，个人与组织仓库均完全免费）。
   - `gitleaks`：官方 `gitleaks/gitleaks-action` 对组织仓库（`SpeculoAI/baton`）要求商业 `GITLEAKS_LICENSE`，因此不在 CI 中使用该 Action；改为在 Ubuntu job 中直接下载固定版本的开源 `gitleaks`（MIT 协议）二进制运行 `gitleaks dir . --redact --no-banner`（100% 免费，且与本地 `check:fast` 命令一致）。
2. **`rulesync` 生成文件纳入 Git**：`.rulesync/`、`rulesync.jsonc` 以及 `rulesync generate` 生成的各 CLI 规则文件（`CLAUDE.md`、`AGENTS.md`、`.cursor/rules/`、`.agents/rules/` 等）一并提交进版本控制。
3. **保留已安装依赖**：保留 `package.json` / `package-lock.json` 中已安装的 `zod`、`oxlint`、`oxlint-tsgolint`、`oxfmt`、`knip`，在此基础上直接进入计划与实现。
