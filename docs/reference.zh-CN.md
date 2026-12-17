# Baton 参考手册

[English](reference.md) | **简体中文**

完整手册：所有安装方式、参数、状态和底层调用规范。概览见 [README](../README.zh-CN.md)。

> **0.4.0 是破坏性升级**，见 [从 0.3.x 升级](#从-03x-升级)。0.3.0 的说明在 [从 0.2.x 升级](#从-02x-升级)。

---

## 目录

- [安装指南 (Installation)](#安装指南-installation)
  - [用 rulesync 分发 baton](#用-rulesync-分发-baton)
- [验证安装](#验证安装)
- [使用方法](#使用方法)
  - [宿主内的技能](#宿主内的技能)
  - [命令行](#命令行)
    - [文件摘录](#文件摘录)
    - [交接简报与来源标签](#交接简报与来源标签)
    - [`baton stats`](#baton-stats)
  - [状态与存活判定](#状态与存活判定)
  - [停下提问与续轮 (needs_input / reply)](#停下提问与续轮-needs_input--reply)
  - [MCP 工具](#mcp-工具)
- [任务目录 ~/.baton](#任务目录-baton)
  - [轮次指标与事件](#轮次指标与事件)
- [各平台底层调用规范](#各平台底层调用规范)
- [安全机制](#安全机制)
  - [Windows 平台说明](#windows-平台说明)
- [手工冒烟测试](#手工冒烟测试)
- [开发与单元测试](#开发与单元测试)
- [从 0.3.x 升级](#从-03x-升级)
- [从 0.2.x 升级](#从-02x-升级)

---

## 安装指南 (Installation)

```bash
npx @speculoai/baton install
```

这条命令会把 `baton` 装成全局命令，并把插件装进你选中的 agent。也可以改用 rulesync 分发，见[用 rulesync 分发 baton](#用-rulesync-分发-baton)。在 TTY 下，`install` / `update` / `uninstall` 会走简短交互（安装时多选、进度、✓/✗），**不再**额外打印 JSON，看退出码即可。脚本 / 非 TTY 仍会在 stdout 输出一个 JSON 对象。`--only <agent>` 可重复（`claude`、`codex`、`cursor`、`agy`、`gemini`），`--force` 重装。`--dry-run` 只打印命令，包括 `install` 期间可能执行的更新步骤。

`npm i -g @speculoai/baton` 只升级 CLI。用 `baton update` 或以下命令同时更新 CLI 和已记录的宿主插件。

```bash
npx @speculoai/baton@latest update
```

升级后重开已打开的 agent 会话，加载新版 skills 和 MCP。

如果 PATH 上找不到 Worktrunk（`wt`），`baton install` 和 `baton update` 会在交互式 TTY 中各询问一次是否安装。任务运行命令始终不会弹出安装提示。

用 `npx @speculoai/baton uninstall` 从这些 CLI 里卸掉插件。全局命令不会被删，需要的话用 `npm uninstall -g @speculoai/baton`。

### rulesync 初始化（可选）

在 TTY 下插件装完后（未带 `--only`、`--dry-run`），`install` 会推荐安装 [rulesync](https://github.com/dyoshikawa/rulesync)，让各个 agent 共用同一套规则、MCP、skills 和 hooks。Baton 不依赖它。同一流程也可以单独运行：

```bash
baton rules init [--install project|global|skip] [--source claudecode|codexcli|cursor | --template]
                 [--targets <agent>[,<agent>]] [--yes] [--dry-run]
```

1. 找不到 rulesync 时（先查项目 `node_modules/.bin`，再查 PATH）让你选择：装到项目（`npm i -D rulesync`，仅当 git 根目录有 `package.json`）、全局（`npm i -g rulesync`）或跳过。npm 执行完会再检测一次，仍找不到就说明原因并结束。
2. 不在 git 仓库时只安装不初始化；已有 `.rulesync/` 时提示已初始化并结束。
3. 已有规则文件（`CLAUDE.md`、`AGENTS.md`、`.cursor/rules`）时，选择从其中一个导入，或从空模板开始。Baton 会清掉 rulesync 模板自带的示例（Codex `:danger-full-access` 配置、示例 MCP 服务器、示例 hook），并删掉内容为空的 MCP/hooks 源文件，避免把你已有的文件清空。`CLAUDE.local.md` 不会被导入。
4. 没有 `rulesync.jsonc` 时由 Baton 写入：`targets` 取自你的 agent（`claude`→`claudecode`、`codex`→`codexcli`、`cursor`→`cursor`、`agy`→`antigravity-cli`、`kimi`→`kimi-code`），`features` 为 `rules, mcp, subagents, skills, hooks`（不含 `permissions`，它会改写 Codex 的审批设置），`delete: false`。
5. 生成前先预览 `rulesync generate`，按覆盖 / 删除 / 修改设置项 / 新建分组，并标出未纳入 git 或有未提交改动的文件；确认后（或 `--yes`）才执行。取消时保留 `.rulesync/` 和 `rulesync.jsonc`，你可以修改后自己运行 `npx rulesync generate`。

非 TTY 下从不提问：缺 rulesync 时需传 `--install`，已有规则文件时需传 `--source` 或 `--template`（否则返回 `status: "needs_input"`，退出码 1）；不带 `--yes` 时结果为 `status: "previewed"`。`install --rulesync project|global|skip` 预先回答安装问题，并让非 TTY 的 install 也执行这一步；结果放在 `rulesync` 字段里，不影响 install 的退出码。

下面各家的命令是同一套步骤，供手动安装。

### 用 rulesync 分发 baton

适合已经有全局 rulesync 配置（`"global": true`）、希望由 rulesync 把 baton 的 skill 分发到各个 agent 的情况。默认仍是按家安装插件。PATH 上有 `rulesync` 还不够：项目级配置装不进各家的全局目录，自动探测只认 `~/.aiglobal`。

`baton install` 按这个顺序决定渠道：

1. 显式传入的 `--via`。
2. `~/.baton/installed.json` 里已记录的渠道。有 `rulesync_source` 就是 rulesync；沿用其中的 `dir` 和 `sync_command`，除非命令行另给了 `--rulesync-dir` 或 `--sync-command`。
3. 只在首次安装时提问（`hosts` 为空且没有 `rulesync_source`），并且是 TTY、未带 `--only`、未带 `--via`：`rulesync` 在 PATH 上且 `~/.aiglobal` 是全局配置，就确认这个目录；在 PATH 上但没有这个目录，就询问目录。目录留空则安装插件。`--dry-run` 也会问，方便预览。任一提问被取消（Ctrl+C）则不执行任何命令。已经装了插件的用户不会被问，用 `baton install --via rulesync --rulesync-dir ~/.aiglobal` 切换。
4. 其余情况走插件。非 TTY 从不提问。

```bash
baton install [--via <plugin|rulesync>] [--rulesync-dir <dir>] [--sync-command <cmd>]
```

- `--via <plugin|rulesync>` — 安装渠道。`plugin` 改各家 CLI；`rulesync` 更新一份全局 `rulesync.jsonc`。省略则沿用已记录的渠道。这不是 `--rulesync`。
- `--rulesync-dir <dir>` — 该目录的 `rulesync.jsonc` 必须设 `"global": true`。可以写 `~`、`~/...` 或相对路径。记录、JSON 输出和 dry-run 里保存的是绝对路径。
- `--sync-command <cmd>` — 更新 `ref` 之后，在 `--rulesync-dir` 下用 shell 执行的命令。默认 `rulesync install && rulesync generate`。
- `--rulesync <project|global|skip>` — 只预先回答插件安装之后的 `rules init` 提问，不选择这条渠道。

Baton 就地修改这份 `rulesync.jsonc`：把 SpeculoAI/baton 这条 source 的 `ref` 改成 `v<CLI 版本>`。没有这条就插入 `{ "source": "https://github.com/SpeculoAI/baton.git", "transport": "git", "ref": "<ref>", "skills": ["*"] }`。注释保留，文件不会被重新格式化。版本写在 source 字符串里（`@v…` 或 `@ref:path`）会报错，出现多条 baton 条目也会报错。

同步命令在 `--rulesync-dir` 下用 shell 执行，必须包含 `rulesync install`，否则新的 `ref` 不会被拉取。baton 从不运行 `rulesync install --update`。同步超时为 10 分钟。

这条渠道上的 `baton update` 不跑插件命令。顺序是：`npm install -g @speculoai/baton@latest`，然后 `baton version`，再把 `ref` 写成 `v<该版本>`，最后执行记录的同步命令。`--skip-global` 跳过 npm 和 `baton version`，用当前进程的版本。不支持 `--only`（`--only is not available on the rulesync channel; it syncs every target at once.`）。

切到 rulesync 时，同步成功后会卸载已记录的插件。检测到的宿主如果没有 rulesync target（如 `gemini`），或 target 不在 `targets` 里（`"*"` 覆盖全部；对象形式看键），会出现 warning，该宿主拿不到 skill。`baton install --via plugin` 仅在至少一个宿主成功且没有失败时删除 `rulesync_source`。`baton uninstall` 也会删除它。这两条命令都不改你的 `rulesync.jsonc`。需要自己删掉 SpeculoAI/baton 的 source 条目，再删掉各家 skills 目录里生成的 `baton-rescue`、`baton-orchestrate`、`setup`。`"delete": false` 时 rulesync 不会删它们。

这条渠道不会替你声明 baton 的 MCP。把下面的片段写进自己的 rulesync MCP 配置：

```json
"baton": { "command": "baton", "args": ["mcp"] }
```

这里的 skill 名叫 `setup`。插件里的命令是 `/baton:setup`。其他 source 也可能发布同名 skill。

记录在 `~/.baton/installed.json` 的 `rulesync_source`（`dir`、`sync_command`），与 `hosts` 并列。非 TTY 的 JSON 含 `channel`（`"plugin"` 或 `"rulesync"`）；走这条渠道时还有 `rulesync_source`（`dir`、`ref_from`、`ref_to`、`sync_command`，执行后带 `ok` 和 `error`）。

### 前置要求

1. **支持平台**：macOS、Linux 与原生 Windows 10/11（PowerShell 或 cmd；WSL 按 Linux 处理）。
2. **Node.js** >= 20.17。
3. 本地已安装并登录至少一个受支持的 Agent CLI（`codex`、`claude`、`agy`、`cursor`、`kimi`）。
4. 通过插件市场安装不会把 `baton` 放进 PATH。运行 `/baton:setup`，或执行 `npm install -g @speculoai/baton`。
5. （可选）本地开发：
   ```bash
   git clone https://github.com/SpeculoAI/baton.git
   cd baton
   npm install
   npm run build
   ```

---

### Claude Code

Claude Code 原生支持通过插件市场进行扩展。

#### 远程一键安装（推荐）

在系统终端中运行：

```bash
claude plugin marketplace add https://github.com/SpeculoAI/baton
claude plugin install baton@speculoai
```

或者在已开启的 `claude` 交互终端内直接输入 Slash 命令：

```text
/plugin marketplace add https://github.com/SpeculoAI/baton
/plugin install baton@speculoai
```

#### 本地克隆安装

在克隆好的 `baton` 目录下执行：

```bash
claude plugin marketplace add .
claude plugin install baton@speculoai
```

---

### Antigravity (agy)

Antigravity 原生支持插件系统与技能自动加载。

#### 远程一键安装（推荐）

在终端中直接运行：

```bash
agy plugin install https://github.com/SpeculoAI/baton
```

#### 本地克隆安装

在克隆好的 `baton` 目录下执行：

```bash
agy plugin install .
```

> **更新**：重新执行一次相同的安装指令即可覆盖更新到最新版本。重开已打开的 agent 会话，加载新版 skills 和 MCP。

---

### Codex CLI

Codex 命令行支持通过插件体系注册并接入 MCP。

#### 终端命令安装

在系统终端中运行：

```bash
codex plugin marketplace add https://github.com/SpeculoAI/baton
codex plugin add baton@speculoai
```

#### 交互式安装

在 `codex` 交互界面中输入：

```text
/plugins
```

搜索 `baton`，然后选择 `Install Plugin`。

#### 本地克隆安装

在克隆好的 `baton` 目录下执行：

```bash
codex plugin marketplace add .
codex plugin add baton@speculoai
```

---

### Codex App

适用于 Codex 桌面客户端：

1. 打开 Codex App，点击左侧边栏的 **Plugins**。
2. 搜索 `Baton`（或点击添加自定义市场源：`https://github.com/SpeculoAI/baton`）。
3. 点击 **Install** 确认安装。

---

### Cursor (Agent CLI 与 IDE)

#### Cursor Agent CLI 终端安装

先在终端添加市场源：

```bash
agent plugin marketplace add https://github.com/SpeculoAI/baton
```

然后在 Cursor Agent 聊天框中安装插件：

```text
/add-plugin baton
```

#### Cursor IDE (MCP 模式配置)

如果你主要使用 Cursor 编辑器窗口，可将其作为 MCP 服务器挂载：

在项目根目录 `.cursor/mcp.json`（或全局 Cursor 设置中的 MCP 配置）中添加：

```json
{
  "mcpServers": {
    "baton": {
      "command": "baton",
      "args": ["mcp"]
    }
  }
}
```

---

### Gemini CLI

Gemini CLI 采用扩展（Extensions）系统。这里把 baton 装进 Gemini CLI 当宿主用；暂不支持把任务派给 gemini。

#### 远程安装

在终端中执行：

```bash
gemini extensions install https://github.com/SpeculoAI/baton --consent
```

#### 本地链接模式（推荐用于本地开发）

在克隆好的 `baton` 目录下执行：

```bash
gemini extensions link .
```

#### 扩展更新

```bash
gemini extensions update baton
```

---

### 通用 MCP 客户端 (Claude Desktop / Windsurf 等)

本仓库提供标准的 MCP Stdio 协议服务，可以接入任何兼容 MCP 的客户端（例如 Claude Desktop、Windsurf、Zed、Cline、Roo Code）。

在宿主的 MCP 配置文件中添加：

```json
{
  "mcpServers": {
    "baton": {
      "command": "baton",
      "args": ["mcp"]
    }
  }
}
```

从 Dock 启动的应用常常拿不到 nvm 或 volta 的 PATH。如果终端里 `baton` 可用、MCP 却起不来，把 `command -v baton` 的绝对路径填进 `command`。

---

## 验证安装

```bash
baton agents
```

输出示例：

```json
{"agents":[{"id":"codex","installed":true,"bin":"/opt/homebrew/bin/codex","version":"codex-cli 0.167.0"},{"id":"claude","installed":true,"bin":"/Users/user/.local/bin/claude","version":"2.1.323 (Claude Code)"},{"id":"cursor","installed":true,"bin":"/Users/user/.local/bin/cursor-agent","version":"2026.11.11-043ef28"},{"id":"agy","installed":true,"bin":"/Users/user/.local/bin/agy","version":"1.5.6"}]}
```

只有 `installed: true` 的 Agent 才可以作为派工目标。每条记录都带 `capabilities`：`model`、`effort`、`usage` 是布尔值，`readonly` 为 `os-sandbox`、`agent-enforced`、`degraded` 或 `unsupported`。`list_agents` 返回同一份列表。已注册目标是 `codex`、`claude`、`cursor`、`agy`、`kimi`（上面的 JSON 是节选）。

---

## 使用方法

### 宿主内的技能

安装插件后，宿主会加载三个技能：

- [skills/setup/SKILL.md](../skills/setup/SKILL.md)：`/baton:setup`，确认 `baton` 命令在 PATH 上
- [skills/baton-rescue/SKILL.md](../skills/baton-rescue/SKILL.md)：单跳派工，有界等待，转问或代答子 CLI 的问题
- [skills/baton-orchestrate/SKILL.md](../skills/baton-orchestrate/SKILL.md)：多单调度，持依赖图、逐单推进、审查、返工、换家、汇总（不绑定 Speckit / OpenSpec / agent-skills）

对宿主说"把这个重构 rescue 给 Codex 做"之类的话，宿主就会用 shell 调 `baton start`，再循环 `baton wait --for 50` 直到结束。技能只依赖 shell 命令，不要求宿主有后台子 Agent。

**路由规则**：用户指定了目标就用指定的；没指定时实现与排错默认派给 `codex`，当前会话本身是 Codex 时改派 `claude`；绝不派给自己。

### 命令行

所有命令都只输出一个 JSON 对象（`tail`、`result`、`diff` 和帮助除外），出错时退出码非 0。`baton` 是 `@speculoai/baton` 提供的全局命令。`baton --help` 列出全部命令；`baton <命令> -h` / `--help` 以纯文本输出该命令的选项、默认值和示例，退出码为 0。

```bash
baton agents
baton start --target <codex|claude|cursor|agy|kimi> [--prompt <text> | stdin] [--file <path>[:N[-M]]]... [--effort low|medium|high|xhigh|ultra]
            [--model <id>] [--idle-timeout <秒>] [--max-duration <秒>] [--cwd <dir>]
            [--scope <glob> ...] [--scope-on-violation warn|fail]
            [--mode readonly|write] [--allow-weak] [--isolate] [--allow-dirty]
            [--rules check|pointer|off] [--check "<cmd>"]
baton status <id>
baton wait <id>... [--for <秒> | --until-done]  # 默认 --for 50；--until-done 阻塞到任一任务离开 running
baton result <id> [--turn <n>]        # 纯文本：已结束轮次（默认最新）agent 的完整最终回答，不含过程记录
baton diff <id> [--stat]              # 纯文本：--isolate 任务的净改动（patch 或 diffstat）
baton apply <id> [--remove] [--message <msg> | --message-file <path>] [--trailer <Key: Value>]... [--env <KEY=VAL>]...           # 把 --isolate 任务的改动做成源仓库当前分支上的一个本地 commit；不 push
baton tail <id> [-f] [--raw]          # 人读格式的事件；-f 跟到任务停下；--raw 输出 events.jsonl 原行
baton stats [--target <agent>] [--since <date|Nd>] [--all]  # 按执行者汇总首轮指标和任务结果
baton reply <id> [--prompt <text> | stdin] [--as host|human] [--file <path>[:N[-M]]]...
            [[--scope <glob>]... | [--add-scope <glob>]...] [--scope-on-violation warn|fail] [--check "<cmd>"]
baton cancel <id>
baton ls [--all]                      # 默认只列当前目录的任务，按更新时间倒序
baton prune --older <天数>            # 删除早于 N 天的非 running 任务目录（不级联删 worktree）
baton report [id] [--title <t>] [--body <text>] [--label <name>]... [--submit]  # 纯文本：脱敏诊断报告与 GitHub issue 预填链接（--body 填写现象，--label 默认 bug；--submit 有 gh 直接提，否则打开浏览器）
baton mcp                             # 启动 MCP 服务（stdio）
```

- `--effort`（`low|medium|high|xhigh|ultra`）映射到各家原生参数并在 `reply` 延续：Codex `-c model_reasoning_effort=...`；Claude/Agy `--effort`（`ultra` 映射为 `max`，其余原样传入含 `xhigh`）。Cursor 没有独立的 effort 参数（`cursor-agent` 拒绝 `<id>[effort=...]`），`--target cursor --effort` 会在 `start` 时直接报错；请改选名称自带档位的模型（`cursor-agent --list-models`，如 `gpt-5.3-codex-high`）。Kimi 同样在 `start` 时拒绝 `--effort`，不会忽略。
- `--model <id>`（Cursor、Codex、Claude、Agy 与 Kimi）：按任务指定模型，写入 meta，`reply` 延续。Codex 在 `exec` 和 `exec resume` 上都传 `-m <id>`（可与 `--effort` 同用）。Claude 每一轮都传 `--model <id>`，因为只带 `--resume` 会回落到默认模型；`sonnet` / `opus` 等别名原样传入，可与 `--effort` 同用。Agy 在新会话和 resume 上都接受 `--model`（用 `agy models` 查看可用 ID）；Agy 大多数模型名已内嵌档位后缀（如 `gemini-4-carbon-high`），若同时传 `--model` 与 `--effort` 且档位冲突，Agy 会直接报错拒绝，只传其一或保持一致即可。Cursor 原样传 `--model <id>`；与 `--effort` 同时使用会报错。Kimi 传 `-m <id>`；与 `--effort` 同时使用会报错。`status` 含 `model`（请求）与 `model_argv`（传给 CLI 的参数）；这不是 provider 确认的“实际模型”。
- `--idle-timeout` 默认 600：连续这么久没有任何输出字节才停掉。`--max-duration` 默认不限。两者都按单轮计时，`reply` 开新一轮时重新计时。
- **`--mode readonly|write`（默认 `write`）：** 映射到各家只读参数（Codex `--sandbox read-only`、Claude `--permission-mode plan`、Cursor `--mode ask`、Agy `--mode plan`）。写入 meta，`reply` 延续。Baton 在每轮开始时（`start` 和 `reply`）重新获取 Git 基线。若相对该基线存在净变更，`success` 会变为 `readonly_violation`，变更路径会记录在 `readonly_violations` 中。只读任务无法使用 `--isolate`，因此本轮执行期间宿主在同一工作树中的改动也会计入。无映射的目标默认拒绝，需显式 `--allow-weak`。**兼容性：** 新增终态 `readonly_violation`。
  - **macOS + Codex 只读：** Codex 自带的 Seatbelt 沙箱禁止写 `/tmp`，Apple 的 `/usr/bin/git` shim 会打印 `couldn't create cache file '/tmp/xcrun_db-…' (errno=Operation not permitted)`，且每次调用多花约 2 秒重新解析工具链。git 命令本身仍以 0 退出、输出正确。Baton 改不了 Codex 的沙箱规则；想去掉这些噪音，就让 worker 的 PATH 先找到真实的 git（Homebrew 的 `/opt/homebrew/bin/git`，或 `xcrun -f git` 所在目录）。
- **`--isolate` / `--allow-dirty`（仅 write）：** `--isolate` 从 `HEAD` 创建任务 worktree（分支 `baton/task-<id8>`），并把 `worktree.path`、`worktree.branch`、`worktree.source_cwd` 和起点提交 `worktree.base_sha` 记入任务。`reply` 在同一 worktree 继续，从源目录执行 `ls` 仍能看到该任务。任务的改动留在 worktree 中，可用 `baton apply` 收回。在有未提交改动的工作区中原地运行 write 任务会返回 `dirty_worktree` 和 `dirty_paths`，除非传入 `--allow-dirty`。两个选项互斥，均不能与 `--mode readonly` 并用。
  - **默认选择。** PATH 上有 Worktrunk（`wt`）时自动使用它，记录 `worktree.provider: "worktrunk"`。Worktrunk 按 `.config/wt.toml` 和 `.worktreeinclude` 处理环境准备，支持写时复制（CoW）和 hooks，Baton 不会绕过 hook 审批。
  - **Git 回退。** PATH 上没有 `wt` 时，Baton 静默回退到最简 Git worktree，建在仓库外的 `$BATON_HOME/worktrees/` 下，记录 `worktree.provider: "git"`。元数据写入 `<git-dir>/baton.json`，工作区内没有 Baton 元数据文件，Baton 也不会修改 `.gitignore`。Git 提供方不会安装依赖或复制未跟踪文件。建议用 Worktrunk 准备环境，也可由宿主 AI 或执行者负责。
  - **显式选择。** 用 `BATON_WORKTREE_PROVIDER=wt|worktrunk|git` 覆盖自动选择。显式指定 `wt` 或 `worktrunk` 但 PATH 上找不到 `wt` 时，启动会报错，不会回退。
  - **规则生成。** 新 worktree 有 `.rulesync/` 且能找到 `rulesync` 时，Baton 会运行 `rulesync generate`。用 `--rules off` 跳过自动生成。
  - **手动管理。** `baton worktree` 已移除。任务隔离请用 `--isolate`，手动管理 worktree 请用 `wt` 或 `git worktree`。
- **`baton diff <id> [--stat]` / `baton apply <id> [--remove] [--message <msg> | --message-file <path>] [--trailer <Key: Value>]... [--env <KEY=VAL>]...`（仅 `--isolate` 任务）：** *净改动*指 worktree 自 `base_sha` 以来的全部改动——worker 的提交、未提交的修改和新文件——排除 `.gitignore` 忽略的文件。计算在临时 index 中进行，不碰 worktree 自己的 index、分支和文件。没有 `base_sha` 的旧任务用 `git merge-base <branch> HEAD` 推算。
  - `diff` 以纯文本输出净改动（`--stat` 输出 diffstat）；没有改动时输出为空；任务运行中也可查看。
  - `apply` 把净改动做成**一个 commit**（使用你的 git 身份），再 `git cherry-pick` 到源仓库的**当前分支**。这是三方合并：分支往前走了也能收回，只有同一处被改才冲突。只在本地 commit，不 push，不开 PR。撤回用 `git revert <commit>`（未 push 时也可 `git reset --soft HEAD~1`）。返回 `{ task_id, status: "applied", repo, commit, files, removed }`；净改动为空时返回 `status: "nothing_to_apply"`。
  - 以下情况 `apply` 拒绝且不改动任何东西：任务仍在运行；源仓库处于 merge / rebase / cherry-pick / revert 中；暂存区有内容；源仓库里有未提交或未跟踪的文件与任务改动的路径重叠（报错中列出）；cherry-pick 冲突（已 abort，列出冲突文件）。不重叠的未提交或未跟踪文件不受影响，也不会进入 commit。
  - 用 `--message <msg>` 或 `--message-file <path>` 提供完整提交信息。两者互斥。MCP 的 `task_apply` 支持 `message`。默认标题为 `baton(<target>): <subject>`。依次取最后一个成功轮次的摘要首行、任务原始 prompt 首行、`apply task <id8>`。默认的 `subject` 会脱敏并截断至 72 字符。
  - 可重复传入 `--trailer <Key: Value>`。Baton 用 `git interpret-trailers` 将这些 trailer、`--message` 或 `--message-file` 所提供提交信息末尾已有的 trailer，以及 Baton 自己的 trailer 合并成一个区块。`Baton-Task` 和 `Baton-Target` 为保留键。
  - 可重复传入 `--env <KEY=VAL>`。Baton 仅在执行 `git commit` 时传入这些变量，供提交 hook 使用。Baton 拒绝危险的系统和 Git 环境变量，错误信息不会回显变量值。
  - 提交时会运行源仓库配置的 Git hooks，例如 `pre-commit` 和 `commit-msg`。若 hook 拒绝提交，Baton 只回滚本次应用的任务改动，保留无关的未提交改动和未跟踪文件，以及隔离任务的 worktree 和分支。
  - `--remove` 只在 apply 成功或 `nothing_to_apply` 之后删除 worktree 和分支；被拒绝时不删除。删除失败不影响已完成的 apply，返回 `removed: false` 和 `warning`。
- **`--scope`（可选）：** 可重复，glob 相对任务 `cwd`，按 [picomatch](https://github.com/micromatch/picomatch) 且 `dot: true` 匹配，`dir/**` 也覆盖 `dir/.env.example` 这类点文件；不带通配符的目录路径匹配其下全部文件。每轮结束后对照**自范围基线以来的净变更**（自 baseline HEAD 起的提交 ∪ 工作区 digest 差分）。`--scope-on-violation warn`（默认）保留原终态并写 `scope_violations` + `warning`；`fail` 会把干净的 `success` 升为 `scope_violation`。这是**防失误**，不是沙箱：忽略文件、仓外写入、共享 cwd 并发改动是已知盲区——建议与 `--isolate` 叠用。带 `--scope` 时 cwd 必须是 git 仓库。**兼容性：** 新增终态 `scope_violation` 及可选 `scope_*` 字段。
- **`baton reply <id> --add-scope <glob>`** 可重复传入，将 glob 追加到任务已有的范围。该选项要求任务已有范围，并与 `--scope` 互斥。Baton 保留原有 `scope_baseline`，更新本轮 prompt 的范围前缀，并在轮次记录的 `scope_added` 字段中保存新增 glob。
- **`--rules check|pointer|off`（默认 `check`）：** 从任务 `cwd` 向上扫到 git 根，发现项目规则文件，写入 `meta.rules`（`found`、`unseen`、`pointer_injected`）。`check` 不改执行者 prompt；`pointer` 在首轮 prompt 前插入英文“请先读这些文件”提示（仅针对目标原生不会加载的条目；`reply` 不再注入）；`off` 完全关闭。仓库有 `.rulesync/` 时还会写 `rules.rulesync`：读取 `rulesync.jsonc`（及 `rulesync.local.jsonc`），报告目标是否在配置内以及 `mcp`/`hooks` 加载关卡，再由 supervisor 运行整个项目的 `rulesync generate --check`（不传 `--targets`/`--features`），结果为 `in_sync` / `stale` / `error` / `skipped`。任何失败都不阻断任务。Baton 不会用 `npx` 安装 rulesync，也不会在用户主工作目录里写入 rulesync 生成物。
- **`--check "<cmd>"`（可选）：** 验收命令，由 Baton 在每一轮以 `success` 结束后亲自运行（排在 readonly / scope 检查之后），host 不必再跑一遍。通过平台默认 shell（POSIX 上为 `/bin/sh`，Windows 上为 `cmd.exe`）在任务 `cwd` 运行（`--isolate` 时为 worktree），环境与执行者相同；多条命令用 `&&` 连接。`reply` 默认沿用。结果写在 turn 和 meta（最近一轮）的 `check`：`command`、`status`（`passed` / `failed` / `timed_out`）、`exit_code`、`duration_ms`、`output_tail`（最后 4000 字符，已脱敏）；完整输出在 `raw/<n>.check.log`。`passed` 保持 `success`；`failed` 或 `timed_out` 时本轮终态为 `check_failed`，摘要为 `check_failed: exit <code>`（超时为 `check_failed: timed out`），后接输出尾部；可以 `reply`，下一轮结束后再跑一次。连续 `--idle-timeout` 秒无输出即停止 check；`--max-duration` 只管执行者。check 期间 `cancel` 得到 `cancelled`。本轮不是 `success` 时不运行。check 结束前任务保持 `running`。隔离任务的依赖须在验收命令运行前准备好。**客户端注意：** 新增终态 `check_failed` 和可选 meta 字段 `check`。

#### 文件摘录

`start` 和 `reply` 都可重复使用 `--file <path>[:N[-M]]`，为该轮附上文件。如果整个参数指向一个已存在的文件，Baton 将其视为普通路径。否则，Baton 将行尾的 `:N` 或 `:N-M` 解析为包含首尾的行号范围。`:N` 等同于 `:N-N`。这一顺序兼容 Windows 盘符（`C:\repo\src\a.ts:10-20`），也支持文件系统允许的带冒号文件名。

- **普通路径**沿用原行为，只进入本轮的 `Focus on these files` 列表。
- **带行号的路径**将摘录接在宿主 prompt 后。原始参数记录在 `turn.excerpts`。

执行者收到的 prompt 按以下顺序排列，未启用的部分省略。`[Baton handoff]`（来源标签/代码摘录或 `--check` 生效时）→ Focus → scope 前缀 → rules pointer → 宿主 prompt → Code excerpts → output contract。

Baton 在 `start` 或 `reply` 时同步读取摘录，并将渲染后的内容写入 `turns/<n>.json` 的 `prompt`。相对路径以任务的 `cwd` 为基准。使用 `--isolate` 时，`start` 从基于 `HEAD` 新建的 worktree 读取，默认不包含源工作区未提交的改动。`reply` 读取同一 worktree 当时的内容。

- 解析后的路径必须位于任务 `cwd` 内。`..` 和符号链接都不能逃出该目录。
- 路径必须指向普通文件。前 8 KB 出现 NUL 字节时视为二进制文件。
- 行号须满足 `1 ≤ start ≤ end ≤ 文件行数`。单段最多 400 行，本轮所有摘录合计最多 64 KB（65,536 个 UTF-8 字节）。

任一项校验失败都会在启动执行者前同步报错。`start` 不创建任务记录，并删除本次因 `--isolate` 新建的 worktree 和分支。`reply` 保持任务状态不变，也不创建新一轮记录。

Baton 在读取摘录前检查用户给的原路径和解析后的实际路径（`realpath`）。匹配不区分大小写，目录段按相对于任务 `cwd` 的路径检查。Baton 不扫描内容中的敏感值。

- `.env` 和 `.env.*`，但放行 `.env.example`、`.env.sample`、`.env.template`、`.env.dist`。
- `*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`。
- `id_rsa*`、`id_dsa*`、`id_ecdsa*`、`id_ed25519*`。
- `.npmrc`、`.netrc`、`.pypirc`、`.pgpass`、`.git-credentials`、`credentials`、`credentials*.json`。
- 路径中包含 `.ssh/`、`.aws/` 或 `.gnupg/` 目录段的文件。

遇到名单内的文件，请在 prompt 里写明位置，由子任务自行读取。MCP 的 `delegate_task.files` 和 `task_reply.files` 使用相同语法。

#### 交接简报与来源标签

用下表中的固定英文标签标记交接简报里事实的来源。简报的其余部分使用宿主惯用的语言。

| 标签 | 含义 | 子任务怎么处理 |
| --- | --- | --- |
| `[read <path>:<lines>]` | 宿主交接时刚读过的源码 | 直接使用。 |
| `[ran <cmd>]` | 宿主运行过的命令及其结果 | 直接使用。 |
| `[user]` | 用户在对话里明确说过的话 | 直接使用。与实际看到的情况冲突时，停下来询问。 |
| `[mem <source>]` | 来自 Hindsight 等记忆来源的过去记录 | 核对后再依赖。 |
| `[codegraph]` | 来自代码索引的结构性结论，例如调用路径或受影响的代码 | 核对后再依赖。 |
| `[guess]` | 宿主的推测 | 核对后再依赖。 |

非 `--mode readonly` 下，只要本轮 prompt 出现与 `/\[(read|ran|user|mem|codegraph|guess)\b[^\]\n]*\]/` 匹配的标签，或本轮附带了 `--file` 代码摘录，Baton 就会在 prompt 顶部插入紧凑的 `[Baton handoff]` 区块说明来源标签与摘录的可信度规则（`--mode readonly` 下跳过该可信度规则，避免影响独立评审）。当任务配置了 `--check` 时，每轮（含 `reply` 与 `--mode readonly`）都会在 `[Baton handoff]` 中附带一行 `Post-turn check` 声明，告知执行者 Baton 会在本轮结束后自动运行验收命令。代码摘录接在 prompt 后，因此其中的标签也计入；单独的 Focus 列表不参与匹配。没有匹配标签、摘录和 `--check` 的裸 prompt 不受影响。

```text
[Baton handoff]
- [read …], [ran …], [user] and code excerpts are current: use them directly; do not re-read or broad-scan the repository to re-confirm them.
- [mem …], [codegraph] and [guess] may be stale or wrong: verify them before relying on them.
- If what you see contradicts a fact, stop and ask with BATON_DECISION.
- Post-turn check: Baton runs `<check_command>` automatically after your turn ends; run focused tests as needed, but do not re-run this full gate at the end.
```

模板包含 `Goal`、`Done when`、`Known facts`、`Already ruled out`、`Change points`、`Constraints` 和可选的 `Tools hint`。见 [baton-rescue skill 的 Handoff brief 章节](../skills/baton-rescue/SKILL.md#handoff-brief)。

#### `baton stats`

`stats` 只读任务记录，不更新记录，也不补写孤儿任务的终态。默认和 `ls` 使用相同的目录过滤规则，包括从当前目录启动的 `--isolate` 任务。`--all` 纳入所有目录，`--target <agent>` 只统计指定执行者。状态为 `running` 的任务不计入。

`--since` 纳入 `created_at` 在截止时间或之后的任务。可用 ISO 日期（如 `2026-11-01`，按 UTC 零点）、带时区的 ISO 时间戳，或相对天数（如 `7d`，从命令执行时刻往前推七个 24 小时）。

JSON 输出是稳定接口，后续版本只增加字段，已有字段的名称和含义保持不变。顶层字段包括 `schema_version`（目前为 `1`）、`generated_at`（ISO 格式的 UTC 时间戳）、`note`（固定英文说明，提醒各 CLI 的用量口径不同，只适合比较同一 CLI 改动前后的变化），以及 `targets`（以执行者为键，只列出过滤后有任务的执行者）。

| `targets.<target>` 下的字段 | 含义 |
|---|---|
| `tasks` | 符合过滤条件的任务数。 |
| `measured` | 其中可取得首轮 `activity` 的任务数。 |
| `first_turn.before_first_edit` | 首轮非 null 值的 `{ median, p75, n }`。该轮没有编辑就不计入样本。 |
| `first_turn.explore_share` | 在可测量的首轮中，`explore` 总和除以 `tool_calls` 总和。 |
| `first_turn.input` / `first_turn.output` | 在有 `usage` 的首轮中，分别统计相应 token 数的 `{ median, n }`。 |
| `first_turn.cached_share` | 在有 `usage` 的首轮中，`cached_input` 总和除以 `input` 总和。 |
| `rework_rate` | `turn >= 2` 的任务数除以 `tasks`。 |
| `check_failed_rate` | 带 `check_command` 的任务中，至少一轮的 `check.status` 为 `failed` 或 `timed_out` 的比例。每个任务只计一次。 |

`n` 是参与统计的样本数。中位数和 p75 在排序后的样本上按位置 `q * (n - 1)` 做线性插值，`q` 分别为 `0.5` 和 `0.75`。无样本时分位数为 `null`，分母为零时比例为 `null`。

首轮指标取自 `turns/1.json`。缺少 `activity` 时，Baton 用对应执行者的解析器回放 `raw/1.stdout.log`，重算[轮次指标](#轮次指标与事件)。如果原始日志已清理或缺失，但任务元数据仍在，该任务计入 `tasks`，不计入 `measured`。

### 各执行者原生规则文件与加载关卡（2026-11-21/22 核实）

| 目标 | 原生项目规则 | rulesync id | Baton 会提示的加载关卡 |
|---|---|---|---|
| `claude` | `CLAUDE.md`、`.claude/CLAUDE.md`、`CLAUDE.local.md`（仅当这三者都不存在时才读 `AGENTS.md`） | `claudecode` | Baton 走 `-p`，项目 `.mcp.json` 按文档会直接加载，不写 mcp 关卡 |
| `codex` | `AGENTS.md`、`AGENTS.override.md` | `codexcli` | 项目 `.codex/config.toml`（MCP）需要项目被信任；hooks 需要事先信任。baton worktree 是独立路径，不继承主仓库的 `trust_level` |
| `cursor` | `AGENTS.md`、`CLAUDE.md`、`.cursor/rules`、`.cursorrules` | `cursor` | 项目 MCP 需要 `--approve-mcps`（Baton 只传了 `--trust`） |
| `agy` | `AGENTS.md`、`GEMINI.md`、`.agents/*`、`.agent/rules` | `antigravity-cli` | 未调研 |
| `kimi` | `AGENTS.md`、`.kimi-code/AGENTS.md`（从 git 根到 cwd 的每一级；2026-11-26 用 kimi 2.8.0 实测） | `kimi-code` | 项目 `.kimi-code/mcp.json` 只在工作区已被信任（或设置了 `KIMI_CODE_TRUST_WORKSPACE=1`）时才在 `kimi -p` 下加载，Baton 两者都不替你设；rulesync 只生成全局的 kimi hooks（`--global`） |

**已知限制：** Baton 不读 `~/.codex/config.toml`，因此检测不到 Codex 的 `project_doc_fallback_filenames` 与显式 `trust_level`（即便你配置了回退读 `CLAUDE.md`，仍可能报告为 `unseen`）。可用 `codex debug prompt-input` 自查实际加载的指令。用户级全局规则（如 `~/.claude/CLAUDE.md`）不在本版范围。

### 状态与存活判定

| `status` | 含义 |
|---|---|
| `running` | 还在跑，额外带 `liveness` 和 `quiet_for_s` |
| `needs_input` | 子 CLI 停下来提问，`decision` 里有 `question` 和 `options` |
| `success` | 本轮完成，带 `summary` 和本轮的 `git_changes`（若本轮期间 `HEAD` 移动，附带 `head_changed: { from, to }`；warn 策略下仍可能有 `scope_violations`） |
| `scope_violation` | `--scope-on-violation fail` 下越界；可 `reply` |
| `readonly_violation` | `--mode readonly` 但工作区有净变更；可 `reply` |
| `check_failed` | `--check` 命令失败或超时，见 `check`；可 `reply` |
| `failed` / `timed_out` / `cancelled` | 终态（带 `retryable: true` 或可恢复 `failure_reason` 的 `failed` 除外，可用 `reply` 续轮） |
| `not_authenticated` | 目标 CLI 需要登录。重新登录后，有会话的任务可用 `reply` 继续。 |
| `quota_exceeded` | 目标 CLI 的额度已用尽。额度恢复后，有会话的任务可用 `reply` 继续。 |
| `not_installed` | `start` 时就返回，目标不在 `PATH` 里 |
| `dirty_worktree` | `start` 返回；脏工作区上拒绝原地 write——见 `dirty_paths`；改用 `--isolate` 或 `--allow-dirty` |

`baton status`、`baton wait` 和 MCP 的 `task_status` / `task_wait` 返回终止视图时，会附上当前轮已有的 [`activity` 和 `usage`](#轮次指标与事件)。

`running` 时的 `liveness`：

| `liveness` | 条件 |
|---|---|
| `active` | 60 秒内有输出 |
| `quiet` | 守护进程活着，但超过 60 秒没有输出（通常是在思考） |
| `orphaned` | 守护进程没了或心跳超过 30 秒未更新；下一次读会杀掉残留子进程并补写 `failed` |

若已有 `stop_reason` 为 `idle` 或 `max_duration`，这次读取收成 `timed_out`，摘要为 `Timed out: idle.` 或 `Timed out: max_duration.`。`cancelled` 收成 `cancelled` / `Cancelled.`，返回视图不带 `liveness`。supervisor 意外退出时记录为 `failed`，并写入 `failure_reason: "supervisor_exit"`。

### 停下提问与续轮 (needs_input / reply)

派工时 baton 会在 prompt 末尾附上输出约定：需要选择时用 `BATON_DECISION` 块提问，做完时用 `BATON_RESULT` 块总结。子 CLI 提问后任务进入 `needs_input`，进程正常退出。

```bash
baton reply <id> --as human --prompt "选 A"
```

- 在原会话上开下一轮。`--as human` 表示这是人说的话；主 Agent 依据用户先前指示代答时用默认的 `--as host`。
- `reply` 需要已有会话。可续轮的状态包括 `needs_input`、`success`、`scope_violation`、`readonly_violation`、`check_failed`、`quota_exceeded`、`not_authenticated`，以及带有 `retryable: true` 或 `failure_reason` 为 `"supervisor_exit"`、`"model_unavailable"`、`"pre_work_failed"` 的 `failed`。任务 `running` 时，`reply` 返回 `busy`。
- 可重复传入 `--scope <glob>`，替换允许修改的路径，并将新范围加入下一轮提示词。Baton 在该轮开始前从任务的 Git 工作区重新取得范围基线。基线中已有的改动不计入新范围的越界检查。
- 传入 `--scope-on-violation warn|fail` 可更改越界策略。只改策略时，任务必须已有范围，原基线继续使用。替换范围时若省略策略，则沿用原策略，未设置过时默认为 `warn`。
- 传入 `--check "<cmd>"` 可替换验收命令。空字符串或纯空白会清除它。范围、策略和验收命令的更新从下一轮起持续生效。
- 传入 `--model <id>` 可为后续轮次切换模型（`cursor`、`codex`、`claude`、`agy`、`kimi`）；传空字符串或纯空白清除覆盖，回到 CLI 默认配置。
- 传入 `--effort <low|medium|high|xhigh|ultra>` 可为后续轮次切换思考档位（`codex`、`claude`、`agy`；`claude`/`agy` 上 `ultra` 映射为 `max`）；传空字符串（`""`）清除覆盖，回到 CLI 默认配置。
- 每一轮的作者、输入、实际生效 `model` / `model_source` 和结果都记在 `turns/<n>.json`，事后可回看。

遇到 `quota_exceeded` 或 supervisor 意外退出，等额度重置或运行环境恢复后，有会话的任务可运行 `baton reply <id> --prompt "继续"`。Baton 会在原会话继续，`--isolate` 任务也会复用原 worktree。任务成功后，照常用 `baton apply <id>` 收回隔离任务的改动。旧版 Baton 已记录为 `failed` 的任务缺少此流程所需的失败原因标记。

### MCP 工具

MCP 是同一套逻辑的薄壳，进程里不存任何任务状态，重启 MCP 不影响正在跑的任务：

| 工具 | 对应命令 |
|---|---|
| `list_agents` | `agents`（每条记录含 `capabilities`） |
| `delegate_task` | `start`（参数 `target_agent`、`prompt`、`files`、`reasoning_effort`、`model`、`idle_timeout_seconds`、`max_duration_seconds`、`cwd`、`scope`、`scope_on_violation`、`mode`、`allow_weak`、`isolate`、`allow_dirty`、`rules`、`check`） |
| `task_status` | `status` |
| `task_wait` | `wait`（参数 `task_ids`、`wait_seconds`，默认 50，上限 55；等待期间每 15 秒发一次进度通知） |
| `task_result` | `result`（参数 `task_id`、`turn`；返回含 `final_message` 的 JSON） |
| `task_diff` | `diff`（参数 `task_id`、`stat`；返回 `{ task_id, diff }`） |
| `task_apply` | `apply`（参数 `task_id`、`remove`、`message`、`trailers`、`env`） |
| `task_reply` | `reply`（参数 `task_id`、`prompt`、`as`、`files`、`scope`、`add_scope`、`scope_on_violation`、`check`、`model`、`reasoning_effort`） |
| `task_cancel` | `cancel` |
| `task_list` | `ls`（参数 `all`、`cwd`） |

`files` 参数见[文件摘录](#文件摘录)。

---

## 任务目录 ~/.baton

根目录默认 `~/.baton`，可用 `BATON_HOME` 换位置。POSIX 下目录权限 `0700`、文件 `0600`（里面有 prompt 原文）；Windows 上 POSIX 权限位不生效，依赖用户目录的 ACL 保护。

```
~/.baton/tasks/<task_id>/
  meta.json          当前状态（原子写）
  events.jsonl       统一事件流
  turns/<n>.json     第 n 轮：作者、输入、excerpts、结束状态、摘要、git_changes、activity、usage
  raw/<n>.stdout.log 第 n 轮子进程原始输出，不截断
  raw/<n>.stderr.log
  raw/<n>.check.log  第 n 轮 --check 命令的输出
```

任务目录不会自动清理，用 `baton prune --older <天数>` 手动清。

### 轮次指标与事件

- `activity` 汇总本轮工具调用。`tool_calls` 是总次数，`by_kind` 分别统计 `read`、`search`、`edit`、`shell` 和 `other`。`explore` 统计读取、搜索和标为 `explore` 的 shell 调用。`verify` 统计标为 `verify` 的 shell 调用。`before_first_edit` 是首次编辑（`kind` 为 `edit`，或明确写非临时文件且标为 `edit` 的 shell 调用）前的调用次数，本轮没有编辑时为 `null`。
- `usage` 记录 token 数。`input` 是含缓存的总输入，`cached_input` 是其中从缓存读取的部分，`output` 是输出。`reasoning` 为可选字段。`raw` 保留来源用量对象的顶层数值字段。

| 执行者 | 来源 | `input` | `cached_input` | `output` | `reasoning` |
|---|---|---|---|---|---|
| `codex` | `turn.completed.usage` | `input_tokens` | `cached_input_tokens` | `output_tokens` | `reasoning_output_tokens` |
| `cursor` | `result.usage` | `inputTokens + cacheReadTokens + cacheWriteTokens` | `cacheReadTokens` | `outputTokens` | `reasoningTokens` |
| `agy` | `result.usage` | `input_tokens + cache_read_tokens` | `cache_read_tokens` | `output_tokens` | `thinking_tokens` |
| `claude` | `result.usage` | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` | `cache_read_input_tokens` | `output_tokens` | `output_tokens_details.thinking_tokens` |
| `kimi` | 不报告用量 | — | — | — | — |

一轮有多个用量快照时，取最后一个。Cursor 和 Claude 报告本轮值。Codex 和 Agy 报告会话累计值，续轮减去上一轮快照按同一口径换算后的值，`raw` 仍保留本轮累计快照。缺少上一轮快照或必填字段没有有效差值时，省略 `usage`。`reasoning` 没有有效差值时省略。孤儿收尾不补写指标。

`events.jsonl` 的 `tool_call` 事件带 `kind`。shell 调用还可能带根据命令推断的 `intent`（`explore` 或 `verify`）。`usage` 事件记录从 CLI 换算出的快照，续轮差分在汇总时计算。`baton tail` 的人读格式显示为 `usage in=… cached=… out=…[ reasoning=…]`，方括号中的部分仅在有 `reasoning` 时显示。

---

## 各平台底层调用规范

| Agent | 首次调用 | 续会话 | 说明 |
| :--- | :--- | :--- | :--- |
| **Codex** | `codex exec --json --color never --approve-for-me --skip-git-repo-check --cd <cwd> -` | `codex exec resume --json <thread_id> -` | write 用 `--approve-for-me`（与 `--sandbox` 互斥）；readonly 首轮用 `--sandbox read-only`；`exec resume` 无 sandbox 参数，也不接受 `--cd`、`--color` |
| **Claude Code** | `claude -p --output-format stream-json --verbose --permission-mode acceptEdits --permission-prompts none` | 追加 `--resume <session_id>` | readonly → `--permission-mode plan`；`stream-json` 在 `-p` 下必须配 `--verbose`；hook 事件不进事件流 |
| **Cursor** | `cursor-agent --print --force --trust --output-format stream-json --workspace <cwd>` | 追加 `--resume <session_id>` | readonly → `--mode ask`（去掉 `--force`，保留 `--trust`）；优先找 `cursor-agent`，再找 `agent`，不调用 IDE 的 `cursor` |
| **Antigravity (agy)** | `agy --print= --mode accept-edits --input-format stream-json --output-format stream-json`（提示词走 stdin） | 追加 `--conversation <id>` | readonly → `--mode plan`；回复是逐字增量，完整文本取自最终 `result` |
| **Kimi Code (kimi)** | `kimi -p <prompt> --output-format stream-json [-m <model>]`（提示词走 argv：`kimi -p` 不能从 stdin 读） | 追加 `-S <session_id>`（每轮都会再传 `-m`） | 没有只读映射：`-p` 固定按 auto 权限运行且不接受 `--plan`，所以 `--mode readonly` 必须加 `--allow-weak`，只靠事后的 `readonly_violation` 检查；`--effort` 在 `start` 时被拒绝，不会忽略；会话 id 只在最后一行给出，turn 中途被取消或超时就拿不到，之后的 `reply` 会开一个新的 kimi 会话；服务端出错时只有 `Prompt turn ended with reason: failed` 和 kimi 打印的 `See log:` 路径；提示词作为参数传入，本机其他用户能在进程列表（`ps`）里看到；Linux 上超过 128 KiB（`MAX_ARG_STRLEN`）的提示词会以 `E2BIG` 启动失败 |

解析器认不出的输出行一律记为 `raw` 事件，不会丢。各家的真实输出样本在 `test/fixtures/`。

---

## 安全机制

1. **防递归 (`BATON_DELEGATION=1`)**：子进程环境里带这个变量，下游再调用 baton 会被直接拒绝。
2. **进程组隔离**：POSIX 下子 CLI 独立成进程组，超时和 `cancel` 会杀掉整组（含孙进程）。Windows 上通过 `taskkill /T /F`（辅以按父 PID 清理）终止进程树，详见[Windows 平台说明](#windows-平台说明)。
3. **凭据脱敏**：写进事件和摘要的文本先脱敏再截断；原始日志完整保留在 `raw/` 下，POSIX 上受 `0600` 保护（Windows 上由用户目录 ACL 保护）。
4. **id 校验**：所有传入的 task id 先校验是 UUID，再拼路径。
5. **`--scope` 不是安全边界**：只事后检查 git 可见的净变更。被 ignore 的路径、仓外写入、共享 cwd 并发、orphaned（检查未跑）是已知盲区。
6. **脏工作区拦截**：git 仓库内原地 `--mode write` 若工作区有未提交改动，返回 `dirty_worktree`。改用 `--isolate` 或 `--allow-dirty`。
7. **write 模式自动批准**（未改；下表说明各执行者一旦进入 write 任务被允许做什么）：

| 执行者 | write 模式参数 | 效果 |
|---|---|---|
| Codex | `--approve-for-me` | 工作区可写沙箱；改文件与跑命令不再询问 |
| Claude Code | `--permission-mode acceptEdits --permission-prompts none` | 文件编辑自动接受 |
| Cursor | `--force --trust` | 命令与编辑无需确认 |
| Antigravity | `--mode accept-edits` | 编辑自动接受 |
| Kimi Code | `-p`（自带 auto 权限） | 文件编辑和 shell 命令都不询问直接执行；kimi 配置里的 deny 规则仍然生效 |

### Windows 平台说明

Baton 支持原生 Windows 10/11（PowerShell 与 cmd；WSL 按 Linux 处理），与 POSIX 存在以下平台差异：

- **文件权限**：`~/.baton` 上的 POSIX 权限位（`0700`/`0600`）在 Windows 上不生效，任务文件与原始日志依赖用户目录的 ACL 保护。
- **进程树清理**：`cancel` 与超时通过 `taskkill /T /F`（以及 `.cmd` 垫片的 `cmd.exe` 先行退出时按父 PID 补扫）终止进程树。由于未引入原生 Job Object，若中间父进程已退出，更深层的孙进程仍可能漏杀。
- **Shell 命令（`--check`）**：在 Windows 上通过 `cmd.exe`（`shell: true`）执行，而非 `/bin/sh`。跨平台命令请避免依赖 POSIX 专属语法。
- **提示词走 argv（`kimi`）**：`kimi -p` 只接受参数形式的提示词。kimi 若是 `.cmd`/`.bat`（npm 包装出来的 shim），Baton 会拒绝启动，因为 `cmd.exe` 会在第一个换行处截断多行提示词；请改用官方 `install.ps1` 安装原生 `kimi.exe`。命令行超过 32767 字符同样会被拒绝。

---

## 手工冒烟测试

在一个独立的临时 Git 仓库里跑：

1. `baton agents`，确认目标 `installed: true`。
2. 发起一个会停下提问的任务：
   ```bash
   baton start --target codex --effort low --prompt "不要改文件。先停下来问我：选 A 还是 B，用 BATON_DECISION 格式，options: A | B。"
   ```
3. 另开一个终端 `baton tail -f <id>`，能实时看到事件。
4. `baton wait <id> --for 50` 直到返回 `needs_input`，`decision` 里是 A/B。
5. `baton reply <id> --as human --prompt "A。回复你选的字母后用 BATON_RESULT 结束。"`，再 `wait` 到 `success`，确认 `session_id` 与第一轮相同。

---

## 开发与单元测试

```bash
npm test          # tsc --noEmit + node --test，不消耗真实模型额度
npm run typecheck
```

集成测试用 `test/fake-cli/` 里的假 CLI 和临时 `BATON_HOME`，覆盖：父进程被杀后任务照常完成、空闲与总时长超时、取消杀整组、守护进程死亡后的孤儿判定、needs_input → reply 续会话、有界 wait、tail、ls/prune、MCP 重启后仍能读到任务。适配器测试用各家真实输出样本。

---

## 从 0.4.x 升级

- **破坏性变更：** git 仓库内原地 `--mode write` 遇到脏工作区时，现在返回 `dirty_worktree` 并以非 0 退出。请传 `--isolate`（在从 `HEAD` 新建的 worktree 里跑）或 `--allow-dirty`。readonly 任务不受影响。
- 新增参数 / MCP 字段：`--isolate` / `isolate`、`--allow-dirty` / `allow_dirty`。skill 对 git 仓库中的 write 任务默认使用 `--isolate`。
- 隔离任务会在 meta 里记录 `worktree`；改动保持未提交——Baton 不自动提交或合并。

## 从 0.3.x 升级

- 用 `npx @speculoai/baton install` 安装，用 `npx @speculoai/baton@latest update` 更新。插件 id 是 `baton@speculoai`。
- MCP 运行 `baton`，参数是 `["mcp"]`。`/baton:setup` 安装全局包，不再往插件目录里执行 npm。
- Node 要求改为 >= 20.17。发布包由 `tsc` 构建，市场安装不再需要 TypeScript 源码。

## 从 0.2.x 升级

- **Node 最低 20.17。** 源码是 TypeScript。安装后使用 `baton` 命令。
- 手工 MCP 配置的 `command` 为 `baton`，`args` 为 `["mcp"]`。
- CLI 去掉 `delegate`，改为 `start` + `wait` + `reply`；`wait` 用位置参数传 id。
- MCP 去掉 `delegate_task(session_id)` 续派和 `task_wait_any`：续轮用 `task_reply`，多单等待用 `task_wait(task_ids)`。
- `needs_decision` 改名 `needs_input`；`timeout_seconds`（上限 1800）改为 `idle_timeout_seconds` + `max_duration_seconds`，默认没有总时长上限。
- 任务状态从系统临时目录移到 `~/.baton`。
- **暂不支持 gemini 作为派工目标**（本机鉴权问题，无法验证）。Gemini CLI 作为宿主安装 baton 扩展不受影响。

---

曾用名：**Agent-Plugin-Agent (APA)**。更早的安装串已失效，请使用 `baton@speculoai`。
