# Tasks: AI 工程规范、目录分层与质量门禁体系

Source spec: `SPEC-engineering-standards.md`
Plan: `tasks/plan.md`

---

## Task 1: 配置 `#/` subpath imports、`scripts/emit-dist-pkg.ts` 与 `src/shared/version.ts`

**Description:** 在 `package.json` 中配置 Node 原生 `imports`（`#/*`、`#test/*`、`#scripts/*`），新增 `scripts/emit-dist-pkg.ts` 让 `npm run build` 自动生成 `dist/package.json`（兼容 Node 20.17 `dist-floor` 与 `npm pack`），新增 `src/shared/version.ts` 统一读取仓库版本号，并在 `.gitignore` 中加入 `.coverage/`。同步更新 `test/dist.test.ts` 的临时构建逻辑以写入 `dist/package.json`。

**Acceptance criteria:**
- [x] `package.json` 含 `imports` 映射：`#/*` → `./src/*.ts`，`#test/*` → `./test/*.ts`，`#scripts/*` → `./scripts/*.ts`
- [x] `npm run build` 生成 `dist/package.json`，内容为 `{ "type": "module", "imports": { "#/*": "./*.js" } }`
- [x] `src/shared/version.ts` 导出 `readPackageVersion()`，在 `src/` 与 `dist/` 运行下均返回与根 `package.json` 一致的版本号
- [x] `.gitignore` 忽略 `.coverage/`

**Verification:**
- [x] Build succeeds: `npm run build`
- [x] Tests pass: `npm run typecheck && node --test test/dist.test.ts`
- [x] Manual check: `node dist/cli.js version` 输出正确版本号，且 `dist/package.json` 存在

**Dependencies:** None

**Files likely touched:**
- `package.json`
- `.gitignore`
- `scripts/emit-dist-pkg.ts`
- `src/shared/version.ts`
- `test/dist.test.ts`

**Estimated scope:** Medium (5 files)

---

## Task 2: 迁入 `src/shared/` 与 `src/adapters/` 及镜像测试，切 `#/` 导入

**Description:** 将 `src/process.ts`、`src/redact.ts` 迁入 `src/shared/`；将 `src/adapters/*.ts` 中的所有 `../` 引用改写为 `#/`；把 `test/process.test.ts` 迁入 `test/shared/`，把 `test/adapters.test.ts`、`test/cursor-model.test.ts`、`test/kimi.test.ts`、`test/prompt-stdin.test.ts` 迁入 `test/adapters/`（同步修正 `fixtures`/`fake-cli` 路径），并将仓库内所有引用 `process`/`redact`/`adapters` 的导入切到 `#/shared/*` 与 `#/adapters/*`。

**Acceptance criteria:**
- [x] `src/shared/` 包含 `process.ts`、`redact.ts`、`version.ts`
- [x] `src/adapters/*.ts` 不再包含任何 `../` 导入
- [x] `test/shared/` 与 `test/adapters/` 镜像源码结构且所有导入使用 `#/` 或 `#test/`

**Verification:**
- [x] Typecheck passes: `npm run typecheck`
- [x] Tests pass: `node --test "test/shared/*.test.ts" "test/adapters/*.test.ts"`

**Dependencies:** Task 1

**Files likely touched:**
- `src/shared/process.ts`, `src/shared/redact.ts`
- `src/adapters/*.ts`
- `test/shared/process.test.ts`
- `test/adapters/*.test.ts`
- 引用方 import 更新

**Estimated scope:** Medium (layered refactor slice)

---

## Task 3: 迁入 `src/git/` 与 `src/rules/` 及镜像测试，切 `#/` 导入

**Description:** 将 `src/git.ts`、`src/worktree.ts`、`src/scope.ts`、`src/snippets.ts` 迁入 `src/git/`，对应 8 个测试文件迁入 `test/git/`；将 `src/rules.ts`、`src/rulesync-setup.ts`、`src/rulesync-channel.ts` 迁入 `src/rules/`，对应 4 个测试文件迁入 `test/rules/`；统一全部跨目录 import 为 `#/` 与 `#test/`，并修正迁入子目录后的 `fake-cli`/`tmp-` 相对夹具路径。

