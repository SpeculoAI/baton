# Tasks: Fix #136 & #137

## Task 1: 修复 `gitChanges()` 处理 HEAD 移动与内容级过滤（#137）

**Description:** 扩展 `GitChanges.head_changed`，重写 `src/git/git.ts` 的 `gitChanges()`，基于 `before.digests` 剔除内容未变仅被原样提交的基线脏文件，以 `before.head` 为基准用 `--numstat`/`--stat` 精确统计变更，并处理基线 SHA 不可达降级。

**Acceptance criteria:**
- [x] 基线 `??` 和 ` M` 文件被原样提交（`HEAD` 移动）后，不报 `untracked deleted`，不虚报 0 行 `files_changed`，输出 `head_changed` 与提示行
- [x] 运行期间新改/新建文件被提交或未提交，均精确计入 `files_changed` / `insertions` / `deletions` / `diff_stat`
- [x] 真正删除的未跟踪文件仍报 `untracked deleted`；`before.head` 不可达时安全降级

**Verification:**
- [x] RED -> GREEN: `node --test test/git/git.test.ts`
- [x] `npm run check:fast`

**Dependencies:** None

**Files likely touched:**
- `src/types.ts`
- `src/git/git.ts`
- `test/git/git.test.ts`

**Estimated scope:** Small (3 files)

---

## Task 2: 扩展错误事件协议与适配器结构化错误解析（#136 Part 1）

**Description:** 在 `src/types.ts` 扩展 `error` 事件（`terminal/code/status/retryable`）、`Adapter.parseStderrLine?` 及 `TaskMeta`/`Turn` 可选 `retryable`；在 `src/adapters/agy.ts` 实现 `parseStderrLine` 与修正 `result` 错误分支；在 `codex`/`claude`/`cursor` 为终止错误补齐 `terminal: true`（`codex` 中途警告不标 `terminal`）。

**Acceptance criteria:**
- [x] `agy.parseStderrLine` 正确解析 400/503/429 `AGY_ERROR` JSON，提取 `short_error`/`code`/`status`/`retryable` 并脱敏
- [x] `agy.parseLine` 在 `result.status !== "SUCCESS"` 或 `finished_reason === "error"` 时优先取 `error` 并标 `terminal: true`
- [x] `codex` 仅 `turn.failed` 标 `terminal: true`，中途警告不标；`claude`/`cursor` `result.is_error` 标 `terminal: true`

**Verification:**
- [x] RED -> GREEN: `node --test test/adapters/adapters.test.ts`
- [x] `npm run check:fast`

**Dependencies:** None

**Files likely touched:**
- `src/types.ts`
- `src/adapters/agy.ts`
- `src/adapters/codex.ts`
- `src/adapters/claude.ts`
- `src/adapters/cursor.ts`
- `test/adapters/adapters.test.ts`

**Estimated scope:** Medium (5-6 files)

---

## Task 3: 重构 `supervisor.ts` 终止判定链与 `tasks.ts` `reply` 清理（#136 Part 2）

**Description:** 在 `src/core/supervisor.ts` 接入 `adapter.parseStderrLine`、实现确定性纯函数 `mergeTerminalError`、移除特判 `extractStructuredQuotaError`、统一 `terminal: true` 错误判定（含 `code === 0`）、写入 `retryable` 与 `hint`、封堵 `summary` 回退原始 `stdout`；在 `src/core/tasks.ts` 的 `reply` 清除上一轮 `retryable`。

**Acceptance criteria:**
- [x] `agy` 输出 400 `FAILED_PRECONDITION` + `result.status: "ERROR"` + exit 0 时，`wait`/`status`/`list` 均为 `failed`、`summary` 为 `short_error`、`retryable: false`，`result` 报错与 `failed` 一致
- [x] `agy` 429 + exit 0 仍判 `quota_exceeded` 且保留 `quota_resets_at`
- [x] `codex` 中途 `error` 警告 + 最终成功 + exit 0 仍判 `success`
- [x] `code === 0` 无 `message` 的 stream-json 任务，`summary` 不含原始事件流 JSON
- [x] `reply` 续跑后清除旧 `retryable`

**Verification:**
- [x] RED -> GREEN: `node --test test/core/lifecycle.test.ts`
- [x] `npm run check:fast`

**Dependencies:** Task 2

**Files likely touched:**
- `src/core/supervisor.ts`
- `src/core/tasks.ts`
- `test/fake-cli/fake.mjs`
- `test/core/lifecycle.test.ts`

**Estimated scope:** Medium (4 files)

---

## Task 4: 更新中英文参考文档

**Description:** 在 `docs/reference.md` 和 `docs/reference.zh-CN.md` 补充 `retryable` 字段与 `git_changes.head_changed` 说明。

**Acceptance criteria:**
- [x] 中英文文档同步准确描述新增字段及语义

**Verification:**
- [x] `npm run check:fast`

**Dependencies:** Task 1, Task 3

**Files likely touched:**
- `docs/reference.md`
- `docs/reference.zh-CN.md`

**Estimated scope:** Small (2 files)

---

## Task 5: 审查、化简与全门禁验证

**Description:** 执行多维代码审查与不改行为的代码化简，运行 `npm run check:task`、覆盖率棘轮与构建产物验证。

**Acceptance criteria:**
- [x] `npm run check:task` 全绿，变更行覆盖率 ≥ 70%
- [x] `node scripts/check-coverage.ts --ratchet` 通过
- [x] `npm run build && node --test test/cli/dist.test.ts` 通过

**Verification:**
- [x] `npm run check:task && node scripts/check-coverage.ts --ratchet && npm run build && node --test test/cli/dist.test.ts`

**Dependencies:** Task 4
