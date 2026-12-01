# Spec: rulesync 分发渠道 — V1

Status: approved

## Objective

让已经用全局 rulesync 统一管理各家 agent 配置的用户，也能用 rulesync 分发 baton 自己的 skill，而不必再装各家插件。skill 版本始终与本机 baton CLI 一致，`baton update` 一条命令完成"升级 CLI → 升级 skill → 同步到各家"。

**用户**：已有全局 rulesync 配置（`rulesync.jsonc` 里 `"global": true`）、用自己的同步命令把 skill、规则、MCP 写到各家的人。没有这类配置的用户行为完全不变，继续走插件。

**现状证据**（2026-11-30，本机）：

- baton 曾作为 rulesync `sources` 条目（`https://github.com/SpeculoAI/baton.git`，跟随默认分支，没有钉 `ref`）分发。lock 停在 2026-11-22 解析的 commit。CLI 升到 0.8.x 后，`.rulesync/skills/.curated/` 和各家目录里仍是 11-22 的旧 skill，没有任何机制触发它更新。
- 同时装了插件后，同一工具里出现两份 baton：Claude Code 启动提示 `MCP server "baton" skipped — same server as already-configured "baton"`，`baton-rescue` 与 `baton:baton-rescue` 并存，宿主可能选中旧的那份。
- 2026-11-29 为此把 baton 移出 rulesync、改走插件。代价是：baton 推荐用户用 rulesync，自己却不能用 rulesync 分发。

**根因**：rulesync 渠道缺两件事。一是 skill 版本没有和 CLI 版本绑定；二是 `baton update` 不会触发 rulesync。

## 关键决策

### 渠道选择

- **D1 渠道记录在 `~/.baton/installed.json`。**
  - 现有格式 `{ "hosts": [...] }` 增加可选字段 `rulesync_source: { "dir": string, "sync_command": string }`。
  - 有这个字段就是 rulesync 渠道，否则是插件渠道。`update`、`uninstall` 按记录执行，不再重新检测。
- **D2 首次 `baton install` 的判定顺序。**
  1. 传了 `--via plugin|rulesync`：按参数执行。
  2. 已有记录：沿用记录的渠道。
  3. 交互式（TTY、未带 `--only`）：
     - PATH 上有 `rulesync`，并且 `~/.aiglobal/rulesync.jsonc` 存在且 `"global": true`（rulesync 全局模式文档使用的目录）时，询问"是否用 `<dir>` 的 rulesync 分发 baton 的 skill"，再询问同步命令（默认 `rulesync install && rulesync generate`）。
     - PATH 上有 `rulesync` 但找不到上述配置时，询问一次全局 rulesync 配置目录，留空表示走插件。
     - PATH 上没有 `rulesync`：走插件，不提问。
  4. 非交互且没有 `--via`：走插件。命令和输出与现在逐字节一致。
  - 只装了 rulesync、没有全局配置，**不算**选择了 rulesync 渠道：项目级 rulesync（`baton rules init` 建的）无法把 skill 装进 `~/.claude/skills` 这类全局目录。
- **D3 新增参数**（`install`）：
  - `--via plugin|rulesync`
  - `--rulesync-dir <dir>`：全局 rulesync 配置目录，`--via rulesync` 时必填（交互式可由提问代替）。
  - `--sync-command "<cmd>"`：在 `<dir>` 里执行的同步命令，默认 `rulesync install && rulesync generate`。命令必须包含 `rulesync install`（或等价步骤），否则新的 `ref` 不会被拉取。
  - 现有的 `--rulesync project|global|skip` 含义不变（缺 rulesync 时怎么装，用于 `rules init`），帮助文本里写清两者区别。

### 钉版本

- **D4 只改 baton 条目的 `ref` 值，不重写文件。**
  - 在 `<dir>/rulesync.jsonc` 里找 `source` 匹配 `SpeculoAI/baton`（含 `https://github.com/SpeculoAI/baton(.git)?` 和 `SpeculoAI/baton` 简写）的条目，把它的 `"ref"` 改成 `v<CLI 版本>`。条目里没有 `ref` 键时，在该对象的 `{` 之后插入 `"ref": "v<版本>", `。
  - 用纯文本定位和替换（跳过字符串和注释做括号匹配），**不**用 `JSON.parse` 后再 `JSON.stringify`：用户的配置带注释，重新序列化会把注释全部删掉。
  - 条目不存在时：在 `"sources": [` 之后插入一行
    `{ "source": "https://github.com/SpeculoAI/baton.git", "transport": "git", "ref": "v<版本>", "skills": ["*"] },`。
    文件里没有 `sources` 键时报错，并在错误信息里给出这段条目，让用户自己加。
  - 版本写在 source 字符串里（如 `SpeculoAI/baton@v0.8.3`）时报错，要求改用 `ref` 键。
  - 依据：rulesync 文档写明，条目声明的 `ref` 与 lock 里的 `requestedRef` 不同时，普通的 `rulesync install` 会重新解析该条目。所以只需改 `ref` 并运行 `rulesync install`，不需要 `--update`（`--update` 会顺带升级所有其他 source）。
