import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveWriteSafety } from "#src/core/tasks";
import { dirtyPaths } from "#src/git/git";
import { sandbox, exec, cli, fakeBin } from "#test/helpers";

function gitInit(cwd: string) {
  const git = (args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git(["init"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  fs.writeFileSync(path.join(cwd, "keep.txt"), "keep\n");
  git(["add", "keep.txt"]);
  git(["commit", "-m", "init"]);
}

function tempRepo(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-iso-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gitInit(dir);
  return dir;
}

test("dirtyPaths: tracked + untracked; ignored excluded; sorted", (t) => {
  const dir = tempRepo(t);
  fs.writeFileSync(path.join(dir, "keep.txt"), "changed\n");
  fs.writeFileSync(path.join(dir, "z-new.txt"), "n\n");
  fs.writeFileSync(path.join(dir, "a-new.txt"), "n\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "secret.bin\n");
  fs.writeFileSync(path.join(dir, "secret.bin"), "x");
  const paths = dirtyPaths(dir);
  assert.deepEqual(paths, [".gitignore", "a-new.txt", "keep.txt", "z-new.txt"]);
});

test("dirtyPaths: non-git returns null", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-nongit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(dirtyPaths(dir), null);
});

test("resolveWriteSafety: readonly forbids isolate/allowDirty; both together forbidden", () => {
  assert.throws(() => resolveWriteSafety("readonly", true, false), /only for --mode write/);
  assert.throws(() => resolveWriteSafety("readonly", false, true), /only for --mode write/);
  assert.throws(() => resolveWriteSafety("write", true, true), /cannot be combined/);
  resolveWriteSafety("write", false, true);
  resolveWriteSafety(undefined, false, true);
});

test("start: dirty tracked file → dirty_worktree, no task dir", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "dirty\n");
  const result = await exec(
    process.execPath,
    [cli, "start", "--target", "codex", "--prompt", "hi"],
    { cwd: s.cwd, env: s.env },
  ).catch((e: NodeJS.ErrnoException & { stdout: string }) => e);
  assert.ok(result && "stdout" in result);
  const body = JSON.parse((result as { stdout: string }).stdout);
  assert.equal(body.status, "dirty_worktree");
  assert.ok(body.dirty_paths.includes("keep.txt"));
  assert.match(body.summary, /--isolate/);
  assert.match(body.summary, /--allow-dirty/);
  assert.match(body.summary, /HEAD/);
  assert.equal((result as { code?: number }).code ?? 1, 1);
  assert.equal(fs.existsSync(path.join(s.home, "tasks")), false);
});

test("start: untracked file → dirty_worktree", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "extra.txt"), "x\n");
  await assert.rejects(
    () =>
      exec(process.execPath, [cli, "start", "--target", "codex", "--prompt", "hi"], {
        cwd: s.cwd,
        env: s.env,
      }),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "dirty_worktree");
      assert.ok(body.dirty_paths.includes("extra.txt"));
      return true;
    },
  );
});

test("start: ignored-only → runs", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, ".gitignore"), "secret.bin\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: s.cwd });
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "ignore"],
    { cwd: s.cwd },
  );
  fs.writeFileSync(path.join(s.cwd, "secret.bin"), "x");
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  assert.equal(started.status, "running");
  await s.until(started.task_id);
});

test("start: clean tree → runs in place", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  assert.equal(started.status, "running");
  const done = await s.until(started.task_id);
  assert.equal(done.status, "success");
  assert.equal(done.allow_dirty, undefined);
});

test("start: --allow-dirty on dirty tree → runs; meta.allow_dirty", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "dirty\n");
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--allow-dirty");
  assert.equal(started.status, "running");
  assert.equal(s.meta(started.task_id).allow_dirty, true);
  await s.until(started.task_id);
});

test("start: --allow-dirty on clean / non-git → no-op ok", async (t) => {
  const s = sandbox(t);
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--allow-dirty");
  assert.equal(started.status, "running");
  await s.until(started.task_id);

  const s2 = sandbox(t);
  gitInit(s2.cwd);
  const started2 = await s2.run("start", "--target", "codex", "--prompt", "hi", "--allow-dirty");
  assert.equal(started2.status, "running");
  await s2.until(started2.task_id);
});