**Acceptance criteria:**
- [x] `src/git/`（4 文件）与 `src/rules/`（3 文件）归位，内部无 `../` 导入
- [x] `test/git/` 与 `test/rules/` 镜像结构且全部导入使用 `#/` 或 `#test/`
- [x] 所有引用 `git`/`worktree`/`scope`/`snippets`/`rules*` 的调用方路径更新完毕

**Verification:**
- [x] Typecheck passes: `npm run typecheck`
- [x] Tests pass: `node --test "test/git/*.test.ts" "test/rules/*.test.ts"`

**Dependencies:** Task 2

**Files likely touched:**
- `src/git/*.ts`, `src/rules/*.ts`
- `test/git/*.test.ts`, `test/rules/*.test.ts`
- 引用方 import 更新

**Estimated scope:** Medium (layered refactor slice)

---

## Task 4: 迁入 `src/core/`、`src/install/` 与 `test/cli/`，收口全部 `#/` 导入

**Description:** 将 `src/tasks.ts`、`src/supervisor.ts`、`src/store.ts`、`src/contract.ts`、`src/metrics.ts`、`src/tail.ts` 迁入 `src/core/`，修正 `src/core/tasks.ts` 启动 `_supervise` 指向父目录 `cli`；将 `src/install.ts`、`src/install-ui.ts`、`src/usage.ts`、`src/report.ts` 迁入 `src/install/`，版本号读取改用 `#/shared/version`；将对应测试分别迁入 `test/core/`、`test/install/`、`test/cli/`，修正 `test/core/lifecycle.test.ts` 复制临时 `src/` 时同步复制根 `package.json`，更新 `src/cli.ts`、`src/mcp.ts`、`test/mcp.test.ts`、`test/helpers.ts`、`test/fake-cli/start-parent.ts` 为 `#/` 导入。

**Acceptance criteria:**
- [x] `src/` 根目录仅保留 `cli.ts`、`mcp.ts`、`types.ts` 及 6 个子目录（每目录 ≤ 7 个业务文件）
- [x] `src/` 与 `test/` 中所有 import 语句均无 `../`
- [x] `src/core/tasks.ts` 启动 `_supervise` 在 `src/` 与 `dist/` 两种模式下均可成功拉起子进程
- [x] `src/cli.ts`、`src/install/install.ts`、`src/install/report.ts` 均经 `#/shared/version` 读取版本号（`src/mcp.ts` 保持可注入 `packageJsonPath`）

**Verification:**
- [x] Build succeeds: `npm run build`
- [x] Tests pass: `npm run typecheck && node --test "test/cli/*.test.ts" "test/core/*.test.ts" "test/install/*.test.ts" test/mcp.test.ts`
- [x] Manual check: `node dist/cli.js version` 与 `node dist/cli.js agents` 正常输出；`rg "from [\"']\.\./" src/ test/` 返回空

**Dependencies:** Task 3

**Files likely touched:**
- `src/core/*.ts`, `src/install/*.ts`, `src/cli.ts`, `src/mcp.ts`
- `test/core/*.test.ts`, `test/install/*.test.ts`, `test/cli/*.test.ts`, `test/mcp.test.ts`, `test/helpers.ts`, `test/fake-cli/start-parent.ts`

**Estimated scope:** Medium (final migration slice)

---

## Checkpoint A: After Tasks 1–4
- [x] `npm run typecheck` 与 `npm run build` 无错误，`dist/cli.js` 与 `dist/package.json` 均生成
- [x] `node --test test/cli/dist.test.ts` 通过，确认打包独立目录运行 `#/*` 解析正常
- [x] `src/` 每个目录业务文件数 ≤ 7，`test/` 严格镜像 `src/`
- [x] 业务代码与测试的 import 语句零 `../`

---

## Task 5: 配置 Oxlint、Oxfmt、knip 与安全扫描配置，并完成全量格式化

