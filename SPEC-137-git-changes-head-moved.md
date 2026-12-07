# Spec: 修复 HEAD 移动后 `git_changes` 误报 `untracked deleted` 与统计分裂（#137）— V1

Status: implemented

## Objective

修复 #137：在 `--allow-dirty` 共享工作区任务运行期间，如果宿主或用户在同一工作区提交了文件（`HEAD` 从基线 `before.head` 往前移动），任务结束时 `gitChanges()` 仅比较 `porcelain` 差异并用 `git diff --stat` 对比新 `HEAD`，导致：

1. 基线中原本 `??`（未跟踪）但已在运行期间提交的文件被误报为 `untracked deleted`；
2. 基线中原本 ` M` 且已在运行期间提交的文件，工作区变干净后 `git diff` 输出 0 行，却仍被计入 `files_changed`（如 `files_changed: 49, insertions: 0, deletions: 0`）。

本规格使 `gitChanges()` 感知 `before.head -> after.head` 的变化，以基线 `before.head` 为锚点计算真实净变更，确保 `files_changed`、`insertions`、`deletions`、`diff_stat` 口径自洽，并明确标注 `HEAD` 移动。

## Tech Stack

- Node.js `>=20.17`（开发/CI Node 24）、TypeScript 7（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`）、ESM。
- 系统 `git` CLI（通过 `node:child_process` `spawnSync` 调用，跨平台兼容 macOS/Linux/Windows）。
- 不新增第三方依赖。

## Commands

- 快速门禁：`npm run check:fast`
- 任务门禁：`npm run check:task`
- 完整门禁：`npm run check:full`
- 聚焦单测：`node --test test/git/git.test.ts test/core/lifecycle.test.ts`（或仓库现有 git 测试路径）

## Project Structure

```text
src/types.ts       # GitChanges 增加可选字段 head_changed?: { from: string; to: string }
src/git/git.ts     # 重写 gitChanges()：区分 HEAD 未移动与 HEAD 已移动路径，统一 --numstat 口径与已提交 ?? 判定
docs/reference.md  # 如新增 head_changed 字段，补充说明
docs/reference.zh-CN.md
test/git/          # 覆盖 HEAD 移动提交新文件/修改文件、真删除未跟踪文件、HEAD 相同还原脏文件、二进制文件、基线 SHA 不可达降级
```

## Key Decisions

### D1 利用 `before.digests` 剔除“内容未变仅被原样提交”的基线脏文件，再按基线 HEAD 精确统计

设 `before = normalizeSnapshot(beforeRaw)`、`after = normalizeSnapshot(afterRaw)`、`headMoved = Boolean(before.head && after.head && before.head !== after.head)`：

1. **构造候选路径集合**：
   - 若 `headMoved`：先计算 `committed = committedNames(root, before.head, after.head)`（若 `before.head` 不可达，捕获异常进入降级模式 `baselineUnavailable = true`），候选路径 `candidates = committed ∪ workingTreeChanged(before, after)`。
   - 若 `!headMoved`：候选路径 `candidates = workingTreeChanged(before, after)`。

2. **内容级过滤（核心修复，避免把基线原有脏文件原样提交误算成删除或本轮变更）**：
   - 对每个候选路径 `p`，计算当前磁盘 `currentDigest = digestFile(root, p)`（文件不存在则为 `null`）：
     - **过滤规则**：若 `before.digests.has(p)` 且 `currentDigest !== null && currentDigest === before.digests.get(p)`，说明文件在任务开始前就已是这个内容，本轮 1 字节未改（只是被原样 `git add/commit` 或暂存状态变化）-> **排除出本轮内容变更**（既不报 `untracked deleted`，也不计入 `files_changed` 和行数）。
   - 经上述过滤后，剩余路径均为**本轮真实内容变化**（本轮新建、本轮改写、本轮真删除、或本轮还原）。

3. **分类与统计（统一使用 `--numstat`，保证口径自洽）**：
   - 预取 `afterHeadPaths`（仅当 `headMoved` 且有待判定的消失 `??` 文件时，一次 `git -c core.quotepath=false ls-tree -r --name-only <after.head>` 建集合）。
   - 对每条真实变化路径 `p`：
     - `after.porcelain.get(p)?.startsWith("??")` -> 归入 `untrackedAdded`（计 `untracked +N`，加入 `files_changed` 和 `insertions`）。
     - `currentDigest === null && !after.porcelain.has(p) && before.porcelain.get(p)?.startsWith("??") && !afterHeadPaths.has(p)` -> 确认既不在工作区也不在 `after.head` -> 归入 `untrackedDeleted`（计 `untracked deleted`，加入 `files_changed`）。
     - 其余归入 `tracked`：
       - 若 `headMoved && !baselineUnavailable`：以 `before.head` 为基准跑 `git -c core.quotepath=false diff --numstat <before.head> -- <tracked>` 与 `git -c core.quotepath=false diff --stat <before.head> -- <tracked>`（超大批次按 chunk 分批汇总，不丢文件）。
       - 若 `!headMoved` 或 `baselineUnavailable`：跑 `git -c core.quotepath=false diff --numstat -- <tracked>` 与 `--stat -- <tracked>`。
       - 若某 `tracked` 路径在本轮被改回与对比基准完全一致（`--numstat` 无差异），不虚报为 0 行改动（确保 `files_changed` 与 `diff_stat` 逐项一致）。

4. **HEAD 移动显式披露**：
   - 当 `headMoved` 时，返回对象附带 `head_changed: { from: before.head, to: after.head }`；
   - 在 `diff_stat` 首行注明：
     - 正常：`HEAD moved <from7>..<to7> (includes commits made during this turn)`
     - 降级：`HEAD moved <from7>..<to7> (baseline commit unavailable)`
   - 即便本轮真实内容变化为 0（例如运行中仅把基线已有 49 个脏文件原样提交、worker 未动其他文件），也返回 `files_changed: 0, insertions: 0, deletions: 0, head_changed: { from, to }`，不再出现 `untracked deleted` 或 `49 files / 0 insertions`。

## Code Style

遵循仓库规范（纯函数与 git IO 边界清晰、跨平台 `spawnSync` 传数组不拼 shell 字符串、零 `any`）：

```ts
function parseNumstat(stdout: string): {
  files: number;
  insertions: number;
  deletions: number;
} {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [ins, del] = line.split("\t");
    files++;
    if (ins !== "-" && /^\d+$/.test(ins)) insertions += Number(ins);
    if (del !== "-" && /^\d+$/.test(del)) deletions += Number(del);
  }
  return { files, insertions, deletions };
}
```

## Testing Strategy

- 框架：`node:test` + `node:assert/strict`，全部在临时 git 仓库中执行，不触碰宿主仓库或 `~/.baton`。
- 必测用例：
  1. **复现 #137 核心场景**：基线有 `??` 新文件 + ` M` 修改文件，任务期间在同工作区 `git add && git commit` 使 `HEAD` 前移，工作区变干净 -> 断言：
     - `diff_stat` 不包含 `untracked deleted`；
     - `head_changed` 记录 `{ from, to }` 且 `diff_stat` 标明 HEAD 移动；
     - `files_changed`、`insertions`、`deletions` 反映真实提交的变更行数（不为 0 行）。
  2. **混合场景（HEAD 前移 + 部分真删 + 部分仍有新 `??`）**：基线 2 个 `??` 文件，1 个被提交、1 个被 `rm` 删除，另新建 1 个未提交 `??` -> 仅被 `rm` 的那个报 `untracked deleted`，提交的归入正常 diff，新建的报 `untracked +N`，三者合计等于 `files_changed`。
  3. **HEAD 未移动常规回归**：新建 `??`、修改 tracked、真正删除 `??`、二进制文件变更，行为与口径全部准确。
  4. **HEAD 未移动但脏文件被还原**：基线为 ` M`，结束后 `git checkout -- <file>` 恢复干净 -> 不出现 `files_changed: 1, insertions: 0, deletions: 0, diff_stat: ""`。
  5. **基线 commit 不可达降级**：传入不存在的 `before.head` SHA 与真实 `after.head` -> 不抛未捕获异常、不误报已提交 `??` 为删除、返回可读降级说明。
- 覆盖率要求：改动新增可执行行 ≥ 70%，整体覆盖率不低于 `CONSTRAINTS.md` 基线（92.35%）。

## Boundaries

- **Always**
  - 按 TDD（RED -> GREEN -> REFACTOR）实现并补充全部边界测试。
  - 保持旧任务 `turns/*.json`（无 `head_changed` 字段）100% 向后兼容。
  - `git` 子进程调用全部使用参数数组（禁用 shell 拼接），处理中文/空格路径（`-c core.quotepath=false`）。
  - 跑通 `npm run check:task` 与 `node scripts/check-coverage.ts --ratchet`。
- **Ask first**
  - 更改 `scope` 检查逻辑（`pathsSinceBaseline` 已经工作正常，本次不改）。
  - 新增外部依赖或修改 `CONSTRAINTS.md`。
- **Never**
  - 在 `gitChanges()` 中修改仓库状态（只读 git 查询）。
  - 删除或弱化现有 `test/git/` 断言。

## Success Criteria

1. 按 #137 复现步骤（`--allow-dirty` + 运行期间 `git commit` 新建和修改文件），结束后的 `git_changes`：
   - 不再出现任何已提交文件的 `untracked deleted`；
   - `files_changed`、`insertions`、`deletions`、`diff_stat` 完全自洽，不再出现 `files_changed > 0` 而 `insertions/deletions` 为 0 的矛盾；
   - 明确包含 `head_changed: { from, to }` 与 `diff_stat` 中的 HEAD 移动提示。
2. 真正被删除的未跟踪文件（未进入 `after.head` 且不在工作区）仍准确报 `untracked deleted`。
3. 所有常规 `--isolate` 与 HEAD 未移动场景测试全部通过，无回归。
4. `npm run check:task`、`npm run build && node --test test/cli/dist.test.ts` 全绿。

## Out of Scope (Deferred)

- 在 `--allow-dirty` 共享工作区下拆分“基线原有脏改动被提交”与“worker 运行中改动被提交”：两者已被合并为同一 commit，Git 无法无损拆分；仅通过 `head_changed` 明确告知比较基点为基线 `HEAD`。
- 重构 `scope_baseline` 快照机制（issue 已确认 `scope_violations` 无误报）。

## Open Questions

全部已确认（2026-12-07）：利用 `before.digests` 剔除内容未变仅被原样提交的基线脏文件，新增可选 `GitChanges.head_changed?: { from: string; to: string }` 并附 `diff_stat` 提示行。
