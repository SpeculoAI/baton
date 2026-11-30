# Todo: 续轮启动失败恢复、模型记录与启动错误分类

Source spec: `SPEC-reply-recovery-and-model.md` · Plan: `tasks/plan.md`

通用验证命令：`npm test`（`tsc --noEmit && node --test "test/**/*.test.ts"`）、`npm run build`。

## Task 1: 扩展共享类型与模型提取纯函数

**Description:** 在 `src/types.ts` 定义 `FailureReason`、`ModelSource`，为 `TaskMeta` 增加 `hint`，为 `Turn` 增加 `model` / `model_source`，为 `Adapter` 增加可选的 `modelFrom(line)` 和 `defaultModel?(env)`。在 `claude`、`cursor` 实现 `modelFrom`，在 `codex` 实现顶层 `config.toml` `model` 读取。

**Acceptance criteria:**
- [x] `claude.modelFrom` 从 `system.init.model` 与 `assistant.message.model` 提取模型名（覆盖真实 fixture）
- [x] `cursor.modelFrom` 从 `system.init.model` 提取模型名（覆盖真实 fixture）
- [x] `codex.defaultModel` 从 `${CODEX_HOME:-~/.codex}/config.toml` 顶层读取 `model`，忽略注释与 `[table]` 区块，文件不存在返回 `null`

**Verification:**
- [x] `node --test test/adapters.test.ts`
- [x] `npm run typecheck`

**Dependencies:** None

**Files likely touched:**
- `src/types.ts`
- `src/adapters/claude.ts`
- `src/adapters/cursor.ts`
- `src/adapters/codex.ts`
- `test/adapters.test.ts`

**Estimated scope:** S

---

## Task 2: supervisor 启动错误分类、`pre_work_failed`、`hint` 与每轮模型落盘

**Description:** 在 `src/supervisor.ts` 中加入 `model_unavailable` 识别与 `pre_work_failed` 判定（`session_id` 存在、`tool_calls === 0` 且无 git 改动），为 `quota_exceeded` / `not_authenticated` / `model_unavailable` / `pre_work_failed` 写入 `meta.hint`，并按 `stream > arg > config` 将本轮 `model` 与 `model_source` 写入 `turns/<n>.json`。

**Acceptance criteria:**
- [x] `code !== 0` 时优先级严格满足 `quota_exceeded` > `not_authenticated` > `model_unavailable` > `pre_work_failed`
- [x] 已有工具调用或改动文件后的普通失败不标 `pre_work_failed`；首轮无 `session_id` 启动失败不标 `pre_work_failed`
- [x] 每轮 `turns/<n>.json` 正确记录 `model` / `model_source`，且不修改 `meta.model`

**Verification:**
- [x] `node --test test/lifecycle.test.ts`
- [x] `npm run typecheck`

**Dependencies:** Task 1

**Files likely touched:**
- `src/supervisor.ts`
- `test/lifecycle.test.ts`

**Estimated scope:** M

---

## Task 3: `reply` 可续策略、`reply --model`（CLI + MCP）与 `TaskView` 透出

**Description:** 在 `src/tasks.ts` 放开 `model_unavailable` 与 `pre_work_failed` 续轮并清除旧 `failure_reason` / `hint`；为 `reply()`、`src/cli.ts`、`src/usage.ts`、`src/mcp.ts` 增加 `--model` / `model` 参数（支持覆盖与传空串清除）；在 `finished()` 中透出 `effective_model` / `effective_model_source`。

**Acceptance criteria:**
- [x] 端到端复现 `#116`：第 1 轮成功 → 第 2 轮报 Codex 模型不支持（0 tool calls / 0 diff）→ 第 3 轮 `reply --model` 切换模型续跑成功
- [x] `reply` 支持 `pre_work_failed` 续轮，拒绝已动手失败的 `failed` 任务
- [x] `reply --model ""` 清除模型覆盖；对 `agy` 传 `--model` 抛错；MCP `task_reply` 与 `--help` 同步更新
- [x] `TaskView` 透出 `effective_model` / `effective_model_source` 且不覆盖 `meta.model`

**Verification:**
- [x] `node --test test/lifecycle.test.ts test/model-start.test.ts test/mcp.test.ts test/help.test.ts`
- [x] `npm run typecheck`

**Dependencies:** Task 2

**Files likely touched:**
- `src/tasks.ts`
- `src/cli.ts`
- `src/usage.ts`
- `src/mcp.ts`
- `test/lifecycle.test.ts`
- `test/model-start.test.ts`
- `test/mcp.test.ts`
- `test/help.test.ts`

**Estimated scope:** M

---

## Checkpoint: Core Flow
- [x] Task 1–3 所有测试通过，`npm run typecheck` 通过

---

## Task 4: `baton report` 输出模型与失败原因 + 全量验证

**Description:** 在 `src/report.ts` 的 `### Task (redacted)` 中输出 `failure_reason`、`requested_model`、`turn_models`（汇总 `turns/1..N.json`），全部脱敏，并补齐单测与全量回归。

**Acceptance criteria:**
- [x] `baton report <id>` 在有数据时输出 `failure_reason`、`requested_model`、`turn_models`（如 `t1: gpt-6.2-sol (config), t2: gpt-6.2-astra (arg)`）
- [x] 无模型或旧任务目录缺字段时不报错、省略对应行

**Verification:**
- [x] `node --test test/report.test.ts`
- [x] `npm test && npm run build`

**Dependencies:** Task 3

**Files likely touched:**
- `src/report.ts`
- `test/report.test.ts`

**Estimated scope:** S

---

## Checkpoint: Complete
- [x] `npm test`、`npm run typecheck`、`npm run build` 全量通过
- [x] `SPEC-reply-recovery-and-model.md` 全部 5 条 Success Criteria 均已验证
