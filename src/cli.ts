#!/usr/bin/env node
import fs from "node:fs";
import { parseArgs } from "node:util";

import { which } from "#src/adapters/common";
import {
  ApplyInputSchema,
  CancelInputSchema,
  DiffInputSchema,
  InstallInputSchema,
  LsInputSchema,
  parseCommandInput,
  PruneInputSchema,
  ReplyInputSchema,
  ReportInputSchema,
  ResultInputSchema,
  RulesInitInputSchema,
  StartInputSchema,
  StatsInputSchema,
  StatusInputSchema,
  TailInputSchema,
  WaitInputSchema,
  WorktreeAddInputSchema,
  WorktreeLsInputSchema,
  WorktreeRmInputSchema,
} from "#src/core/command-schemas";
import {
  agents,
  start,
  status,
  cancel,
  wait,
  reply,
  ls,
  taskCwdFilter,
  prune,
  diff,
  apply,
  result as turnResult,
} from "#src/core/tasks";
import { addWorktree, listWorktrees, removeWorktree } from "#src/git/worktree";
import { detectedHosts, hasInstallRecord, runInstall } from "#src/install/install";
import {
  COMMANDS,
  commandList,
  hasSubcommand,
  isCommand,
  renderHelp,
  wantsHelp,
} from "#src/install/usage";
import { channelPrompt, findAiglobal } from "#src/rules/rulesync-channel";
import { mappedAgents, rulesInit, type RulesInitResult } from "#src/rules/rulesync-setup";
import { redact } from "#src/shared/redact";
import { packageVersion } from "#src/shared/version";

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  let result: unknown;
  if (command === undefined || command === "help" || command === "-h" || command === "--help") {
    const name = command === "help" ? args[0] : undefined;
    const sub = command === "help" ? args[1] : undefined;
    if (name === undefined) process.stdout.write(renderHelp());
    else if (isCommand(name)) {
      if (sub === undefined) process.stdout.write(renderHelp(name));
      else if (hasSubcommand(name, sub)) process.stdout.write(renderHelp(name, sub));
      else throw new Error(`Usage: ${COMMANDS[name].usage}`);
    } else throw new Error(commandList);
    return;
  }
  // Before parsing, so `start --help` neither trips strict parsing nor waits on stdin.
  if (isCommand(command) && wantsHelp(args)) {
    process.stdout.write(
      renderHelp(command, hasSubcommand(command, args[0]) ? args[0] : undefined),
    );
    return;
  }
  if (command === "_supervise") {
    if (args.length !== 1) throw new Error("task_id is missing.");
    await (await import("#src/core/supervisor")).supervise(args[0]);
    return;
  }
  if (command === "mcp") {
    await (await import("./mcp.ts")).startMcp();
    return;
  }
  if (command === "report") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.report.options,
    });
    const parsed = parseCommandInput(ReportInputSchema, {
      taskId: positionals[0],
      title: values.title,
      body: values.body,
      label: values.label,
      submit: values.submit,
      count: positionals.length,
    });
    const { buildReport, submitReport } = await import("#src/install/report");
    const report = buildReport(parsed.taskId, {
      title: parsed.title,
      body: parsed.body,
      labels: parsed.label,
    });
    if (parsed.submit) {
      result = submitReport(report);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    }
    process.stdout.write(`${report.markdown}\n\nOpen issue: ${report.issueUrl}\n`);
    return;
  }
  if (command === "version" || command === "--version") {
    result = { version: packageVersion() };
  } else if (command === "agents") {
    result = { agents: agents() };
  } else if (command === "start") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.start.options,
    });
    if (positionals.length) throw new Error("start takes no positional arguments.");
    result = await start(
      parseCommandInput(StartInputSchema, {
        target: values.target || "",
        prompt: values.prompt ?? fs.readFileSync(0, "utf8"),
        cwd: values.cwd,
        files: values.file,
        reasoningEffort: values.effort,
        model: values.model,
        idleTimeout:
          values["idle-timeout"] === undefined ? undefined : Number(values["idle-timeout"]),
        maxDuration:
          values["max-duration"] === undefined ? undefined : Number(values["max-duration"]),
        scope: values.scope,
        scopeOnViolation: values["scope-on-violation"],
        mode: values.mode,
        allowWeak: values["allow-weak"],
        isolate: values.isolate,
        allowDirty: values["allow-dirty"],
        rules: values.rules,
        check: values.check,
      }),
    );
    if ((result as { status: string }).status !== "running") process.exitCode = 1;
  } else if (command === "status") {
    const parsed = parseCommandInput(StatusInputSchema, {
      taskId: args.length === 1 ? args[0] : "",
    });
    result = status(parsed.taskId);
  } else if (command === "reply") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.reply.options,
    });
    const parsed = parseCommandInput(ReplyInputSchema, {
      taskId: positionals.length === 1 ? positionals[0] : "",
      prompt: values.prompt ?? fs.readFileSync(0, "utf8"),
      author: values.as ?? "host",
      files: values.file,
      scope: values.scope,
      scopeOnViolation: values["scope-on-violation"],
      check: values.check,
      model: values.model,
      effort: values.effort,
    });
    result = await reply(parsed.taskId, parsed.prompt, parsed.author ?? "host", parsed.files, {
      scope: parsed.scope,
      scopeOnViolation: parsed.scopeOnViolation,
      check: parsed.check,
      model: parsed.model,
      effort: parsed.effort,
    });
    if ((result as { status: string }).status !== "running") process.exitCode = 1;
  } else if (command === "wait") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.wait.options,
    });
    const parsed = parseCommandInput(WaitInputSchema, {
      taskIds: positionals,
      untilDone: values["until-done"],
      forSeconds: values.for === undefined ? undefined : Number(values.for),
    });
    result = await wait(parsed.taskIds, parsed.untilDone ? Infinity : (parsed.forSeconds ?? 50));
  } else if (command === "result") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.result.options,
    });
    const parsed = parseCommandInput(ResultInputSchema, {
      taskId: positionals.length === 1 ? positionals[0] : "",
      turn: values.turn === undefined ? undefined : Number(values.turn),
    });
    // Plain text, like tail: the point is to read the answer without JSON escaping or the full transcript.
    process.stdout.write(`${turnResult(parsed.taskId, parsed.turn).final_message}\n`);
    return;
  } else if (command === "diff") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.diff.options,
    });
    const parsed = parseCommandInput(DiffInputSchema, {
      taskId: positionals.length === 1 ? positionals[0] : "",
      stat: values.stat,
    });
    // Plain text, like result: a patch is read, not parsed.
    process.stdout.write(diff(parsed.taskId, { stat: parsed.stat }));
    return;
  } else if (command === "tail") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.tail.options,
    });
    const parsed = parseCommandInput(TailInputSchema, {
      taskId: positionals.length === 1 ? positionals[0] : "",
      follow: values.follow,
      raw: values.raw,
    });
    await (
      await import("#src/core/tail")
    ).tail(parsed.taskId, { follow: parsed.follow, raw: parsed.raw });
    return;
  } else if (command === "ls") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.ls.options,
    });
    if (positionals.length) throw new Error("ls takes no positional arguments.");
    const parsed = parseCommandInput(LsInputSchema, { all: values.all });
    result = { tasks: ls(parsed.all) };
  } else if (command === "stats") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.stats.options,
    });
    if (positionals.length) throw new Error("stats takes no positional arguments.");
    const parsed = parseCommandInput(StatsInputSchema, {
      target: values.target,
      since: values.since,
      all: values.all,
    });
    const { stats } = await import("#src/core/metrics");
    result = stats(parsed, parsed.all ? undefined : taskCwdFilter());
  } else if (command === "prune") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.prune.options,
    });
    const parsed = parseCommandInput(PruneInputSchema, {
      older: values.older === undefined ? undefined : Number(values.older),
      positionals,
    });
    if (parsed.older === undefined) throw new Error("prune requires --older days.");
    result = { deleted: prune(parsed.older) };
  } else if (command === "apply") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: COMMANDS.apply.options,
    });
    const parsed = parseCommandInput(ApplyInputSchema, {
      taskId: positionals.length === 1 ? positionals[0] : "",
      remove: values.remove,
      message: values.message,
      messageFile: values["message-file"],
    });
    const message =
      parsed.messageFile === undefined
        ? parsed.message
        : fs.readFileSync(parsed.messageFile, "utf8");
    result = apply(parsed.taskId, { remove: parsed.remove, message });
  } else if (command === "cancel") {
    const parsed = parseCommandInput(CancelInputSchema, {
      taskId: args.length === 1 ? args[0] : "",
    });
    result = await cancel(parsed.taskId);
  } else if (command === "worktree") {
    const [action, ...rest] = args;
    if (action === "add") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: COMMANDS.worktree.subcommands.add.options,
      });
      if (positionals.length) throw new Error("worktree add takes no positional arguments.");
      const parsed = parseCommandInput(WorktreeAddInputSchema, {
        name: values.name,
        branch: values.branch,
        base: values.base,
      });
      result = addWorktree(process.cwd(), parsed);
    } else if (action === "ls") {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true, options: {} });
      if (positionals.length) throw new Error("worktree ls takes no positional arguments.");
      parseCommandInput(WorktreeLsInputSchema, {});
      result = { worktrees: listWorktrees(process.cwd()) };
    } else if (action === "rm") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: COMMANDS.worktree.subcommands.rm.options,
      });
      const parsed = parseCommandInput(WorktreeRmInputSchema, {
        name: positionals.length === 1 ? positionals[0] : "",
        force: values.force,
      });
      result = removeWorktree(process.cwd(), parsed.name, { force: parsed.force });
    } else {
      throw new Error("Usage: baton worktree add|ls|rm");
    }
  } else if (command === "rules") {
    const [action, ...rest] = args;
    if (action !== "init") throw new Error("Usage: baton rules init");
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: COMMANDS.rules.options,
    });
    const parsed = parseCommandInput(RulesInitInputSchema, {
      install: values.install,
      source: values.source,
      template: values.template,
      positionals,
    });
    const install = parsed.install;
    const known = mappedAgents();
    const requested = (values.targets ?? [])
      .flatMap((item) => item.split(","))
      .map((item) => item.trim())
      .filter(Boolean);
    for (const id of requested)
      if (!known.includes(id))
        throw new Error(`Unknown agent: ${id} (expected ${known.join(", ")})`);
    const agentIds = requested.length
      ? requested
      : detectedHosts()
          .map((host) => host.id)
          .filter((id) => known.includes(id));
    const dryRun = Boolean(values["dry-run"]);
    const ui = process.stdin.isTTY ? await import("#src/install/install-ui") : null;
    ui?.beginAction("rules init");
    const res = await rulesInit({
      cwd: process.cwd(),
      agents: agentIds,
      install,
      dryRun,
      yes: values.yes,
      source: parsed.template
        ? { kind: "template" }
        : parsed.source
          ? { kind: "import", target: parsed.source }
          : undefined,
      prompt: ui && !dryRun ? ui.rulesPrompter() : undefined,
    });
    if (res.status === "failed" || res.status === "needs_input") process.exitCode = 1;
    if (ui) {
      ui.showRulesResult(res);
      ui.endAction(process.exitCode ? "Finished with errors" : "Done");
      return;
    }
    result = res;
  } else if (command === "install" || command === "update" || command === "uninstall") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      // Each command parses with its own table (update/uninstall reject install-only flags); typed as install's superset.
      options: COMMANDS[command].options as typeof COMMANDS.install.options,
    });
    const parsed = parseCommandInput(InstallInputSchema, {
      action: command,
      only: values.only,
      force: values.force,
      dryRun: values["dry-run"],
      skipGlobal: values["skip-global"],
      via: values.via,
      rulesyncDir: values["rulesync-dir"],
      syncCommand: values["sync-command"],
      rulesync: values.rulesync,
      positionals,
    });
    const rulesyncChoice = parsed.rulesync;
    const action = parsed.action;
    const pretty = Boolean(process.stdin.isTTY);
    const dryRun = Boolean(parsed.dryRun);
    const ui = pretty ? await import("#src/install/install-ui") : null;
    if (ui) ui.beginAction(action);
    let cancelled = false;
    let channel = parsed.via;
    let rulesyncDir = parsed.rulesyncDir;
    let syncCommand = parsed.syncCommand;
    const decision = channelPrompt({
      via: parsed.via,
      hasRecord: hasInstallRecord(),
      interactive: action === "install" && !parsed.only?.length && pretty,
      rulesyncOnPath: Boolean(which(["rulesync"])),
      aiglobal: findAiglobal(),
    });
    if (decision && ui) {
      const picked = await ui.promptRulesyncChannel(decision);
      if (!picked) {
        cancelled = true;
        ui.cancelAction("Install cancelled.");
      } else if (picked.channel === "rulesync") {
        channel = "rulesync";
        rulesyncDir = picked.dir;
        syncCommand = picked.syncCommand;
      } else {
        channel = "plugin";
      }
    }
    if (cancelled) return;
    const interactive =
      action === "install" && channel !== "rulesync" && !parsed.only?.length && pretty;
    const spin = ui && !dryRun ? ui.createSpinner() : null;
    let spinning = false;
    const ran = await runInstall({
      action,
      only: parsed.only,
      force: parsed.force,
      skipGlobal: parsed.skipGlobal,
      channel,
      rulesyncDir,
      syncCommand,
      dryRun,
      quiet: Boolean(spin),
      selectHosts:
        interactive && ui
          ? async (detected) => {
              const picked = await ui.multiselectHosts(detected);
              if (!picked) {
                cancelled = true;
                ui.cancelAction("Install cancelled.");
                return null;
              }
              return picked;
            }
          : undefined,
      onProgress:
        spin && ui
          ? (event) => {
              if (event.phase === "start") {
                const msg =
                  event.type === "global" ? "Installing global baton…" : `${action} ${event.id}…`;
                if (!spinning) {
                  spin.start(msg);
                  spinning = true;
                } else spin.message(msg);
                return;
              }
              const label =
                event.type === "global"
                  ? event.ok
                    ? "global baton"
                    : `global: ${event.error ?? "failed"}`
                  : event.ok
                    ? `${event.id}${event.note ? ` — ${event.note}` : ""}`
                    : `${event.id}: ${event.error ?? "failed"}`;
              if (spinning) {
                if (event.ok) spin.stop(label);
                else spin.error(label);
                spinning = false;
              } else if (event.ok) {
                ui.logSuccess(label);
              } else {
                ui.logError(label);
              }
            }
          : undefined,
    });
    if (spinning) spin!.stop(ran.exitCode ? "Finished with errors" : "Done");
    let rulesync: RulesInitResult | undefined;
    const installedAgents = ran.result.hosts.filter((host) => host.ok).map((host) => host.id);
    if (
      ran.result.channel !== "rulesync" &&
      action === "install" &&
      !dryRun &&
      !cancelled &&
      installedAgents.length &&
      (rulesyncChoice || interactive)
    ) {
      try {
        rulesync = await rulesInit({
          cwd: process.cwd(),
          agents: installedAgents,
          install: rulesyncChoice,
          prompt: interactive && ui ? ui.rulesPrompter() : undefined,
        });
      } catch (error) {
        rulesync = { status: "failed", detail: redact((error as Error).message) };
      }
      ui?.showRulesResult(rulesync);
    }
    if (ui && !cancelled) {
      if (dryRun) {
        const lines: string[] = [];
        if (ran.result.global && "command" in ran.result.global && ran.result.global.command) {
          lines.push(`global: ${ran.result.global.command.join(" ")}`);
        }
        for (const host of ran.result.hosts) {
          for (const args of host.commands ?? []) lines.push(`${host.id}: ${args.join(" ")}`);
        }
        if (ran.result.missing?.length) lines.push(`missing: ${ran.result.missing.join(", ")}`);
        const source = ran.result.rulesync_source;
        if (source) {
          lines.push(ui.rulesyncRefChange(source));
          lines.push(`sync: ${source.sync_command}`);
        }
        ui.notePlan("Dry run", lines);
      } else if (ran.result.missing?.length) {
        ui.logInfo(`missing: ${ran.result.missing.join(", ")}`);
      }
      for (const warning of ran.result.warnings ?? []) ui.logWarning(warning);
      if (ran.result.note) ui.logInfo(ran.result.note);
      ui.endAction(ui.summarizeResult(ran.result));
    }
    result = rulesync ? { ...ran.result, rulesync } : ran.result;
    if (ran.exitCode) process.exitCode = ran.exitCode;
    // TTY already showed the human summary; dumping JSON on top is noise. Scripts (non-TTY) still get JSON.
    if (!pretty) process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  } else throw new Error(commandList);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ status: "failed", summary: redact((error as Error).message) })}\n`,
  );
  process.exitCode = 1;
}