test("start: --allow-dirty --mode readonly → failed", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  await assert.rejects(
    () =>
      exec(
        process.execPath,
        [
          cli,
          "start",
          "--target",
          "codex",
          "--prompt",
          "hi",
          "--mode",
          "readonly",
          "--allow-dirty",
        ],
        { cwd: s.cwd, env: s.env },
      ),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "failed");
      assert.match(body.summary, /only for --mode write/);
      return true;
    },
  );
});

test("start: readonly on dirty tree → not blocked", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "dirty\n");
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--mode", "readonly");
  assert.equal(started.status, "running");
  await s.until(started.task_id);
});

test("start: non-git write → warning each turn; reply keeps it", async (t) => {
  const s = sandbox(t);
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  assert.equal(started.status, "running");
  const done = await s.until(started.task_id);
  assert.match(done.warning || "", /cannot be tracked/i);
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "BATON_RESULT\nsummary: again\nBATON_END" } })}\n`,
  );
  const cont = await s.run("reply", started.task_id, "--prompt", "more");
  const done2 = await s.until(cont.task_id, (m) => m.status !== "running" && m.turn >= 2);
  assert.match(done2.warning || "", /cannot be tracked/i);
});

test("start: git write → no non-git warning", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const started = await s.run("start", "--target", "codex", "--prompt", "hi");
  const done = await s.until(started.task_id);
  assert.doesNotMatch(done.warning || "", /cannot be tracked/i);
});

test("外部 Git 工作树可直接启动任务，并检查所有未跟踪文件", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  const worktree = path.join(s.home, "external");
  execFileSync("git", ["worktree", "add", "--detach", worktree], { cwd: s.cwd });
  const args = ["start", "--target", "codex", "--prompt", "hi", "--cwd", worktree];
  const started = await s.run(...args);
  await s.until(started.task_id);
  fs.writeFileSync(path.join(worktree, ".baton-worktree.json"), "{}");
  fs.writeFileSync(path.join(worktree, "extra.txt"), "x");
  await assert.rejects(s.run(...args), (error: { stdout: string }) => {
    const body = JSON.parse(error.stdout);
    assert.equal(body.status, "dirty_worktree");
    assert.deepEqual(body.dirty_paths, [".baton-worktree.json", "extra.txt"]);
    return true;
  });
});

test("start: .baton-worktree.json in main repo still counts as dirty", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, ".baton-worktree.json"), "{}\n");
  await assert.rejects(
    () =>
      exec(process.execPath, [cli, "start", "--target", "codex", "--prompt", "hi"], {
        cwd: s.cwd,
        env: s.env,
      }),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "dirty_worktree");
      assert.ok(body.dirty_paths.includes(".baton-worktree.json"));
      return true;
    },
  );
});

test("start: dirty_paths capped at 50", async (t) => {
  const s = sandbox(t);
  gitInit(s.cwd);
  for (let i = 0; i < 60; i++)
    fs.writeFileSync(path.join(s.cwd, `f${String(i).padStart(2, "0")}.txt`), "x\n");
  await assert.rejects(
    () =>
      exec(process.execPath, [cli, "start", "--target", "codex", "--prompt", "hi"], {
        cwd: s.cwd,
        env: s.env,
      }),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "dirty_worktree");
      assert.equal(body.dirty_paths.length, 50);
      assert.equal(body.dirty_paths_truncated, true);
      return true;
    },
  );
});

test("start --isolate: worktree created; status reports worktree; main untouched", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "keep.txt"), "dirty-main\n");
  const ignore = path.join(s.cwd, ".gitignore");
  fs.writeFileSync(ignore, "local.txt\n");
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--isolate");
  assert.equal(started.status, "running");
  assert.ok(started.worktree);
  assert.equal("warning" in started, false);
  assert.equal(started.worktree.provider, "git");
  const relative = path.relative(path.join(s.home, "worktrees"), started.worktree.path);
  assert.match(relative, /^work-[0-9a-f]{8}[\\/]task-[0-9a-f]{8}$/);
  assert.equal(Object.hasOwn(started.worktree, "gitignore_updated"), false);
  assert.equal(fs.existsSync(path.join(started.cwd, ".baton-worktree.json")), false);
  assert.equal(fs.readFileSync(ignore, "utf8"), "local.txt\n");
  assert.match(started.worktree!.branch, /^baton\/task-[0-9a-f]{8}$/);
  assert.equal(fs.realpathSync(started.worktree!.source_cwd), fs.realpathSync(s.cwd));
  assert.equal(fs.realpathSync(started.cwd), fs.realpathSync(started.worktree!.path));
  assert.equal(fs.readFileSync(path.join(s.cwd, "keep.txt"), "utf8"), "dirty-main\n");
  assert.equal(fs.readFileSync(path.join(started.cwd, "keep.txt"), "utf8"), "keep\n");
  await s.until(started.task_id);
});

test("pnpm 工作区隔离时无需 Baton 的工作树配置", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  fs.writeFileSync(path.join(s.cwd, "pnpm-workspace.yaml"), "packages: []\n");
  fs.writeFileSync(path.join(s.cwd, ".baton.json"), "{ invalid config");
  execFileSync("git", ["add", "pnpm-workspace.yaml", ".baton.json"], { cwd: s.cwd });
  execFileSync("git", ["commit", "-qm", "pnpm workspace"], { cwd: s.cwd });
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--isolate");
  assert.equal(started.warning, undefined);
  await s.until(started.task_id);
});

for (const provider of ["git", "worktrunk"]) {
  test(`${provider} 隔离后生成 Rulesync 规则，--rules off 跳过生成`, async (t) => {
    const s = sandbox(t);
    s.env.BATON_WORKTREE_PROVIDER = provider;
    s.env.PATH = [s.home, s.env.PATH].join(path.delimiter);
    gitInit(s.cwd);
    fs.mkdirSync(path.join(s.cwd, ".rulesync"));
    fs.writeFileSync(path.join(s.cwd, ".rulesync", "rule.md"), "交给 Rulesync 的规则");
    execFileSync("git", ["add", ".rulesync"], { cwd: s.cwd });
    execFileSync("git", ["commit", "-qm", "rules"], { cwd: s.cwd });
    const external = path.join(s.home, "worktrunk");
    if (provider === "worktrunk") {
      fakeBin(
        s.home,
        "wt",
        `
        import { execFileSync } from "node:child_process";
        import path from "node:path";
        const [, cwd, command, , branch, base] = process.argv.slice(2);
        const root = ${JSON.stringify(external)};
        if (command === "switch") {
          execFileSync("git", ["worktree", "add", "-b", branch, path.join(root, path.basename(branch)), base.slice("--base=".length)], { cwd });
        } else if (command === "list") {
          const entries = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8" });
          const items = entries.trim().split(/\\r?\\n\\r?\\n/).flatMap((entry) => {
            const [worktree, , ref] = entry.split(/\\r?\\n/);
            return ref?.startsWith("branch refs/heads/baton/") ? [{
              branch: ref.slice("branch refs/heads/".length),
              worktree_path: worktree.slice("worktree ".length),
            }] : [];
          });
          console.log(JSON.stringify({ schema: 2, items }));
        }
      `,
      );
    }
    fakeBin(
      s.home,
      "rulesync",
      `
      import assert from "node:assert/strict";
      import { writeFileSync } from "node:fs";
      assert.deepEqual(process.argv.slice(2), ["generate"]);
      assert.equal(process.env.BATON_DELEGATION, "1");
      writeFileSync("AGENTS.md", "生成的规则");
    `,
    );
    const args = ["start", "--target", "codex", "--prompt", "hi", "--isolate"];
    const started = await s.run(...args);
    const done = await s.until(started.task_id);
    assert.equal(done.worktree?.provider, provider);
    assert.equal(fs.readFileSync(path.join(done.cwd, "AGENTS.md"), "utf8"), "生成的规则");
    const disabled = await s.run(...args, "--rules", "off");
    const skipped = await s.until(disabled.task_id);
    assert.equal(skipped.worktree?.provider, provider);
    assert.equal(fs.existsSync(path.join(skipped.cwd, "AGENTS.md")), false);
    assert.equal(fs.existsSync(path.join(s.cwd, "AGENTS.md")), false);
  });
}

for (const stage of ["cwd", "prompt"]) {
  test(`隔离任务在 ${stage} 准备失败后清理工作树和分支`, async (t) => {
    const s = sandbox(t);
    s.env.BATON_WORKTREE_PROVIDER = "git";
    gitInit(s.cwd);
    const untracked = path.join(s.cwd, "untracked");
    fs.mkdirSync(untracked);
    const extra = stage === "cwd" ? ["--cwd", untracked] : ["--file", "missing.txt:1"];
    await assert.rejects(
      s.run("start", "--target", "codex", "--prompt", "hi", "--isolate", ...extra),
      (error: { stdout: string }) => {
        assert.match(
          JSON.parse(error.stdout).summary,
          stage === "cwd" ? /could not map cwd/ : /file does not exist/,
        );
        return true;
      },
    );
    const git = (...args: string[]) => execFileSync("git", args, { cwd: s.cwd, encoding: "utf8" });
    assert.equal(git("branch", "--list", "baton/*"), "");
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  });
}

test("start --isolate from subdirectory preserves relative cwd", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  const sub = path.join(s.cwd, "pkg");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "a.ts"), "a\n");
  execFileSync("git", ["add", "pkg"], { cwd: s.cwd });
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "sub"],
    { cwd: s.cwd },
  );
  const started = await s.run(
    "start",
    "--target",
    "codex",
    "--prompt",
    "hi",
    "--isolate",
    "--cwd",
    sub,
  );
  assert.equal(started.status, "running");
  assert.equal(path.basename(started.cwd), "pkg");
  assert.equal(
    fs.realpathSync(started.cwd),
    fs.realpathSync(path.join(started.worktree!.path, "pkg")),
  );
  assert.equal(fs.realpathSync(started.worktree!.source_cwd), fs.realpathSync(sub));
  await s.until(started.task_id);
});

test("start --isolate --mode readonly → failed", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  await assert.rejects(
    () =>
      exec(
        process.execPath,
        [cli, "start", "--target", "codex", "--prompt", "hi", "--isolate", "--mode", "readonly"],
        { cwd: s.cwd, env: s.env },
      ),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "failed");
      assert.match(body.summary, /only for --mode write/);
      return true;
    },
  );
});

test("start --isolate --allow-dirty → failed", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  await assert.rejects(
    () =>
      exec(
        process.execPath,
        [cli, "start", "--target", "codex", "--prompt", "hi", "--isolate", "--allow-dirty"],
        { cwd: s.cwd, env: s.env },
      ),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "failed");
      assert.match(body.summary, /cannot be combined/);
      return true;
    },
  );
});

test("start --isolate outside git → failed", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  await assert.rejects(
    () =>
      exec(process.execPath, [cli, "start", "--target", "codex", "--prompt", "hi", "--isolate"], {
        cwd: s.cwd,
        env: s.env,
      }),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "failed");
      assert.match(body.summary, /git/);
      return true;
    },
  );
});

test("start --isolate: ls from source lists task; reply stays in worktree", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  const started = await s.run("start", "--target", "codex", "--prompt", "hi", "--isolate");
  await s.until(started.task_id);
  const listed = await s.run<{
    tasks: { task_id: string; cwd: string; worktree?: { path: string } }[];
  }>("ls");
  assert.ok(listed.tasks.some((row) => row.task_id === started.task_id));
  const wt = started.worktree!.path;
  fs.writeFileSync(
    s.fixture,
    `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "BATON_RESULT\nsummary: turn2\nBATON_END" } })}\n`,
  );
  const cont = await s.run("reply", started.task_id, "--prompt", "more");
  const done = await s.until(cont.task_id, (m) => m.status !== "running" && m.turn >= 2);
  assert.equal(fs.realpathSync(done.cwd), fs.realpathSync(wt));
  assert.equal(done.worktree!.path, started.worktree!.path);
  assert.equal(done.worktree!.branch, started.worktree!.branch);
});

test("start --isolate inside linked worktree → failed", async (t) => {
  const s = sandbox(t);
  s.env.BATON_WORKTREE_PROVIDER = "git";
  gitInit(s.cwd);
  const linked = path.join(s.home, "linked");
  execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: s.cwd });
  await assert.rejects(
    () =>
      exec(
        process.execPath,
        [cli, "start", "--target", "codex", "--prompt", "hi", "--isolate", "--cwd", linked],
        { cwd: s.cwd, env: s.env },
      ),
    (error: unknown) => {
      const body = JSON.parse((error as { stdout: string }).stdout);
      assert.equal(body.status, "failed");
      assert.match(body.summary, /linked worktree|main repository/i);
      return true;
    },
  );
});
