# Implementation Plan: 修复 #136（agy 非 429 报错误判）与 #137（HEAD 移动后 git_changes 误报）

Source specs:
- `SPEC-136-adapter-error-handling.md`
- `SPEC-137-git-changes-head-moved.md`

## Overview

在 `fix/issues-136-137` 分支上分两个独立垂直模块完成修复：先完成 #137（纯 `src/git/git.ts` + `src/types.ts`），再完成 #136（适配器结构化错误协议 + `supervisor.ts` 终止判定链 + `tasks.ts` reply 清理），最后同步中英文档、执行代码审查与化简，并跑通全量质量门禁。

## Architecture Decisions

1. **#137 内容级过滤 + 基线 HEAD 锚点**：`gitChanges()` 复用 `pathsSinceBaseline` 收集候选路径，用 `before.digests` 对比磁盘当前 SHA-256 剔除“内容一字节未变、仅被原样提交”的基线脏文件，对真正变化的路径使用 `git diff --numstat` / `--stat`（HEAD 移动时以 `before.head` 为基点），并显式输出 `head_changed?: { from, to }`。
2. **#136 `terminal: true` 与 `parseStderrLine`**：`error` 事件新增 `terminal?: boolean` 严格区分终止级错误与过程警告（防止误杀 `codex` 中途重连提示）；`Adapter` 新增可选 `parseStderrLine` 将 `AGY_ERROR` 解析归位 `src/adapters/agy.ts`，彻底删除 `supervisor.ts` 中的特判 `extractStructuredQuotaError`；`mergeTerminalError` 纯函数保证 stdout/stderr 合并确定性。
3. **#136 正交 `retryable?: boolean`**：挂在 `TaskMeta` / `Turn` 上，避免与 `FailureReason`（`model_unavailable` / `pre_work_failed`）冲突；封堵 `summary` 回退原始 `stdout`（stream-json）。

## Task List

### Phase 1: #137 `gitChanges` HEAD 移动修复
- [ ] Task 1: 修复 `gitChanges()` 并补齐 `test/git/git.test.ts` 回归与边界测试

### Checkpoint: Phase 1
- [ ] `node --test test/git/git.test.ts` 与 `npm run check:fast` 通过

### Phase 2: #136 适配器结构化错误与退出码 0 判定
- [ ] Task 2: 扩展 `types.ts` 与各 adapter 的 `terminal` 错误和 `agy.parseStderrLine`（配单元测试）
- [ ] Task 3: 重构 `supervisor.ts` 终止判定链与 `tasks.ts` `reply` 清理（配集成测试）

### Checkpoint: Phase 2
- [ ] `node --test test/adapters/adapters.test.ts test/core/lifecycle.test.ts` 与 `npm run check:fast` 通过

### Phase 3: 文档、审查化简与门禁
- [ ] Task 4: 更新 `docs/reference.md` 与 `docs/reference.zh-CN.md`
- [ ] Task 5: 执行多维审查、代码化简、`npm run check:task`、覆盖率棘轮与构建校验

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| `codex` 中途 `error` 警告被误判失败 | High | 仅对 `terminal: true` 错误在 `code === 0` 时判 `failed`，并写专门回归测试覆盖 |
| `before.head` 因 rebase/GC 不可达导致 `gitChanges` 抛错 | Med | 捕获 `git diff <before.head>` 失败并安全降级，不误报 `untracked deleted` |
| `src/adapters/agy.ts` 引入新 `any` 触发 lint/floor-guard | Med | `parseStderrLine` 全部使用 `unknown` + 类型守卫，绝不新增 `any` |