- **D5 版本取实际安装上的 CLI。**
  - `install` 时取当前进程的 `package.json` 版本，与现有 `npm install -g @speculoai/baton@<version>` 一致（`src/install.ts:160`）。
  - `update` 时，旧进程执行完 `npm install -g @speculoai/baton@latest` 后，运行 PATH 上的 `baton version`，取输出里的 `version`。这样钉的是宿主实际会调用的那个 CLI 的版本（例如 volta 管理的全局包）。
  - `--skip-global` 时取当前进程版本。

### 安装、更新、卸载流程

- **D6 rulesync 渠道的 `install`：**
  1. 全局安装 CLI（现有步骤，`--skip-global` 时跳过）。
  2. 校验 `<dir>/rulesync.jsonc` 存在且 `"global": true`。
  3. 按 D4 写入 `ref`。
  4. 在 `<dir>` 里通过 shell 执行同步命令，超时沿用 `HOST_STEP_TIMEOUT_MS` 的量级（同步可能较慢，取 10 分钟）。
  5. 同步成功后，对 `installed.json` 里记录的插件宿主执行现有的 uninstall 步骤，避免同一工具里出现两份 baton。同步失败时不卸插件，退出码 1。
  6. 写入 `{ "hosts": [], "rulesync_source": {...} }`。
  7. 检测到的宿主中，其 rulesync target（现有映射：`claude`→`claudecode`、`codex`→`codexcli`、`cursor`→`cursor`、`agy`→`antigravity-cli`、`kimi`→`kimi-code`）不在 `<dir>/rulesync.jsonc` 的 `targets` 里的，逐个给出 warning：该宿主不会拿到 baton skill。`gemini` 没有映射，同样给出 warning。
  8. 输出现有的 note："Restart open agent sessions to load the updated skills and MCP."
- **D7 rulesync 渠道的 `update`：** 顺序固定为 CLI 在前、skill 在后（新 skill 要求 "baton X or newer"，反过来旧 skill 配新 CLI 只是缺功能）。
  1. `npm install -g @speculoai/baton@latest`。失败则停止，不改 `ref`。
  2. 按 D5 读取新版本。
  3. 按 D4 写入 `ref`。
  4. 执行同步命令。
  5. 不执行任何插件命令。`--only` 在 rulesync 渠道下报错："rulesync channel syncs all targets at once"。
  - 步骤 3 成功、步骤 4 失败时，配置里已经是新 `ref`，重跑 `baton update` 即可，流程是幂等的。
- **D8 切换渠道。**
  - 插件 → rulesync：即 D6，按记录卸掉插件。
  - rulesync → 插件（`install --via plugin`）：安装插件，删除 `rulesync_source` 记录，不改用户的 `rulesync.jsonc`。结果里给出 warning：请自行删除 baton 的 source 条目，并删除各家目录里由 rulesync 生成的 `baton-rescue`、`baton-orchestrate`、`setup`（`"delete": false` 时 rulesync 不会清理）。
- **D9 rulesync 渠道的 `uninstall`：** 删除记录，不改用户配置。结果里给出与 D8 相同的手动清理说明。
- **D10 输出。**
  - JSON 结果增加 `channel: "plugin" | "rulesync"`。rulesync 渠道再增加 `rulesync_source: { dir, ref_from, ref_to, sync_command, ok, error? }`。现有 `rulesync` 字段（`rules init` 的结果）不变。
  - `--dry-run` 列出将要执行的步骤：`ref` 从哪个值改成哪个值、同步命令、要卸载的插件，不写文件、不执行命令。

## Tech Stack

- Node `>=20.17`，ESM，TypeScript；测试时 Node 直接运行 `.ts`。
- 不新增依赖。JSONC 读取复用 `stripJsonc`（`src/rules.ts:132`）；写入用 D4 的定点文本替换。
- 进程启动沿用 `cross-spawn`；同步命令用 `shell: true` 执行。

## Commands

```
Test: npm test
Typecheck: npm run typecheck
Build: npm run build
Dry run: baton install --via rulesync --rulesync-dir ~/.aiglobal --sync-command "./sync.sh --install" --dry-run
```

## Project Structure

```
src/rulesync-channel.ts   → 新增：查找、修改 baton source 条目的纯函数；读取 targets；全局配置探测
src/install.ts            → runInstall/planInstall 增加 rulesync 分支；installed.json 读写增加 rulesync_source
src/cli.ts                → install/update 接入新参数和交互提问
src/usage.ts              → 新参数的帮助文本
src/install-ui.ts         → 渠道选择和同步命令的提问
test/rulesync-channel.test.ts → 新增：文本修改的表格用例
test/install.test.ts      → 新增：各流程的调用顺序和失败分支
docs/reference.md、docs/reference.zh-CN.md → 安装章节增加 rulesync 渠道
```

## Code Style

沿用 `src/install.ts` 的写法：步骤用数据表描述，执行逻辑统一处理；进程调用经 `input.spawn` 注入，便于测试。

