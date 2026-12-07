# Spec: 统一适配器结构化错误与退出码 0 失败判定（#136）— V1

Status: implemented

## Objective

修复 #136：当 `agy`（及任意 stream-json 适配器）遇到非 429 API 错误（如 `400 FAILED_PRECONDITION`）并以退出码 0 结束时，baton 将任务误判为 `success`、`summary` 填入截断的原始事件流 JSON、且与 `baton result` 的报错状态矛盾。

本规格将结构化错误解析收归适配器层、统一 `supervisor` 的终止错误优先级，并封堵 `summary` 回退原始事件流的路径，确保：

1. 任何非 429 的 `AGY_ERROR` 或 `result.status !== "SUCCESS"` / `result.finished_reason === "error"` 都不再被标为 `success`；
2. 429 继续映射 `quota_exceeded`，其余错误映射 `failed` 并清晰透出 `short_error` 与可重试标记；
3. `status`、`wait`、`list`、`result` 对同一任务保持状态一致；
4. `summary` 在任何情况下都不再包含原始 stream-json 事件流。

## Tech Stack

- Node.js `>=20.17`（开发/CI Node 24）、TypeScript 7（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`）、ESM。
- 校验与门禁：`zod`、`oxlint --type-aware`、`oxfmt`、`knip`、Node 原生 `node --test` + `--experimental-test-coverage`。
- 不新增第三方依赖。

## Commands

- 快速门禁：`npm run check:fast`
- 任务门禁：`npm run check:task`
- 完整门禁：`npm run check:full`
- 聚焦单测：`node --test test/adapters/agy.test.ts test/core/lifecycle.test.ts`
- 构建验证：`npm run build && node --test test/cli/dist.test.ts`

## Project Structure

```text
src/types.ts                 # 扩展 error 事件可选结构化字段、Adapter 可选 parseStderrLine、TaskMeta/Turn 可选 retryable
src/adapters/agy.ts          # 实现 parseStderrLine 解析 AGY_ERROR；修正 result 错误分支优先级与 finished_reason==="error"
src/core/supervisor.ts       # 接入 adapter.parseStderrLine；统一 terminalErr 判定链；移除特判 extractStructuredQuotaError；封堵 summary 回退 stdout
src/core/tasks.ts            # reply 续跑时清除上一轮 retryable 字段（与 failure_reason / quota_resets_at 对齐）
docs/reference.md            # 补充失败状态与 retryable 字段说明（如新增字段）
docs/reference.zh-CN.md      # 同步中文文档
test/adapters/               # 新增/补充 agy parseLine 与 parseStderrLine 单元测试
test/core/lifecycle.test.ts  # 补充非 429 exit 0、429 exit 0、无回复 exit 0、status/result 一致性、reply 清理等集成测试
```

## Key Decisions

### D1 结构化错误归属适配器层

- `EventData` 中 `error` 事件扩展为：
  ```ts
  {
    type: "error";
    text: string;
    terminal?: boolean;
    code?: number;
    status?: string;
    retryable?: boolean;
  }
  ```
  - **显式区分终止错误与过程警告**：只有终止级错误（`agy` 的 `result.status !== "SUCCESS"` / `result.finished_reason === "error"` / `AGY_ERROR`、`claude` 与 `cursor` 的 `result.is_error`、`codex` 的 `turn.failed`）标记 `terminal: true`；`codex` 的中途可恢复警告（`type: "error"`、`item.completed` 的 `item.type: "error"`）不标 `terminal`，绝不误杀随后正常完成的任务。
- `Adapter` 接口新增可选方法 `parseStderrLine?(line: string): BatonEvent[] | null`，与 `parseLine` 对称，避免在 `src/core/supervisor.ts` 中写任何针对具体 CLI（如 `agy`）的 JSON 格式特判，符合 `baton/no-per-target-branch` 与分层边界。
- `src/adapters/agy.ts`：
  - 实现 `parseStderrLine(line)`：识别 `AGY_ERROR: {...}`，用 `unknown` 与类型守卫安全解析 JSON（不新增 `any`），提取 `short_error`（缺失时退回 `message` 或原文）、`error_code`（number）、`status`（string）、`retryable`（boolean），返回带 `terminal: true` 且 redact 后的 `error` 事件。
  - 修正 `parseLine(line)` 中 `obj.event === "result"`：当 `result.status !== "SUCCESS"` 或 `result.finished_reason === "error"` 或存在非空 `error` 时，发出带 `terminal: true` 的 `error` 事件，且 `text` **优先取 `error`**，仅在 `error` 为空时才退回 `result.response` 或 `result.status`，防止半截正文掩盖真实错误。
- `src/adapters/codex.ts`、`src/adapters/claude.ts`、`src/adapters/cursor.ts`：为其终止级错误事件补齐 `terminal: true`（`codex` 仅 `turn.failed`，中途警告保持非 `terminal`；`claude` 与 `cursor` 为 `result.is_error`）。
- 移除 `src/core/supervisor.ts` 中专用于 agy 429 的 `extractStructuredQuotaError(stderr)`，统一走 `adapter.parseStderrLine` 产出的结构化 `error` 事件（保留通用的文本 `isQuotaFailure(stderr)` 兜底其他未实现 `parseStderrLine` 的 CLI）。

### D2 `supervisor.ts` 终止状态判定链与确定性合并

- 在流式处理中拆出纯函数 `mergeTerminalError(prev, next)`，只聚合 `terminal: true` 的 `error` 事件（另保留 `lastErrorText` 供 `code !== 0` 时兜底）：
  - 字段级合并：`code`、`status`、`retryable` 保留非 `undefined` 值（后到的无结构字段不覆盖已有结构化字段）；
  - 文本优先级：带 `code` / `status` / `retryable` 的结构化 `short_error` 优先于普通文本，不依赖 stdout 与 stderr 到达顺序。
- 退出后判定顺序（在 `stoppedBy` 之后）：
  1. **Quota 优先（不依赖 `code !== 0`）**：`terminalError?.code === 429`、`terminalError?.status === "RESOURCE_EXHAUSTED"`、`isQuotaFailure(terminalError?.text || lastErrorText)`，或（`code !== 0` / 无 `message`）时 `isQuotaFailure(raw/stderr)` -> `final = "quota_exceeded"`。
  2. **Auth 优先**：`terminalError` 命中 `adapter.isAuthFailure`（不依赖 `code !== 0`），或 `code !== 0 && adapter.isAuthFailure(lastErrorText || raw)` -> `final = "not_authenticated"`。
  3. **Model 不可用**：`terminalError` 命中 `isModelUnavailable`（不依赖 `code !== 0`），或 `code !== 0 && isModelUnavailable(lastErrorText || raw)` -> `final = "failed"`、`failure_reason = "model_unavailable"`。
  4. **通用终止错误（核心修复）**：只要 `terminalError` 非空（即收到 `terminal: true` 错误），**即使 `code === 0`**，也判定 `final = "failed"`、`summary = terminalError.text`。
  5. **决策标记**：无 `terminalError` 且 `marker?.kind === "decision"` -> `final = "needs_input"`。
  6. **正常成功**：无 `terminalError` 且 `code === 0` -> `final = "success"`（中途非致命 `error` 警告不影响成功）。

### D3 可重试标识（已确认采用正交字段）

- 在 `TaskMeta`（及 `Turn`）新增可选布尔字段 `retryable?: boolean`（与 `failure_reason` 正交，避免和 `pre_work_failed` / `model_unavailable` 语义冲突）。
- 当 `final === "failed"` 且 `terminalError?.retryable !== undefined` 时写入 `meta.retryable` 与 `turn.retryable`，并在无更具体 `hint` 时设置可读 `meta.hint`（`retryable === true` 提示可 `reply` 重试；`retryable === false` 提示不可重试、需排查原因或切换 target）。
- `reply` 启动新一轮时清除上一轮的 `retryable`（与 `failure_reason`、`quota_resets_at`、`hint` 对齐）。

### D4 封堵 `summary` 泄露原始事件流 & 状态一致

- `final === "success"` 时：`summary = marker?.kind === "result" ? marker.summary : message || withoutHtml(rawStdout) || "Agent exited cleanly without a final message."`。**禁止回退到原始 `stdout`**（`stdout` 包含整段 `stream-json` 原始事件流）。
- 非 `success` 终态下，`meta.status`、`turn.status` 均为该失败状态；`wait`、`status`、`list` 返回一致的 `status` 与 `summary`；`baton result` 按 `turn.status !== "success"` 返回明确错误提示（`Turn N ended with status failed and has no recorded final message...`），不再与 `status` 矛盾。

## Code Style

遵循仓库规范（`#src/` 导入、零 `any`、零 `baton/no-per-target-branch` 违规、显式类型守卫）：

