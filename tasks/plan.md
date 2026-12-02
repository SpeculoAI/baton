# Implementation Plan: AI 工程规范、目录分层与质量门禁体系

Source spec: `SPEC-engineering-standards.md`
Task list: `tasks/todo.md`

## Overview

为 `@speculoai/baton` 落地一套跨平台、毫秒级静态反馈的工程规范与目录体系：通过 Node 原生 Subpath Imports（`#/`）与 `dist/package.json` 解决单包 `npm` 开发与发布双路径解析；按职责把 `src/` 与 `test/` 拆分为单目录 ≤ 7 业务文件的分层结构；用 `oxlint`（含 `oxlint-tsgolint` 类型感知）+ `oxfmt` + `knip` 替代重型 ESLint/Prettier/dependency-cruiser 组合；配 2 个极简跨平台 TS 门禁脚本（`scripts/floor-guard.ts`、`scripts/check-coverage.ts`）与 `gitleaks` / `osv-scanner`；最后落盘 `CONSTRAINTS.md`、`docs/rules/coding-standards.md`、同步 `rulesync` 并接入 GitHub Actions CI，对每条强制门禁做正/负向实测验收。

## Architecture Decisions

- **构建产物自带 `dist/package.json` 解析 `#/*`**：根 `package.json` 声明 `"imports": { "#/*": "./src/*.ts", "#test/*": "./test/*.ts", "#scripts/*": "./scripts/*.ts" }`，构建步骤新增 `scripts/emit-dist-pkg.ts` 输出 `dist/package.json`（`{ "type": "module", "imports": { "#/*": "./*.js" } }`）。因为 `npm` 不支持 `publishConfig.imports`，且 CI 的 Node 20.17 `dist-floor` 直接跑 `node dist/cli.js`，此方案零构建插件、三平台与 `npm pack` 原生兼容。
- **版本号读取统一收口到 `src/shared/version.ts`**：避免 `install.ts`、`report.ts` 迁入子目录后硬编码 `../package.json` 失效；`src/mcp.ts` 保留可注入 `packageJsonPath` 测试参数。
- **分层边界由 `oxlint.config.ts` 原生承担，依赖与死代码由 `knip` 承担**：用 `oxlint` 的 `import/no-cycle` + `overrides` + `no-restricted-imports` 强制单向分层并禁用 `../`，无需额外引入 `dependency-cruiser`；用 `knip` 统一拦截幽灵依赖、冗余依赖和 AI 产生的未使用导出/死代码。
- **仅 2 个跨平台 TS 门禁脚本，无 `.sh`**：`scripts/floor-guard.ts` 只兜底静态工具覆盖不到的 diff 行为（压制注释、`.skip`/`.only`、删测试、改弱 `CONSTRAINTS.md`、新增/改名非 `kebab-case` 文件）；`scripts/check-coverage.ts` 读取 Node 原生 `--experimental-test-coverage --test-reporter=lcov` 生成的 `.coverage/lcov.info` 校验变更行 ≥ 70% 与整体棘轮 ≥ 92.91%（容差 0.5%）。
- **CI 安全扫描零费用策略**：`osv-scanner` 使用官方免费 `google/osv-scanner-action`（Apache 2.0）；`gitleaks` 在 Ubuntu job 中下载固定版本开源 MIT 二进制运行 `gitleaks dir . --redact --no-banner`，避开 `gitleaks/gitleaks-action` 对组织仓库的收费限制。
- **存量例外最小化且带到期日**：仅在 `oxlint.config.ts` 留 2 条带注释临时 `overrides` 并登记在 `CONSTRAINTS.md`（到期 `2026-12-31`）：E1（4 个 adapter 存量 9 处 `any`）与 E2（`src/core/tasks.ts → #/adapters/cursor`）；不建 `.lint-debt.json` 债务系统。

## Dependency Graph

```text
T1 路径与构建基础设施（imports、emit-dist-pkg、version、.gitignore）
 └── T2 底层搬迁（shared/ + adapters/ + 对应测试）
      └── T3 中层搬迁（git/ + rules/ + 对应测试）
           └── T4 上层搬迁（core/ + install/ + test/cli/ + 入口收口）
                │
                ▼  [Checkpoint A: 目录分层 + #/ + dist 构建全通]
                ├── T5 静态工具配置与全量格式化（oxlint、oxfmt、knip、gitleaks/osv 配置）
                ├── T6 门禁脚本 1：scripts/floor-guard.ts + 单测
                └── T7 门禁脚本 2：scripts/check-coverage.ts + 单测
                     │
                     ▼  [Checkpoint B: 全部静态检查与脚本单测绿灯]
                     └── T8 规范文档与 rulesync 同步（CONSTRAINTS.md、coding-standards.md、project.md）
                          └── T9 接入 npm scripts、.githooks/pre-commit 与 CI workflow
                               └── T10 全套门禁正/负向端到端验收 + Spec 标记 implemented
                                    ▼  [Checkpoint C: Complete]
```

## Parallelization Opportunities

