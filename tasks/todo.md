# Todo: rulesync 分发渠道

Source spec: `SPEC-rulesync-channel.md` · Plan: `tasks/plan.md`

通用验证命令：`npm test`（`tsc --noEmit && node --test "test/**/*.test.ts"`）、`npm run build`。

## Task 1: `src/rulesync-channel.ts` 纯函数和表格测试

**Description:** 新增模块，提供：`setBatonRef(text, ref)`，按 spec D4 定位 baton 条目，替换或插入 `ref`；条目不存在时在 `"sources": [` 之后插入整条；返回新文本和原 `ref`（`from`）。`readGlobalConfig(dir)` 读取 `<dir>/rulesync.jsonc`，返回 `{ global, targets }`。`findAiglobal(home)` 在 `~/.aiglobal/rulesync.jsonc` 存在且 `global: true` 时返回该目录。修改用等长掩码（见 plan），不重新序列化。

**Acceptance criteria:**
- [x] 表格用例全部通过：带行注释、块注释、尾逗号的配置只改 `ref` 的值；条目没有 `ref` 时插入；条目不存在时插入整条；没有 `sources`、版本写在 source 字符串里（`@v…`）、出现两个 baton 条目时，报错信息给出下一步做法
- [x] 注释或其他字符串里出现 `SpeculoAI/baton` 时不误判
- [x] `readGlobalConfig` 能读带注释和尾逗号的配置；文件不存在或 `global` 不为 `true` 时返回明确结果

**Verification:**
- [x] `node --test test/rulesync-channel.test.ts`
- [x] `npm run typecheck`

**Dependencies:** None

**Files likely touched:**
- `src/rulesync-channel.ts`
- `test/rulesync-channel.test.ts`
- `src/rules.ts`（仅在需要复用或导出现有 JSONC 读取逻辑时）

**Estimated scope:** S

## Task 2: `install --via rulesync` 主路径

**Description:** 新增参数 `--via plugin|rulesync`、`--rulesync-dir <dir>`、`--sync-command "<cmd>"`（只用于 `install`）。`runInstall` 增加 rulesync 分支，按 spec D6 第 1–4、6、8 步执行：全局装 CLI → 校验配置 → 写 `ref`（当前进程版本）→ 在 `<dir>` 用 shell 执行同步命令（10 分钟超时）→ 写入 `rulesync_source` 记录 → 输出 restart note。JSON 增加 `channel` 和 `rulesync_source`（spec D10）。`--dry-run` 列出 `ref` 的变化和同步命令，不写文件、不执行命令。`writeInstalled` 保留已有的 `rulesync_source`。

**Acceptance criteria:**
- [x] 注入 spawn 的测试：npm → 同步命令（`cwd` 为 `<dir>`）依次执行；配置文件只有 baton 条目的 `ref` 改变；`installed.json` 为 `{ "hosts": [], "rulesync_source": {...} }`
- [x] 同步失败时退出码为 1，`rulesync_source.ok` 为 `false` 且带 `error`；`--via rulesync` 缺少 `--rulesync-dir`，或配置不是全局配置时直接报错
- [x] 非交互、不带 `--via` 时，`install` 的命令序列和 JSON 输出与改动前一致（现有测试不改即通过）

**Verification:**
- [x] `node --test test/install.test.ts test/help.test.ts`
- [x] `npm test`
- [x] `npm run build`

**Dependencies:** Task 1

**Files likely touched:**
- `src/install.ts`
- `src/cli.ts`
- `src/usage.ts`
- `test/install.test.ts`

**Estimated scope:** M

## Checkpoint A: Task 1–2 之后

- [x] `npm test` 通过，`npm run build` 成功
- [x] 非交互、不带 `--via` 的 `--dry-run` 输出与改动前一致
- [x] 给你过一遍后再继续

## Task 3: 从插件切换到 rulesync：自动卸载插件，并对未覆盖的宿主给出 warning