```ts
function parseAgyErrorLine(line: string): BatonEvent[] | null {
  const prefix = "AGY_ERROR:";
  const idx = line.indexOf(prefix);
  if (idx < 0) return null;
  const raw = parse(line.slice(idx + prefix.length).trim());
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const text =
    typeof record.short_error === "string" && record.short_error.trim()
      ? record.short_error.trim()
      : line.trim();
  const code = typeof record.error_code === "number" ? record.error_code : undefined;
  const status = typeof record.status === "string" ? record.status : undefined;
  const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
  return event({
    type: "error",
    text: redact(text),
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(retryable === undefined ? {} : { retryable }),
  });
}
```

## Testing Strategy

- 框架：`node:test` + `node:assert/strict` + `test/fake-cli/fake.mjs`，严格隔离 `BATON_HOME`。
- **单元测试（`test/adapters/`）**：
  - `agy.parseStderrLine`：400 `FAILED_PRECONDITION`（`retryable: false`）、503/网络错误（`retryable: true`）、429 `RESOURCE_EXHAUSTED`、非 JSON stderr 行、含敏感凭据时脱敏。
  - `agy.parseLine`：`result.status === "ERROR"`、`result.finished_reason === "error"`、同时存在 `result.response` 与 `result.error` 时优先取 `error`。