**Description:** 新增 `oxlint.config.ts`（开启 `typeAware: true`、核心类型/Promise 规则、`import/no-cycle`、`import/no-default-export`、全局禁 `../` + 分层 `no-restricted-imports` 边界、禁 `process.exit()`，仅对存量例外 E1 4 个 adapter 的 `no-explicit-any` 与 E2 `src/core/tasks.ts → #/adapters/cursor` 加带注释 `overrides`）；新增 `.oxfmtrc.json` 并执行全量 `npx oxfmt` 对齐存量代码；新增 `knip.json` 配置入口与夹具忽略；新增 `.gitleaks.toml` 与 `osv-scanner.toml`。

**Acceptance criteria:**
- [x] `npx oxlint --type-aware` 全量扫描退出 0
- [x] `npx oxfmt --check` 全量扫描退出 0
- [x] `npx knip` 全量扫描退出 0（0 幽灵依赖，0 未用导出/文件）
- [x] `gitleaks dir . --redact --no-banner` 与 `osv-scanner scan source -r .` 退出 0
- [x] `oxlint.config.ts` 中仅有 E1 与 E2 两处带注释和到期日说明的业务例外 `overrides`

**Verification:**
- [x] Lint/format/knip pass: `npx tsc --noEmit && npx oxlint --type-aware && npx oxfmt --check && npx knip`
- [x] Security tools pass: `gitleaks dir . --redact --no-banner && osv-scanner scan source -r .`
- [x] Tests pass: `node --test "test/cli/*.test.ts"`（确认全量格式化未破坏字符串快照）

**Dependencies:** Checkpoint A

**Files likely touched:**
- `oxlint.config.ts`
- `.oxfmtrc.json`
- `knip.json`
- `.gitleaks.toml`
- `osv-scanner.toml`
- 全量格式化后的 `.ts`/`.json` 文件

**Estimated scope:** Medium (5 config files + mechanical format)

---

## Task 6: 实现跨平台 `scripts/floor-guard.ts` 与单元测试

**Description:** 编写 `scripts/floor-guard.ts`（Node TS、无 `.sh`、兼容 Windows/macOS/Linux），支持默认扫描暂存区+工作区未跟踪文件及 `--base <ref>` 扫描 PR 差量。拦截：新增压制注释（`@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`/`oxlint-disable`/`eslint-disable`/`v8 ignore`/`c8 ignore`/`istanbul ignore`）、`as any`/`as unknown as`、`.skip`/`.only`/`.todo`、空 `catch {}`、未实现桩、删除或改名测试文件、削弱 `CONSTRAINTS.md`（删规则/降下限/升上限/新增未讨论例外）、新增或改名非 `kebab-case` 源码/脚本/测试文件。支持行尾 `// allow: <理由>` 放行。退出码：`0` 通过、`1` 违规、`2` 运行异常（不静默当 0）。配套编写 `test/scripts/floor-guard.test.ts`。

**Acceptance criteria:**
- [x] 纯规则解析与校验逻辑导出可测，入口使用 `if (import.meta.main)` 且不调用 `process.exit()`
- [x] 所有底线违规规则与 `kebab-case` 命名规则均有正/反用例覆盖
- [x] 在干净工作区运行 `node scripts/floor-guard.ts` 退出 0，参数错误或非 git 目录退出 2

**Verification:**
- [x] Tests pass: `node --test test/scripts/floor-guard.test.ts`
- [x] Lint/typecheck pass: `npx tsc --noEmit && npx oxlint --type-aware scripts/floor-guard.ts test/scripts/floor-guard.test.ts`

**Dependencies:** Task 5

**Files likely touched:**
- `scripts/floor-guard.ts`
- `test/scripts/floor-guard.test.ts`

**Estimated scope:** Small (2 files)

---

## Task 7: 实现跨平台 `scripts/check-coverage.ts` 与单元测试