**Description:** spec D6 第 5、7 步。同步成功后，对 `installed.json` 里记录的插件宿主执行现有的 uninstall 步骤，结果逐个写进 `hosts`。同步失败时不卸载。检测到的宿主，如果它的 rulesync target（复用 `rulesyncTargets` 的映射）不在配置的 `targets` 里，或者没有映射（`gemini`），就加一条 warning。

**Acceptance criteria:**
- [x] 有插件记录时：同步成功后才出现 uninstall 命令；同步失败时没有 uninstall 命令，插件记录保留
- [x] 某个宿主卸载失败时退出码为 1，`rulesync_source` 记录照常写入（skill 已经由 rulesync 提供）
- [x] `targets` 缺少某个已检测宿主的映射时，`warnings` 里点名该宿主

**Verification:**
- [x] `node --test test/install.test.ts`

**Dependencies:** Task 2

**Files likely touched:**
- `src/install.ts`
- `test/install.test.ts`

**Estimated scope:** S

## Task 4: `update` 走 rulesync 渠道

**Description:** spec D5、D7。有 `rulesync_source` 记录时，`update` 依次执行：`npm install -g @speculoai/baton@latest` → 运行 PATH 上的 `baton version` 并解析 `version` → 写 `ref` → 执行记录的同步命令。不执行任何插件命令。`--skip-global` 时取当前进程版本。`--only` 报错 "rulesync channel syncs all targets at once"。

**Acceptance criteria:**
- [x] 调用顺序为 npm → `baton version` → 写文件 → 同步命令，没有插件命令；`ref` 写成 `baton version` 报告的版本
- [x] npm 失败时不写文件、不执行同步；`baton version` 失败或输出无法解析时报错，不写文件
- [x] `--skip-global` 用当前进程版本；`--only` 报错；`--dry-run` 不写文件

**Verification:**
- [x] `node --test test/install.test.ts`

**Dependencies:** Task 2

**Files likely touched:**
- `src/install.ts`
- `src/cli.ts`
- `test/install.test.ts`

**Estimated scope:** S

## Task 5: 切回插件渠道，以及 rulesync 渠道的 `uninstall`

**Description:** spec D8、D9。已有 `rulesync_source` 记录时，`install --via plugin` 照常安装插件，成功后删除记录，并给出 warning：请自行删除 baton 的 source 条目，以及各家目录里由 rulesync 生成的 `baton-rescue`、`baton-orchestrate`、`setup`。rulesync 渠道的 `uninstall` 删除记录，给出同样的说明，不改用户配置。

**Acceptance criteria:**
- [x] `install --via plugin` 成功后，`installed.json` 里没有 `rulesync_source`，`warnings` 里有手动清理说明；用户的 `rulesync.jsonc` 字节不变
- [x] rulesync 渠道的 `uninstall` 不执行任何插件命令，删除记录，给出同样的说明
- [x] 插件安装失败时保留 `rulesync_source` 记录

**Verification:**
- [x] `node --test test/install.test.ts`

**Dependencies:** Task 3、Task 4（同一段代码，顺序修改）

**Files likely touched:**
- `src/install.ts`
- `test/install.test.ts`

**Estimated scope:** S

## Checkpoint B: Task 3–5 之后

- [x] `npm test` 通过
- [x] spec D6–D10 的每一条都有对应测试

## Task 6: 交互式探测与提问

**Description:** spec D2 第 2、3 步。TTY 下的 `install`（未带 `--only`、`--via`）：已有记录就沿用。否则，PATH 上有 `rulesync` 且 `findAiglobal` 找到全局配置时，询问是否用它分发 baton，再询问同步命令（默认 `rulesync install && rulesync generate`）；PATH 上有 `rulesync` 但没找到配置时，询问全局配置目录，留空走插件；PATH 上没有 `rulesync` 时不提问。选择 rulesync 渠道后跳过主机多选，也不再推荐 `rules init`。