- **集成测试（`test/core/lifecycle.test.ts`）**：
  - 模拟 `agy` 跑完若干 tool_call 后输出 `result`（`status: "ERROR"`, `finished_reason: "error"`）+ stderr `AGY_ERROR`（`error_code: 400`, `retryable: false`）并以 **exit 0** 退出：断言 `status`/`wait`/`list` 均为 `failed`、`summary` 为 `short_error`（不含原始 JSON 流）、`retryable`（或 `failure_reason`）符合预期、`baton result` 报错提及 `failed`。
  - 回归验证 429 `RESOURCE_EXHAUSTED` + exit 0 仍判 `quota_exceeded` 且解析 `quota_resets_at`。
  - 模拟 `code === 0` 且 stdout 只有 `stream-json` 工具事件、无 `message` 且无 `error`：断言 `summary` 不包含原始 JSON 事件流。
  - 模拟 `reply` 续跑后清除上一轮 `retryable` / `failure_reason`。
- 覆盖率要求：改动新增可执行行 ≥ 70%，整体覆盖率不低于 `CONSTRAINTS.md` 基线（92.35%）。

## Boundaries

- **Always**
  - 按 TDD（RED -> GREEN -> REFACTOR）实现并保留回归测试。
  - 保持旧任务目录（无新字段）100% 向后可读。
  - 跑通 `npm run check:task` 与 `node scripts/check-coverage.ts --ratchet`。
- **Ask first**
  - 修改 `CONSTRAINTS.md` 或新增任何例外。
  - 新增外部依赖或改变现有公开输出字段名/删除字段。
- **Never**
  - 在 `src/core/` 新增按 target 字面量分支（违反 `baton/no-per-target-branch`）。
  - 在 `src/adapters/agy.ts` 新增 `any`（已有 E1 例外只针对存量，新代码须用 `unknown`）。
  - 把未脱敏的错误或原始事件流写入 `summary`。

## Success Criteria

1. 复现 #136（agy 输出 400 `FAILED_PRECONDITION` 的 `AGY_ERROR` + `result.status: "ERROR"` + exit 0）时，`wait`、`status`、`list` 返回 `status: "failed"`，`summary` 为可读 `short_error`，不含原始事件流。
2. `baton result` 对该任务报错包含 `status failed`，与 `status`/`wait` 完全一致。
3. agy 429 `RESOURCE_EXHAUSTED` + exit 0 继续返回 `quota_exceeded` 且保留 `quota_resets_at` 行为不退化。
4. 可重试与不可重试错误在输出字段与 `hint` 中清晰区分。
5. `code === 0` 无 `message` 的 stream-json 任务，其 `summary` 不再回退为原始 `stdout` JSON 流。
6. `npm run check:task`、`npm run build && node --test test/cli/dist.test.ts` 全绿。

## Out of Scope (Deferred)

- 为 `claude`/`codex`/`cursor`/`kimi` 逐家补充 `parseStderrLine`：当前仅 `agy` 有 `AGY_ERROR` 协议，其余 CLI 后续按真实报错格式按需接入。
- 自动重试（由 baton 自动重跑 `retryable: true` 的失败轮次）：是否重试应由宿主或用户决策，不在 supervisor 内静默重试。

## Open Questions

全部已确认（2026-12-07）：采用 `terminal: true` 区分终止错误与过程警告、确定性 `mergeTerminalError` 字段合并、以及正交 `TaskMeta.retryable?: boolean` 字段。