```ts
export function setBatonRef(text: string, ref: string): { text: string; from: string | null } {
  // shortcut: 只识别 source 字段匹配的单个条目；出现多个 baton 条目时报错
}
```

- 用户可见的报错写明下一步该做什么，例如给出要补充的配置片段。
- 不为单一实现引入接口或配置项。

## Testing Strategy

- 框架：`node --test`，与现有测试一致。
- `test/rulesync-channel.test.ts`（纯函数，表格驱动）：
  - 带行注释、块注释、尾逗号的配置：只有 `ref` 值发生变化，其余字节不变。
  - 条目没有 `ref` 键、条目不存在、文件没有 `sources`、版本写在 source 字符串里、出现两个 baton 条目。
  - 注释或字符串里出现 `SpeculoAI/baton` 时不误判。
- `test/install.test.ts`（注入 `spawn`，临时 `home`）：
  - rulesync 渠道 `update` 的调用顺序：npm → `baton version` → 写文件 → 同步命令，且没有任何插件命令。
  - npm 失败时不改文件；同步失败时不卸插件、退出码为 1。
  - 插件 → rulesync 切换时，按记录卸载插件；rulesync → 插件切换时删除记录并给出 warning。
  - 宿主的 target 不在 `targets` 里时给出 warning。
  - 非交互且不带 `--via` 时，`--dry-run` 的输出与改动前一致。

## Boundaries

- **Always**：只改 baton 条目的 `ref`，或插入一条 baton 条目；同步命令以 `<dir>` 为工作目录；每一步的结果写进 JSON。
- **Ask first**：新增依赖（如 JSONC 解析库）；修改用户的 `delete`、`targets` 或 MCP 配置；删除用户目录下的任何文件。
- **Never**：重新序列化用户的 `rulesync.jsonc`；执行 `rulesync install --update`；改动其他 source 条目；同步失败时卸载插件。

## Success Criteria

1. `npm test` 在 ubuntu、macOS、Windows 上全部通过，Testing Strategy 列出的用例都存在。
2. 用带注释的真实配置（本机 `~/.aiglobal/rulesync.jsonc` 的副本）运行 D4：`diff` 只显示 baton 条目的那一处改动。
3. 本机实测：`baton install --via rulesync --rulesync-dir ~/.aiglobal --sync-command "./sync.sh --install"` 之后：
   - `~/.aiglobal/rulesync.lock` 里 baton 条目的 `requestedRef` 为 `v<CLI 版本>`；
   - `.rulesync/skills/.curated/baton-rescue/SKILL.md` 与该 tag 下的 `skills/baton-rescue/SKILL.md` 一致（含 `Known facts`）；
   - Claude Code、Codex、Cursor、AGY 里都没有 baton 插件，各家 skill 目录里只有一份 `baton-rescue`。
4. 本机实测 `baton update`（可用 `--skip-global` 配合本地构建的 CLI 版本模拟）：`ref` 变为新版本，各家 skill 同步更新。
5. 非交互、不带 `--via` 的 `install`、`update`、`uninstall`，命令序列与改动前一致；JSON 输出除 D10 新增的 `channel: "plugin"` 字段外与改动前一致。
6. `docs/reference.md`、`docs/reference.zh-CN.md` 写明：判定顺序、新参数、`ref` 写入规则、同步命令必须包含 `rulesync install`、MCP 需要用户自己在 rulesync 里声明（给出片段 `"baton": { "command": "baton", "args": ["mcp"] }`）、切换渠道后的手动清理。

## Out of Scope (Deferred)

- **代写 MCP 声明**：用户的 MCP 可能分布在多个 input root（如 `.rulesync.local/`），baton 无法可靠判断写在哪里。V1 只在文档里给出片段。
- **清理孤儿 skill**：`"delete": false` 时，改名或删掉的 skill 会留在各家目录。V1 的 skill 名单不变，等 baton 发布中真的出现改名或删除时再处理。
- **按宿主混用渠道**（部分宿主走插件、部分走 rulesync）：V1 二选一，未覆盖的宿主只给 warning。
- **会话缓存旧 skill 的检测**：见 #119，两种渠道都存在，单独处理。
- **自动探测 `~/.aiglobal` 以外的全局配置目录**：rulesync 没有固定位置，交互式提问已经覆盖。
- **`setup` 改名为 `baton-setup`**：插件里是带命名空间的 `/baton:setup`，经 rulesync 分发后变成通用名 `setup`，可能和其他 source 同名。V1 只在文档里说明。

## Open Questions

无。

已决定（用户 2026-11-30）：

1. 交互式探测只认 `~/.aiglobal`（D2），其他目录用 `--rulesync-dir` 或交互提问时手动输入。
2. 切换到 rulesync 渠道时，同步成功后自动卸载记录里的插件（D6 第 5 步）。
3. 非交互的 `--via rulesync` 在 baton 条目不存在时自动插入（D4）。
4. 本机 `~/.aiglobal` 里"baton 走插件"的规则（`global.md`、`SETUP-GUIDE.md`、其 `SPEC.md`）在本 spec 落地后单独修改，不属于本 spec。
