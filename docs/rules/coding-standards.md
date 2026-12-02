# Baton 工程与 AI 编码规范

适用对象：在本仓库编写代码的所有 AI Agent 与维护者。硬性阈值与自动化检查命令以根目录 [CONSTRAINTS.md](../../CONSTRAINTS.md) 为单一真源，本文档只记录编译器无法完全表达的目录、路径与架构红线。

## 1. 目录分层与命名

- **命名**：`src/`、`scripts/`、`test/` 下的文件与目录名统一使用 `kebab-case`（如 `rulesync-channel.ts`、`floor-guard.test.ts`），由 `scripts/floor-guard.ts` 检查。
- **单目录上限**：每个业务目录最多放 **7 个**同级业务文件；超出时按核心职责拆分子目录，禁止把无关模块堆进 `utils/` 或平铺在 `src/` 根。
- **测试镜像**：`test/` 严格镜像 `src/` 目录结构（`src/core/store.ts` → `test/core/store.test.ts`）。
- **分层结构与单向依赖**（由 `oxlint.config.ts` 强制拦截）：

```text
src/
  cli.ts, mcp.ts, types.ts  # 入口与纯类型叶节点（保持 dist/cli.js 入口路径）
  shared/                   # 无业务依赖底层工具（process, redact, version）
  adapters/                 # 各 CLI 适配器（index, common, agy, claude, codex, cursor, kimi）
  git/                      # Git、Worktree、Scope、代码片段
  rules/                    # Rules 发现与 Rulesync 集成
  core/                     # 任务编排、监督、持久化、指标与事件流
  install/                  # 插件/渠道安装、交互 UI、帮助文本与诊断报告
scripts/                    # 跨平台 TS 维护与门禁脚本（无 .sh）
```

依赖方向严格单向无环：`shared/` → `types.ts` → `adapters/`・`git/`・`rules/` → `core/` → `install/`・`cli.ts`・`mcp.ts`。

## 2. 引用路径（Subpath Imports `#src/`）

- 跨目录引用一律使用无后缀 `#src/`（源码）、`#test/`（测试）、`#scripts/`（脚本）别名（如 `import { getAdapter } from "#src/adapters/index"`、`import { sandbox } from "#test/helpers"`），**禁止 `../` 相对导入**（`oxlint` 拦截）。之所以用 `#src/` 而非 `#/`，是因为 Node 20.17 拒绝以 `#/` 开头的内部 subpath imports。
- 同目录文件可使用 `./<name>.ts`（由 `tsconfig.build.json` 的 `rewriteRelativeImportExtensions` 转为 `.js`）。
- 根 `package.json` 映射 `#src/*` → `./src/*.ts`；`npm run build` 通过 `scripts/emit-dist-pkg.ts` 写出 `dist/package.json` 映射 `#src/*` → `./*.js`，保证本地运行、Node 20.17 与 npm 全局安装原生一致。

## 3. 架构红线（面向后续演进）

1. **多 CLI 能力单一真源**：
   - `Adapter.capabilities`（`AdapterCapabilities`）对每个已注册 CLI 必填。`model`、`effort`、`readonly`、`usage`、`modelDiscovery`、`rules` 必须显式表态（`supported`、`degraded` 或 `unsupported`）。
   - 禁止在 `src/core/`、`src/cli.ts`、`src/mcp.ts` 用 `ADAPTER_IDS` 中的目标字面量做 `===` / `!==` / `==` / `!=` 或 `switch` 分支。Oxlint 规则 `baton/no-per-target-branch`（`scripts/oxlint-baton-plugin.ts`，禁用集合来自 `ADAPTER_IDS`）只在这三处报错。禁止直接 import 具体 `src/adapters/<cli>.ts`（统一走 `#src/adapters/index` 或 `#src/adapters/common`）。
2. **输入与持久化边界统一用 Zod**：
   - CLI 与 MCP 的命令入参走 `src/core/command-schemas.ts`：共享字段 schema 加上各命令 schema，经 `parseCommandInput` 得到单行错误（不抛原始 Zod JSON）。
   - 配置文件（`.baton.json`、`installed.json`）与持久化 JSON（`meta.json`、`turns/*.json`）同样用 `zod` 校验，并由 `z.infer` 推导类型。
   - 禁止在边界处裸写 `JSON.parse(...) as T` 或对 `parseArgs` 结果裸做 `as` 强转；上游 CLI 流式输出解析（`parseLine`）因上游格式易变，使用 `unknown` 与类型守卫。
3. **跨平台与无幽灵依赖**：
   - 脚本全部使用跨平台 TypeScript（`node scripts/*.ts`），禁止新增 `.sh` 依赖；CLI 入口与脚本禁止 `process.exit()`，统一设置 `process.exitCode`。
   - 代码中 import 的第三方包必须在 `package.json` 显式声明（由 `knip` 拦截幽灵依赖与未使用导出）。

## 4. 测试与验证纪律

- **环境隔离**：所有测试必须隔离 `BATON_HOME`、`cwd` 和相关环境变量，不得读写或依赖宿主机 `~/.baton`。
- **三档自检**：
  - 每次修改后：`npm run check:fast`（≤ 10 秒）
  - 任务交付前：`npm run check:task`（≤ 90 秒）
  - CI 合并前：`npm run check:full`
- **不绕过检查**：严禁为过检添加压制注释、跳过测试、弱化断言或改弱 `CONSTRAINTS.md`。确需新增例外或改依赖，先停下来说明原因并征得用户同意。

## 5. Spec 收尾

Spec 完成后、最终 PR 合并前，删除进行中的 `SPEC-*.md` 和 `tasks/*`。git 历史会保留它们。
