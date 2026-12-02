---
root: true
targets: ["*"]
description: "Baton project rules and quality gates"
globs: ["**/*"]
---

# Project Rules: Baton

Read [CONSTRAINTS.md](CONSTRAINTS.md) before writing code. Do not weaken it to make a change pass.

## Tech Stack
- Node.js >=20.17 (dev/CI Node 24, published `dist/` compatible with Node 20.17), TypeScript 7 (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`), ESM.
- Validation & quality gates: `zod`, `oxlint` (`--type-aware` via `oxlint-tsgolint`), `oxfmt`, `knip`, Node native `node --test` + `--experimental-test-coverage`, `gitleaks`, `osv-scanner`.

## Commands
- Fast gate (edit loop / pre-commit, <= 10s): `npm run check:fast`
- Task gate (before handing work back, <= 90s): `npm run check:task`
- Full gate (CI): `npm run check:full`
- Build (emits `dist/cli.js` + `dist/package.json`): `npm run build`
- Format: `npm run format`

## Architecture & Coding Standards
- Detailed conventions (directory layering <= 7 files/dir, `test/` mirroring `src/`, `#src/` subpath imports banning `../`, single source of truth for CLI adapter capabilities, Zod at all trust/persistence boundaries, test `BATON_HOME` isolation): see [docs/rules/coding-standards.md](docs/rules/coding-standards.md).
- `Adapter.capabilities` (`AdapterCapabilities`) is mandatory for every registered CLI. CLI and MCP command input goes through `src/core/command-schemas.ts` (`parseCommandInput`).
- Oxlint rule `baton/no-per-target-branch` forbids `===` / `!==` / `==` / `!=` and `switch` branches on `ADAPTER_IDS` literals in `src/core/`, `src/cli.ts`, and `src/mcp.ts`.
- After completing a Spec, delete in-progress `SPEC-*.md` and `tasks/*` files before final PR merge (git history preserves them).
- Quality bar, coverage ratchets, and active exceptions: see [CONSTRAINTS.md](CONSTRAINTS.md).
- After cloning, enable local hooks once: `git config core.hooksPath .githooks`.