**Description:** 编写 `scripts/check-coverage.ts`（Node TS、无 `.sh`），解析 Node 原生 `--experimental-test-coverage --test-reporter=lcov` 输出的 `.coverage/lcov.info`：
1. `--min <pct>`：与 `git diff`（默认暂存区/工作区，支持 `--base <ref>`）的新增可执行行求交集，低于阈值（默认 70%）时打印未覆盖行并退出 1；无新增可执行行时退出 0。
2. `--ratchet`：从 `CONSTRAINTS.md` 解析整体行覆盖率棘轮基线（92.91%）与容差（0.5%），整体行覆盖率低于 `基线 - 0.5%` 时退出 1。
3. 缺少或空的 `lcov.info` 一律退出非 0，防止空扫假绿。配套编写 `test/scripts/check-coverage.test.ts`。

**Acceptance criteria:**
- [x] 正确解析 Node 原生 lcov 输出（兼容 POSIX 与 Windows 路径分隔符）
- [x] 覆盖变更行交集计算、低于/等于/高于 70% 阈值、棘轮容差边界、缺失或空 lcov 报错等全部场景
- [x] 入口使用 `if (import.meta.main)` 且不调用 `process.exit()`

**Verification:**
- [x] Tests pass: `node --test test/scripts/check-coverage.test.ts`
- [x] Lint/typecheck pass: `npx tsc --noEmit && npx oxlint --type-aware scripts/check-coverage.ts test/scripts/check-coverage.test.ts`

**Dependencies:** Task 5

**Files likely touched:**
- `scripts/check-coverage.ts`
- `test/scripts/check-coverage.test.ts`

**Estimated scope:** Small (2 files)

---

## Checkpoint B: After Tasks 5–7
- [x] `npx tsc --noEmit && npx oxlint --type-aware && npx oxfmt --check && npx knip` 全部通过
- [x] `node --test test/scripts/floor-guard.test.ts test/scripts/check-coverage.test.ts` 全部通过

---

## Task 8: 编写 `CONSTRAINTS.md`、`docs/rules/coding-standards.md` 并执行 `rulesync` 同步

**Description:** 在仓库根目录编写 `CONSTRAINTS.md`（包含 Floor 底线、带确切命令与运行阶段的量化检查表、92.91% 整体行覆盖率棘轮表与方向、E1/E2 临时例外表及负责人和 `2026-12-31` 到期日）；编写单一精简规范文档 `docs/rules/coding-standards.md`（覆盖目录分层、`#/` 路径、多 CLI 能力单一真源、Zod 边界校验、测试环境隔离、禁止绕过检查）；更新 `.rulesync/rules/project.md` 作为项目上下文总入口并指向上述两份文档，运行 `rulesync generate` 生成并同步各 CLI 规则文件。

**Acceptance criteria:**
- [x] `CONSTRAINTS.md` 中每条带数字的规则都有可执行检查命令和 stated reason
- [x] `CONSTRAINTS.md` 仅包含 E1、E2 两条临时例外，均注明负责人与 `2026-12-31` 到期日
- [x] `docs/rules/coding-standards.md` 聚焦精简，覆盖目录结构、`#/`、多 CLI 契约、Zod 边界与测试隔离
- [x] `rulesync generate` 成功执行，生成的 `CLAUDE.md`、`AGENTS.md`、`.cursor/rules/`、`.agents/rules/` 均指向 `CONSTRAINTS.md`

**Verification:**
- [x] Command succeeds: `rulesync generate && rulesync generate --check`
- [x] Manual check: 检查生成的 `CLAUDE.md` 与 `AGENTS.md` 包含 `CONSTRAINTS.md` 与 `coding-standards.md` 指针

**Dependencies:** Checkpoint B

**Files likely touched:**
- `CONSTRAINTS.md`
- `docs/rules/coding-standards.md`
- `.rulesync/rules/project.md`
- `rulesync generate` 生成的规则文件（`CLAUDE.md`、`AGENTS.md`、`.cursor/rules/`、`.agents/rules/`）

**Estimated scope:** Medium (4+ files)

---

## Task 9: 接入 `package.json` 三档 scripts、`.githooks/pre-commit` 与 CI workflow

