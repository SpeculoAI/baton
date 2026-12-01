# Implementation Plan: rulesync 分发渠道

Source spec: `SPEC-rulesync-channel.md`
Task list: `tasks/todo.md`

## Overview

在 `baton install` / `update` / `uninstall` 里增加可选的 rulesync 渠道：用户确认后，baton 把全局 rulesync 配置里 baton source 的 `ref` 钉到 CLI 版本，并执行用户的同步命令，不再安装各家插件。没有选择 rulesync 渠道时，所有命令的行为和输出保持不变。

## Architecture Decisions

- **新模块 `src/rulesync-channel.ts` 只放纯逻辑**：定位并修改 baton 条目（`setBatonRef`）、读取全局配置（`global`、`targets`）、探测 `~/.aiglobal`。不启动进程，便于表格测试。进程调用留在 `src/install.ts`，沿用现有的 `input.spawn` 注入方式。
- **JSONC 定点修改用"等长掩码"**：先把原文中的注释和字符串内容替换成等长的占位字符，在掩码文本上做括号匹配、找键；再按相同下标在原文上替换 `ref` 的值或插入文本。原文其余字节不变。不引入 JSONC 解析库（spec Boundaries：新增依赖须先问）。
- **渠道记录与主机记录共存于 `installed.json`**：`readInstalled` 的签名不变（返回 `hosts`），新增 `readChannel` / `writeChannel` 读写 `rulesync_source`。现有 `writeInstalled` 改为保留文件里已有的 `rulesync_source`，防止插件路径的写入把渠道记录冲掉。
- **rulesync 分支在 `runInstall` 内部完成**：cli 层只负责解析参数和交互提问，把结果（`via`、`dir`、`syncCommand`）传给 `runInstall`。这样 JSON 输出、`--dry-run`、退出码都走现有的统一出口。
- **同步命令用 `shell: true` 执行，超时 10 分钟，超时后杀掉进程组**：复用 `defaultSpawn` 和 `killGroup` 的现有逻辑，只把超时参数和 `cwd` 传进去。
- **交互式流程里，渠道问题排在主机多选之前**：选择 rulesync 渠道后不再出现主机多选。`installedAgents` 为空，所以 install 之后不再推荐 `rules init`（用户本来就在用 rulesync）。

## Dependency Graph

```
T1 rulesync-channel 纯函数（setBatonRef、读取配置）
 └── T2 install --via rulesync（非交互主路径）
      ├── T3 从插件切换：自动卸载 + target 覆盖 warning
      ├── T4 update 走 rulesync 渠道
      └── T5 切回插件 + uninstall
           └── T6 交互式探测与提问
                └── T7 文档
                     └── T8 本机实测（需你确认后执行）
```

T3、T4、T5 都改 `src/install.ts` 的同一段代码，按顺序做，不并行。T7 的文档可以在 T2 定下参数后与 T3–T6 并行起草。

## Task List

### Phase 1: 基础
- [ ] Task 1: `src/rulesync-channel.ts` 纯函数和表格测试

### Phase 2: 非交互主路径
- [ ] Task 2: `install --via rulesync` 主路径（参数、写 `ref`、同步、记录、JSON、dry-run）

### Checkpoint A（Task 1–2 之后）
- [ ] `npm test` 通过，`npm run build` 成功
- [ ] 注入 spawn 的测试里，`install --via rulesync` 跑通：文件里只有 `ref` 改变，同步命令在 `<dir>` 执行
- [ ] 非交互、不带 `--via` 的 `--dry-run` 输出与改动前一致
- [ ] 给你过一遍后再继续

### Phase 3: 其余流程
- [ ] Task 3: 从插件切换到 rulesync 时自动卸载插件，并对未覆盖的宿主给出 warning
- [ ] Task 4: `update` 走 rulesync 渠道
- [ ] Task 5: 切回插件渠道，以及 rulesync 渠道的 `uninstall`

### Checkpoint B（Task 3–5 之后）
- [ ] `npm test` 通过
- [ ] spec D6–D10 的每一条都有对应测试

### Phase 4: 交互与文档
- [ ] Task 6: 交互式探测 `~/.aiglobal` 与提问
- [ ] Task 7: 文档（`docs/reference.md`、`docs/reference.zh-CN.md`）

### Checkpoint C（Task 6–7 之后）
- [ ] `npm test`、`npm run build` 通过
- [ ] TTY 下手动走一遍交互流程（临时 HOME，不碰真实配置）

### Phase 5: 实测
- [ ] Task 8: 本机实测（spec Success Criteria 2–4）。会改你的 `~/.aiglobal/rulesync.jsonc` 并卸载插件，执行前先问你

### Checkpoint: Complete
- [ ] spec Success Criteria 1–6 全部满足
- [ ] spec 的 `Status:` 改为 `implemented`

## Risks and Mitigations

| 风险 | 影响 | 应对 |
|---|---|---|
| JSONC 定点修改误伤注释、字符串，或把 baton 字样出现在注释里的情况误判为条目 | 高：会破坏用户的全局配置 | T1 最先做，用表格测试覆盖注释、尾逗号、字符串内的 `SpeculoAI/baton`、多个条目；T8 用真实配置的副本先比对 diff |
| `stripJsonc` 不处理尾逗号，读取 `global`、`targets` 时 `JSON.parse` 失败 | 中 | T1 检查现有 `readRulesyncConfig` 的处理方式并复用；不支持时在掩码阶段去掉尾逗号，加测试 |
| `writeInstalled` 的现有调用把 `rulesync_source` 冲掉 | 中：下次 update 会错走插件渠道 | T2 修改 `writeInstalled`，保留已有字段，并加测试 |
| npm 装到的全局包与 PATH 上的 `baton` 不是同一个（volta、多个 prefix） | 中：钉的版本和宿主实际调用的 CLI 不一致 | 按 spec D5 取 PATH 上 `baton version` 的结果，宿主调用的就是它 |
| 同步命令挂起或非常慢 | 中 | 10 分钟超时并杀进程组；失败时不卸插件，重跑幂等 |
| Windows 上 `shell: true` 走 `cmd.exe` | 低 | 默认命令只用 `&&`，`cmd.exe` 支持；CI 用注入的 spawn 覆盖逻辑 |
| 新参数 `--via`、`--rulesync-dir` 与现有 `--rulesync project\|global\|skip` 名字相近 | 低：用户混淆 | 帮助文本和文档写清两者区别 |

## Open Questions

无。Task 8 执行前会单独问你。