- **必须串行**：T1 → T2 → T3 → T4（文件搬迁与 import 路径存在强依赖，逐层迁移保证每步可编译可测试）；T8 → T9 → T10（CI 与脚本依赖文档基线和最终命令）。
- **可并行**：通过 Checkpoint A 后，T6（`floor-guard.ts`）与 T7（`check-coverage.ts`）相互独立，可在 T5 完成后并行开发（或 T5 完成后与 T6/T7 依次快速落地）。

## Task List

### Phase 1: 路径基础设施与分层目录迁移
- [x] Task 1: 配置 `#/` subpath imports、`scripts/emit-dist-pkg.ts` 与 `src/shared/version.ts`
- [x] Task 2: 迁入 `src/shared/` 与 `src/adapters/` 及镜像测试，切 `#/` 导入
- [x] Task 3: 迁入 `src/git/` 与 `src/rules/` 及镜像测试，切 `#/` 导入
- [x] Task 4: 迁入 `src/core/`、`src/install/` 与 `test/cli/`，收口全部 `#/` 导入

### Checkpoint A（Task 1–4 之后）
- [x] `npm run typecheck`、`npm run build` 通过，生成 `dist/cli.js` 与 `dist/package.json`
- [x] `node dist/cli.js version`、`node dist/cli.js agents`、`node --test test/cli/dist.test.ts` 通过
- [x] `src/` 与 `test/` 全部目录 ≤ 7 个同级业务文件（测试夹具目录除外），业务与测试 import 中零 `../`

### Phase 2: 现代静态检查工具链与跨平台门禁脚本
- [x] Task 5: 配置 `oxlint.config.ts`、`.oxfmtrc.json`、`knip.json`、`.gitleaks.toml`、`osv-scanner.toml` 并全量 `oxfmt` 格式化
- [x] Task 6: 实现 `scripts/floor-guard.ts` 与 `test/scripts/floor-guard.test.ts`
- [x] Task 7: 实现 `scripts/check-coverage.ts` 与 `test/scripts/check-coverage.test.ts`

### Checkpoint B（Task 5–7 之后）
- [x] `npx tsc --noEmit`、`npx oxlint --type-aware`、`npx oxfmt --check`、`npx knip` 全量退出 0
- [x] `node --test test/scripts/floor-guard.test.ts test/scripts/check-coverage.test.ts` 全部通过

### Phase 3: 规范文档、多 CLI 同步、Hook 与 CI 集成
- [x] Task 8: 编写 `CONSTRAINTS.md`、`docs/rules/coding-standards.md`，更新 `.rulesync/rules/project.md` 并执行 `rulesync generate`
- [x] Task 9: 接线 `package.json` 三档 scripts、`.githooks/pre-commit` 与 `.github/workflows/ci.yml`
- [x] Task 10: 全套门禁正/负向端到端实测验收，并更新 Spec 状态为 `implemented`

### Checkpoint C: Complete
- [x] `SPEC-engineering-standards.md` 7 条 Success Criteria 全部满足
- [x] `npm run check:fast` ≤ 10s、`npm run knip`、`osv-scanner`、`npm pack` 打包检查全部通过
- [x] 每条强制门禁均有“故意违规失败 + 干净对照通过”的实测证据

## Risks and Mitigations

| 风险 | 影响 | 应对 |
|---|---|---|
| `test/core/lifecycle.test.ts` 复制 `src/` 到临时目录后找不到 `package.json` 的 `imports` 映射 | 中：该用例报 `ERR_PACKAGE_IMPORT_NOT_DEFINED` | Task 4 中同步复制根 `package.json` 到临时 `s.home/package.json`，并立即运行该用例验证 |
| `src/core/tasks.ts` 启动 `_supervise` 时相对 `import.meta.dirname` 找错 `cli` 路径 | 高：所有后台任务无法启动 | Task 4 显式改为 `path.resolve(import.meta.dirname, "..", ...)`，通过 `test/cli/dist.test.ts` 和 `test/core/lifecycle.test.ts` 验证 |
| `oxlint-tsgolint` 或 `knip` 对 Node 24 / TS 7.0 `allowImportingTsExtensions` + `#/*` 解析出现误报 | 中：静态检查误拦 | Task 5 先在真代码上跑通 `oxlint --type-aware` 和 `knip`，如有配置适配当场调准，不绕过规则 |
| 全量 `oxfmt` 格式化导致 `test/` 里的字面量多行字符串快照受影响 | 低 | Task 5 跑完 `oxfmt` 后立即跑测试验证无字符串语义变化 |
| 现存 `test/install/install.test.ts:215` 依赖宿主机 `~/.baton/installed.json` 失败 | 低：本机测试出现 1 条已知失败 | 按 Spec Out of Scope 不顺手改业务测试；测试验收时使用隔离的临时 `BATON_HOME` 验证干净基线，并如实汇报 |
| CI 中 `gitleaks` 二进制下载遇到网络/版本变更 | 低 | 固定版本号并校验 tarball 解压成功；若拉取失败直接让 CI 失败（不静默放行） |