**Acceptance criteria:**
- [x] 渠道判定逻辑抽成纯函数（输入：参数、记录、`rulesync` 是否在 PATH、`findAiglobal` 结果；输出：`plugin`、`rulesync` 或"需要提问"），用表格测试覆盖 D2 的每个分支
- [x] 取消任何一个提问时，install 不执行任何命令
- [x] 非 TTY 下从不提问

**Verification:**
- [x] `node --test test/install.test.ts test/rulesync-channel.test.ts`
- [x] 手动：用临时 `HOME`，在 TTY 下分别走"接受 rulesync""拒绝""输入目录""留空"四条路径，配合 `--dry-run`

**Dependencies:** Task 5

**Files likely touched:**
- `src/rulesync-channel.ts`
- `src/install-ui.ts`
- `src/cli.ts`
- `test/rulesync-channel.test.ts`

**Estimated scope:** M

## Task 7: 文档

**Description:** spec Success Criteria 6。在 `docs/reference.md` 和 `docs/reference.zh-CN.md` 的安装章节增加"用 rulesync 分发"一节，写明：判定顺序、新参数及其与 `--rulesync` 的区别、`ref` 的写入规则、同步命令必须包含 `rulesync install`、MCP 片段 `"baton": { "command": "baton", "args": ["mcp"] }` 需要用户自己声明、切换渠道和卸载后的手动清理、`setup` 在 rulesync 下是通用名。

**Acceptance criteria:**
- [x] 中英文两份内容一致，覆盖上述各项
- [x] 文档里的命令和参数与 `baton install --help` 的输出一致

**Verification:**
- [x] `node --test test/help.test.ts`
- [x] 对照 `node dist/cli.js install --help` 的输出逐项核对（先 `npm run build`）

**Dependencies:** Task 2（参数确定后即可起草），最终以 Task 6 为准

**Files likely touched:**
- `docs/reference.md`
- `docs/reference.zh-CN.md`

**Estimated scope:** S

## Checkpoint C: Task 6–7 之后

- [x] `npm test`、`npm run build` 通过
- [x] TTY 下手动走一遍交互流程（临时 `HOME`，不碰真实配置）

## Task 8: 本机实测

**Description:** spec Success Criteria 2–4。**执行前先问你**，因为这一步会修改 `~/.aiglobal/rulesync.jsonc` 并卸载各家插件。

**2026-11-30 决定：等包含 rulesync 渠道的版本发布后再做。** npm 上的 0.8.3 不认识这条渠道：不带 `--skip-global` 会把全局 baton 装回 0.8.3，旧版 `baton install` 会丢掉 `rulesync_source` 记录并重装插件。发版后用正式版按第 2、3 步执行（第 3 步改为真实的 `baton update`）。第 1 步已在开发中用真实配置副本验证过。

1. 用 `~/.aiglobal/rulesync.jsonc` 的副本运行 `setBatonRef`，用 `diff` 确认只有 baton 条目一处改动。
2. 用本地构建的 CLI 运行 `baton install --via rulesync --rulesync-dir ~/.aiglobal --sync-command "./sync.sh --install"`。
3. 用 `--skip-global` 配合本地构建的版本模拟一次 `baton update`。

**Acceptance criteria:**
- [ ] `~/.aiglobal/rulesync.lock` 里 baton 条目的 `requestedRef` 为 `v<CLI 版本>`；`.rulesync/skills/.curated/baton-rescue/SKILL.md` 与该 tag 下的文件一致，包含 `Known facts`
- [ ] Claude Code、Codex、Cursor、AGY 里都没有 baton 插件，各家 skill 目录里只有一份 `baton-rescue`
- [ ] 模拟 update 后 `ref` 变为新版本，各家 skill 同步更新

**Verification:**
- [ ] 上面三项逐条用命令核对并记录输出

**Dependencies:** Task 7

**Files likely touched:** 无仓库文件；改动的是本机 `~/.aiglobal` 和各家插件

**Estimated scope:** S

## Checkpoint: Complete

- [ ] spec Success Criteria 1–6 全部满足
- [ ] `SPEC-rulesync-channel.md` 的 `Status:` 改为 `implemented`
