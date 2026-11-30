# Implementation Plan: 续轮启动失败恢复、模型记录与启动错误分类

Source spec: `SPEC-reply-recovery-and-model.md`
Task list: `tasks/todo.md`

## Overview

按四个垂直切片依次交付 [#116](https://github.com/SpeculoAI/baton/issues/116)：先落地基础类型与模型提取纯函数，再在 supervisor 中完成启动错误分类、`pre_work_failed` 判定与每轮模型落盘，接着扩展 `reply` 可续状态与 `--model`（CLI + MCP）及 `TaskView` 透出，最后补齐 `baton report` 输出并做全量回归验收。

## Architecture Decisions

- **不新增 `TaskStatus` 枚举、不回退上一轮状态**：沿用 `#112` 引入的 `failure_reason`，将 `FailureReason` 扩展为 `"supervisor_exit" | "model_unavailable" | "pre_work_failed"`，配套 `hint` 指示建议动作。
- **错误分类严格排序**：`stopped` > `quota_exceeded` > `not_authenticated` > `model_unavailable` > `pre_work_failed`（仅当 `meta.session_id` 存在、`tool_calls === 0` 且无 git 改动）。
- **每轮生效模型与请求模型分离**：`meta.model` 保留用户请求语义，`turns/<n>.json` 写入 `model` 与 `model_source`（`stream > arg > config`），`TaskView` 通过 `effective_model` / `effective_model_source` 透出，避免覆盖 `meta.model`。
- **零新增依赖读取 Codex 默认模型**：纯文本扫描 `${CODEX_HOME:-~/.codex}/config.toml` 顶层 `model = "..."`，跳过 `[section]` 与注释，失败静默忽略。

## Task List

### Phase 1: Foundation
- [x] Task 1: 扩展共享类型并实现 Claude/Cursor 流内模型提取与 Codex `config.toml` 默认模型读取

### Phase 2: Core Recovery & Model Tracking
- [x] Task 2: 在 `supervisor.ts` 实现启动错误分类、`pre_work_failed`、`hint` 与每轮模型落盘
- [x] Task 3: 在 `tasks.ts` / `cli.ts` / `usage.ts` / `mcp.ts` 实现可续策略、`reply --model` 与 `TaskView` 透出

### Checkpoint: Core Flow
- [x] 复现 `#116` 的端到端测试通过（第 2 轮启动报模型不支持 → 第 3 轮 `reply --model` 续跑成功）

### Phase 3: Diagnostics & Verification
- [x] Task 4: `baton report` 输出 `failure_reason`、`requested_model`、`turn_models` 并完成全量验证

### Checkpoint: Complete
- [x] `npm test`、`npm run typecheck`、`npm run build` 全量通过
- [x] 对照 `SPEC-reply-recovery-and-model.md` 全部 5 条 Success Criteria 验证完成

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| `model_unavailable` 正则误命中正常错误或额度错误 | 中 | 优先级放在 `quota_exceeded` 与 `not_authenticated` 之后，仅在 `code !== 0` 时匹配，并用表格测试覆盖边界 |
| `finished()` 合并 turn 字段意外覆盖 `meta.model` | 高 | `TaskView` 使用 `effective_model` / `effective_model_source`，单测显式断言 `meta.model` 保持请求值 |
| Codex `config.toml` 在 table 区块出现同名 `model` 键 | 中 | 遇到首个 `[section]` 行即停止扫描顶层键，单测覆盖 |
| 非 git 目录下 `gitChanges` 为 `undefined` | 低 | 非 git 目录下仅以 `tool_calls === 0` 判定无工作发生；git 目录下同时检查 `before.head === after.head && files_changed === 0` |