**Description:** 在 `package.json` 的 `scripts` 中接入 `lint`、`format`、`format:check`、`knip`、`test:coverage`、`check:fast`、`check:task`、`check:full`；新增跨平台薄入口 `.githooks/pre-commit`（调用 `npm run check:fast`）；更新 `.github/workflows/ci.yml`：新增 `quality` job（`tsc`、`oxlint --type-aware`、`oxfmt --check`、`knip`、`floor-guard --base`、下载固定版本开源 `gitleaks` 二进制跑 `--redact`）、新增 `osv-scanner` job（官方免费 `google/osv-scanner-action`）、在 Ubuntu 测试 job 中跑 `test:coverage` 与 `check-coverage.ts --min 70 --ratchet --base`，并把新 job 加入 `ci-ok` 的 `needs`。保持 `dist-floor`（Node 20.17）与 `pack` 不受影响。

**Acceptance criteria:**
- [x] `npm run check:fast` 退出 0 且耗时 ≤ 10 秒
- [x] `.githooks/pre-commit` 具备可执行权限，调用 `npm run check:fast`
- [x] `.github/workflows/ci.yml` 合法且 `ci-ok` 依赖所有必过 job；`gitleaks` 不依赖付费 Action，`osv-scanner` 使用官方免费 `google/osv-scanner-action`
- [x] `npm pack --dry-run --json` 仅包含 `dist/`（含 `dist/package.json`）、`README.md`、`LICENSE`、`package.json`，不泄露 `src/`、`test/`、`scripts/`、`docs/`、`skills/`

**Verification:**
- [x] Fast gate passes: `npm run check:fast`
- [x] Build & pack pass: `npm run build && npm pack --dry-run --json`
- [x] Format check passes: `npm run format:check && npm run knip`

**Dependencies:** Task 8

**Files likely touched:**
- `package.json`
- `.githooks/pre-commit`
- `.github/workflows/ci.yml`

**Estimated scope:** Small (3 files)

---

## Task 10: 全套门禁正/负向端到端实测验收与收尾

**Description:** 按 `constraint-driven-development` Step 4 要求，对每一条强制门禁执行“故意注入违规 → 确认命令退出非 0 → 恢复干净对照 → 确认退出 0”的真实实测，运行一次完整的 `test:coverage`（使用隔离的临时 `BATON_HOME` 排除宿主机已知未隔离用例干扰，同时如实记录未隔离时的现状）+ `check-coverage.ts --min 70 --ratchet`，确认整体覆盖率符合棘轮。全部通过后将 `SPEC-engineering-standards.md` 的 `Status` 更新为 `implemented`。

**Acceptance criteria:**
- [x] `oxlint` 负向验证通过：注入 `any` / 悬空 Promise / `../` 导入 / 跨层直连 adapter 均退出非 0，恢复后退出 0
- [x] `oxfmt` 负向验证通过：打乱格式 `--check` 退出非 0，恢复后退出 0
- [x] `knip` 负向验证通过：新增未用导出退出非 0，恢复后退出 0
- [x] `floor-guard` 负向验证通过：新增 `oxlint-disable` / `.skip` / 调低 `CONSTRAINTS.md` 阈值 / 非 `kebab-case` 文件名均退出非 0，恢复后退出 0
- [x] `check-coverage` 负向验证通过：缺 lcov / 变更行 < 70% / 整体低于棘轮均退出非 0，干净对照退出 0
- [x] `gitleaks` 与 `osv-scanner` 干净对照退出 0
- [x] `SPEC-engineering-standards.md` 更新为 `Status: implemented`

**Verification:**
- [x] Full local verification: `npm run check:fast && npm run knip && osv-scanner scan source -r . && npm run build`
- [x] Coverage verification: 隔离 `BATON_HOME` 运行 `npm run test:coverage && node scripts/check-coverage.ts --min 70 --ratchet`
- [x] Clean git status check: 无任何测试注入残留或临时文件

**Dependencies:** Task 9

**Files likely touched:**
- `SPEC-engineering-standards.md`
- `tasks/todo.md`（勾选验收记录）

**Estimated scope:** Small (verification & status update)

---

## Checkpoint C: Complete
- [x] `SPEC-engineering-standards.md` 7 条 Success Criteria 全部勾选通过
- [x] 无临时文件残留，门禁实测证据齐全
- [x] Ready for user review
