# Spec: 续轮启动失败恢复、模型记录与启动错误分类 — V1

Status: implemented
Issue: [#116](https://github.com/SpeculoAI/baton/issues/116)

## Objective

解决 `baton reply` 续轮在 worker 尚未开展任何工作前就失败（如 Codex 报模型不支持/元数据缺失等启动错误）时，原会话被误标成不可续的终态 `failed`、事后无法追踪每轮实际生效模型、且编排方无法区分启动错误类别与下一步动作的问题。

**用户**：通过 Baton CLI 或 MCP 编排子任务的宿主 agent，以及排查问题的人。

## Tech Stack

- Node.js `>=20.17`（原生执行 TypeScript + `node:test`）
- TypeScript `^7.0.2`
- `@modelcontextprotocol/sdk` `^1.20.2`、`cross-spawn` `^7.0.6`、`picomatch` `^4.0.7`
- 不新增任何第三方运行时依赖

## Commands

- Typecheck: `npm run typecheck`
- Build: `npm run build`
- Full test suite: `npm test`
- Focused test: `node --test test/lifecycle.test.ts test/model-start.test.ts test/report.test.ts test/mcp.test.ts test/help.test.ts`

## Project Structure

- `src/types.ts` — 共享类型（`FailureReason`、`ModelSource`、`TaskMeta`、`Turn`、`Adapter`）
- `src/supervisor.ts` — 子进程监督、错误分类、模型采集、写盘 `meta.json` / `turns/<n>.json`
- `src/tasks.ts` — `reply()` 可续状态判断与 `--model` 覆盖逻辑、`finished()` 视图组装
- `src/adapters/*.ts` — 各 CLI 适配器（`modelFrom()` 提取流内模型、Codex `config.toml` 默认模型读取、模型不可用错误模式）
- `src/cli.ts` / `src/usage.ts` / `src/mcp.ts` — CLI `reply --model` 与 MCP `task_reply.model` 参数及帮助文本
- `src/report.ts` — `baton report` 输出 `failure_reason`、请求模型及每轮生效模型
- `test/*.test.ts` — 单元与集成测试

## Key Design Decisions

### D1. 保持 `status: "failed"`，扩展 `failure_reason` 与 `hint` 标记可续启动失败

不修改现有 `TaskStatus` 枚举，也不回退 `meta.status` 到上一轮状态（避免 `baton wait` 把失败续轮误报成 `success`）。沿用 `#112` 的 `failure_reason` 机制：

- 新增类型：
  ```ts
  export type FailureReason = "supervisor_exit" | "model_unavailable" | "pre_work_failed";
  ```
- `TaskMeta` 字段：
  - `failure_reason?: FailureReason`
  - `hint?: string`（给编排方的简短建议动作，非终态/重启新轮时清除）
- **错误分类优先级**（`src/supervisor.ts`，仅在 `code !== 0` 且未 `stopped` 时生效）：
  1. `quota_exceeded`（既有）：`meta.hint = "Quota or rate limit reached; retry with reply after quota resets, or switch target."`
  2. `not_authenticated`（既有）：`meta.hint = "CLI is not authenticated; log in to <target>, then resume with reply."`
  3. `model_unavailable`（新增）：当 `terminalError` 或 `raw` 命中模型不可用模式（大小写不敏感），设置：
     - `final = "failed"`
     - `meta.failure_reason = "model_unavailable"`
     - `meta.hint = "Model unavailable; retry with reply --model <id> (or --model \"\" for CLI default), or switch target."`
     - 匹配模式覆盖：
       - Codex：`model.*not supported`、`not supported when using codex`、`model metadata for .* not found`
       - Cursor：`cannot use this model`
       - 通用：`unknown model`、`unsupported model`、`invalid model`、`model .* not found`、`no such model`
       - **注意优先级**：额度与鉴权判定在 `model_unavailable` 之前，避免同时含额度提示时误判。
  4. `pre_work_failed`（新增）：当 `final === "failed"` 且尚未设置 `failure_reason`，且同时满足：
     - `meta.turn > 1 && meta.session_id !== null`（续轮且已有可续会话；首轮无上下文成果，保持普通不可续 `failed`）
     - `turn.activity.tool_calls === 0`（本轮未发起任何工具调用）
     - 无 git 改动：`!before || !after || (before.head === after.head && (turn.git_changes?.files_changed ?? 0) === 0)`
     则设置：
     - `meta.failure_reason = "pre_work_failed"`
     - `meta.hint = "Turn failed before making tool calls or file changes; the previous session is still intact and can be resumed with reply."`
- **`reply()` 可续条件**（`src/tasks.ts`）：
  - 允许 `meta.status === "failed"` 且 `meta.failure_reason` 属于 `["supervisor_exit", "model_unavailable", "pre_work_failed"]`（前提仍是 `meta.session_id` 非空）。
  - 每次 `reply()` 启动新轮时删除上一轮的 `failure_reason` 和 `hint`。
  - 同步更新 `src/usage.ts`（`reply` help notes）与 `src/mcp.ts`（`task_reply` description）。

### D2. 为 `reply` 与 `task_reply` 增加 `--model` / `model` 覆盖

闭环“换模型后继续原会话”：

- CLI：`baton reply <task_id> ... [--model <id>]`
- MCP：`task_reply` 增加可选参数 `model: z.string().optional()`
- 语义（与 `reply --check` 一致）：
  - `options?.model === undefined`：保持当前 `meta.model` 与 `meta.model_argv` 不变。
  - `options.model.trim()` 非空：
    - 复用与 `start()` 一致的 target 校验（仅 `cursor`/`codex`/`claude`/`kimi` 支持，其余抛错）。
    - `cursor` 经 `resolveCursorModelArg(model, meta.reasoning_effort ?? null)` 校验。
    - 更新 `next.model` 和 `next.model_argv`。
  - `options.model.trim() === ""`（显式传空字符串）：清除 `next.model` 和 `next.model_argv`，回退到目标 CLI 默认配置。

### D3. 每轮记录实际生效模型并在 `baton report` 输出

- 类型扩展：
  ```ts
  export type ModelSource = "stream" | "arg" | "config";
  ```
- `Turn`（`turns/<n>.json`）新增可选字段：
  - `model?: string`
  - `model_source?: ModelSource`
  - **字段隔离**：`meta.model` 保持既有语义（用户通过 `--model` 请求的值，未传时省略）；`TaskView`（`finished()`）**不**用 `turn.model` 覆盖 `meta.model`，而是透出 `effective_model?: string` 与 `effective_model_source?: ModelSource`（仅当本轮有值时写入）。
- 提取优先级（`src/supervisor.ts` 每轮结束写 `turns/<n>.json` 时确定）：
  1. `stream`：`Adapter.modelFrom?(line: string): string | null`
     - `claude`：读取 `system`（`subtype: "init"`）的 `model` 字段，以及 `assistant` 事件的 `message.model` 字段（以流中最后出现的非空字符串为准）。
     - `cursor`：读取 `system`（`subtype: "init"`）的 `model` 字段。
     - `codex` / `agy` / `kimi`：当前 JSON 流不提供模型字段，未命中则回落到下一级。
  2. `arg`：若本轮实际向 CLI 传入了 `spec.modelArg`，记为 `{ model: spec.modelArg, model_source: "arg" }`。
  3. `config`：仅对 `codex`，当上述两级均为空时，读取 `${process.env.CODEX_HOME || path.join(os.homedir(), ".codex")}/config.toml` 的顶层 `model = "..."`（跳过 `[table]` 之后的区块、忽略注释行与单双引号包裹，文件不存在或无法解析时静默返回 `null`）。
- `baton report`（`src/report.ts`）：
  - 在 `### Task (redacted)` 中补充（存在时才输出，均经过 `sanitize`）：
    - `failure_reason`: `meta.failure_reason`
    - `requested_model`: `meta.model`
    - `turn_models`: 按轮次列出 `t1: <model> (<source>), t2: <model> (<source>)`（从 `turns/1..meta.turn.json` 读取，某轮无值则跳过该轮；全部无值则省略整行）。

## Code Style

沿用仓库简洁直白的 TypeScript 风格（ESM `.ts` 显式扩展名、无多余抽象层、纯函数可单测）：

```ts
const RECOVERABLE_FAILURES = new Set<FailureReason>([
  "supervisor_exit",
  "model_unavailable",
  "pre_work_failed",
]);

function canResume(meta: TaskMeta): boolean {
  if (meta.status === "failed") {
    return Boolean(meta.failure_reason && RECOVERABLE_FAILURES.has(meta.failure_reason));
  }
  return RESUMABLE_STATUSES.includes(meta.status);
}
```

## Testing Strategy

使用 `node:test` + `node:assert/strict`，优先通过现有 `test/fake-cli/*` 与真实 fixtures 做端到端测试，不滥用 mock：

- 单元测试：
  - `model_unavailable` 模式识别与优先级（quota > auth > model_unavailable > pre_work_failed）。
  - `claude` / `cursor` 的 `modelFrom()` 解析真实 fixtures。
  - Codex `config.toml` 顶层 `model` 解析（单/双引号、注释、忽略 `[profiles.*]` 等 table 下同名键、文件缺失）。
- 集成测试：
  - 续轮启动即报 Codex 模型不支持（0 tool calls、0 git changes）→ `status: "failed"`, `failure_reason: "model_unavailable"`, 带 `hint` → `reply --model <new>` 成功续跑并更新 `meta.model` / `turns/3.json`。
  - 续轮启动前报非已知类型的普通错误（0 tool calls、0 git changes）→ `failure_reason: "pre_work_failed"` → 可 `reply` 续跑；若已执行过工具调用或改动文件才失败 → 无 `failure_reason` → 拒绝 `reply`。
  - 首轮无 `session_id` 启动即失败 → 即使 0 tool calls 也不可 `reply`。
  - `reply --model ""` 清除模型覆盖；对不支持 `--model` 的 target（如 `agy`）`reply --model` 报错。
  - `baton report <task_id>` 包含 `failure_reason`、`requested_model`、`turn_models`。
  - CLI `--help` 与 MCP `task_reply` 契约测试（`test/help.test.ts`、`test/mcp.test.ts`）。

## Boundaries

- **Always**: 保持 `npm test` 与 `npm run build` 全部通过；不破坏既有 `meta.json` / `turns/<n>.json` 向下兼容；脱敏所有输出到 `report` 的文本。
- **Ask first**: 修改现有 `TaskStatus` 枚举、引入第三方依赖（如 TOML 解析库）、修改对外 JSON 字段的既有含义。
- **Never**: 提交密钥或用户本机真实配置路径；修改 `TaskMeta.model` 语义；在未经确认的情况下自动重试或静默切换模型。

## Success Criteria

1. 复现 `#116` 场景（第 1 轮成功，第 2 轮启动即报 `The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.`，0 tool calls、0 git changes）：第 2 轮结束为 `status: "failed"`、`failure_reason: "model_unavailable"` 且带 `hint`，随后可用 `baton reply <id> --model <other>`（或 MCP `task_reply`）无缝续跑第 3 轮。
2. 续轮在 0 次工具调用且无 git 改动前因其他错误失败时，标记 `failure_reason: "pre_work_failed"` 并允许 `reply`；若本轮已有工具调用或改动文件，仍为不可续的 `failed`。
3. `quota_exceeded`、`not_authenticated`、`model_unavailable`、`pre_work_failed` 均带有明确的 `hint`。
4. `turns/<n>.json` 按 `stream > arg > config` 记录 `model` 与 `model_source`，且不污染 `meta.model`；`baton report <id>` 输出各轮模型信息与 `failure_reason`。
5. `npm test`、`npm run typecheck`、`npm run build` 全量通过，无回归。

## Out of Scope (Deferred)

- 解析 Kimi / AGY / Claude / Cursor 的本地配置文件（`config.toml` / `settings.json`）推断默认模型 — 各家配置路径和格式易变，Claude/Cursor 已从流中直接获取，Codex 是本次唯一痛点。
- Codex `config.toml` 的完整 TOML profile/环境变量合并解析 — 本次仅解析顶层 `model` 键，够用且零依赖。
- 失败后自动重试或自动降级切换模型 — 策略决策应留给宿主编排方。
- 将 `model_unavailable` 提升为独立顶层 `TaskStatus` — 避免打断现有消费 `status` 枚举的调用方。

## Open Questions

无阻塞性问题；以下两处默认约定请确认是否符合预期：
1. `TaskView`（`status`/`wait` 返回值）用 `effective_model` / `effective_model_source` 透出最新轮模型（避免覆盖 `meta.model`），而 `turns/<n>.json` 用 `model` / `model_source`；是否接受该字段命名？
2. `hint` 与 `failure_reason` 是否一并写入 `turns/<n>.json`（当前 `Turn` 里已有 `status`、`summary`，加 `failure_reason` 便于逐轮追溯），还是仅保留在 `meta.json`？
