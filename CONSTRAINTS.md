# Constraints

Last reviewed: 2026-12-01 by @maintainer

修改本文件已有规则、调低阈值或新增例外前必须经用户明确同意；不得为让某次改动通过而削弱本文件。

## Floor（底线，始终强制）

由 `scripts/floor-guard.ts` 校验差量（本地扫描工作区与暂存区，CI 对比基线）；行尾 `// allow: <理由>` 仅在用户明确同意后可用。

- 不新增检查压制注释：`@ts-ignore`、`@ts-expect-error`、`@ts-nocheck`、`oxlint-disable`、`eslint-disable`、`biome-ignore`、`v8 ignore`、`c8 ignore`、`istanbul ignore`、`gitleaks:allow`
- 不新增危险类型强转：`as any`、`<any>`、`as unknown as`
- 不新增跳过或独占测试：`.skip`、`.only`、`.todo`、`.skipIf`、`xit(`、`xdescribe(`
- 不新增空 `catch {}` 或未实现桩（`throw new Error("Not implemented")` 等）
- 不删除测试文件或将其改名为非测试文件（除非对应功能整体移除并获用户同意）
- 新增或改名的 `src/`、`scripts/`、`test/` 代码文件及目录必须使用 `kebab-case`
- 本文件不被削弱：不删规则、不降下限、不升上限、不私自新增例外
- 不使用 `git commit --no-verify`

## 量化检查与门禁

| 维度 | 规则 | 检查命令 | 运行阶段 | 设定理由 |
|---|---|---|---|---|
| 类型检查 | 零 TypeScript 报错（`strict`、`erasableSyntaxOnly`） | `npm run typecheck` | 每次编辑、pre-commit、CI | 编译期捕获类型与契约失配 |
| Lint 与架构边界 | 零 Oxlint 错误（`--type-aware`，含禁 `any`、Promise 安全、禁循环依赖、禁 `../`、分层单向边界、禁默认导出、入口/脚本禁 `process.exit`） | `npm run lint` | 每次编辑、pre-commit、CI | 亚秒级全量静态与架构护栏，防止跨层直连具体 adapter |
| 代码格式 | 全仓库符合 `.oxfmtrc.json`（`printWidth: 100`） | `npm run format:check` | 每次编辑、pre-commit、CI | 消除风格漂移，无需 diff 过滤脚本 |
| 底线防绕过与命名 | 零底线违规与非 `kebab-case` 路径 | `node scripts/floor-guard.ts`（CI 传 `--base`） | 每次编辑、pre-commit、CI | 阻止 AI 压制检查、删测试或削弱本契约 |
| 密钥扫描（外部） | 源码零密钥泄露（强制 `--redact` 不打印原值） | `gitleaks dir . --redact --no-banner` | 每次编辑、pre-commit、CI | 外部权威规则集防凭据误提交 |
| 依赖与死代码卫生 | 零幽灵依赖、零未使用依赖/导出/孤儿文件 | `npm run knip` | 任务结束、CI | 防止漏声明依赖（如 `zod`）与 AI 预留死代码 |
| 变更行测试覆盖率 | 改动新增可执行行 ≥ 70% 被测试覆盖 | `npm run test:coverage && node scripts/check-coverage.ts --min 70` | 任务结束、CI | 与团队习惯对齐，既强迫新增逻辑带测试又容忍少量边界防御行 |
| 整体覆盖率棘轮 | 整体行覆盖率不低于下表基线（容差 0.5%） | `node scripts/check-coverage.ts --ratchet` | CI | 从现状出发只升不降，阻止整体质量缓慢滑坡 |
| 依赖漏洞（外部） | 无未登记的高危及以上依赖漏洞（OSV.dev） | `osv-scanner scan source -r .` | CI | 独立于项目自身测试的外部安全视角 |
| 发布包完整性 | `dist/` 可在 Node 20.17 独立运行且 `npm pack` 不泄露 `src/`/`test/`/`scripts/` | `npm run build && node --test test/cli/dist.test.ts` | CI | 确保 `#src/*` 子路径经 `dist/package.json` 在 Node 20.17+ 各环境正常解析 |

耗时预算：`npm run check:fast`（`pre-commit`）≤ 10 秒；`npm run check:task`（AI 交回前）≤ 90 秒；CI 不限。

## 仅度量（棘轮：只许变好）

| 指标 | 基线（2026-12-01 实测） | 方向 |
|---|---|---|
| 整体行覆盖率 | 92.35% | 不许下降（容差 0.5%，Ubuntu CI 实测基线） |

提升覆盖率时把基线数字调高即可（收紧自动放行）。

## Exceptions（临时例外，到期复核）

| ID | 规则 | 路径 | 理由 | 负责人 | 到期日 |
|---|---|---|---|---|---|
| E1 | `typescript/no-explicit-any` | `src/adapters/{agy,claude,cursor,kimi}.ts` | 存量 9 处流式 JSON 解析 `any`，留待 V2 边界校验与解析重构清零 | @maintainer | 2026-12-31 |
| E2 | `no-restricted-imports`（禁止核心层直连具体 adapter） | `src/core/tasks.ts` → `#src/adapters/cursor` | 存量 1 处 `resolveCursorModelArg`，留待 V2 Adapter 能力契约统一时迁入接口 | @maintainer | 2026-12-31 |
