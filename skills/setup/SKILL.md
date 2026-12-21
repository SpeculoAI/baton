---
name: setup
description: >-
  Ensure the baton command is on PATH so skills and MCP can call it. Use when
  the user runs /baton:setup, when baton is not found, or when a GUI host
  cannot see the npm global bin.
---

# Baton Setup

The runtime comes from the npm package `@speculoai/baton`. A marketplace install does not put `baton` on PATH. This skill checks the command and installs it globally when it is missing.

Baton needs **Node.js >= 20.17**. If Node is older, stop and tell the user to upgrade. Do not run npm inside the plugin directory or inside the user's project.

## Check

```bash
baton version
```

If this prints `{"version":"..."}` at baton **0.9.2** or newer, show the version and stop. Do not reinstall.

If the version is older, the plugin's skills and MCP expect commands the CLI does not have. Ask once, then run `npm install -g @speculoai/baton@latest` and show the new version.

If the shell reports that `baton` is missing, ask once. Use AskUserQuestion when it exists. Put install first:

- `Install the baton command (Recommended)`
- `Skip for now`

If they skip, stop. If they install:

```bash
npm install -g @speculoai/baton
baton version
```

Show the version. Do not start MCP yourself.

## Optional Worktrunk for isolation

When Worktrunk (`wt`) is missing from PATH, `baton install` and `baton update` each ask once in an interactive TTY whether to install it. Runtime commands never prompt to install it. With `--isolate`, Baton uses Worktrunk when available and otherwise silently falls back to a minimal Git worktree under `$BATON_HOME/worktrees/`. Prefer Worktrunk if the project needs dependency installation or other environment setup in isolated tasks. See the provider options in [baton-rescue](../baton-rescue/SKILL.md#isolation-providers).

## GUI hosts

Apps launched from the Dock, such as the Cursor IDE, often do not inherit an nvm or volta PATH. If `baton version` works in a terminal but MCP cannot start, put the absolute path from `command -v baton` into that app's MCP config as `command`, with args `["mcp"]`.

## After the command works

Reload the plugin (new session) so MCP picks up tools. Then:

- One bounded handoff → `baton-rescue` (supports `--scope`, `--isolate`, Cursor/Codex/Agy/Kimi `--model`)
- Several jobs / dependencies / review → `baton-orchestrate`
