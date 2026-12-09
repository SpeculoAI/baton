import crossSpawn from "cross-spawn";

import { which } from "#src/shared/process";
import { redact } from "#src/shared/redact";

export type WorktrunkInstallResult = {
  status: "already_installed" | "installed" | "skipped" | "failed";
  command?: string[];
  detail?: string;
};

export const WORKTRUNK_PROMPT =
  "Install Worktrunk (wt) for enhanced --isolate worktrees (CoW copy, .worktreeinclude, hooks)? Without it, Baton falls back to minimal git worktree.";

const manualHint =
  "Install Worktrunk (wt) manually using the instructions at https://worktrunk.dev.";

export function worktrunkInstallPlan(
  platform = process.platform,
  env = process.env,
): { command: string[] | null; manualHint: string } {
  if (platform === "darwin" || platform === "linux") {
    if (which(["brew"], env)) return { command: ["brew", "install", "worktrunk"], manualHint };
    if (which(["cargo"], env)) return { command: ["cargo", "install", "worktrunk"], manualHint };
  } else if (platform === "win32") {
    const bin = ["pwsh", "powershell"].find((name) => which([name], env));
    if (bin) {
      return {
        command: [
          bin,
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          "irm https://github.com/max-sixty/worktrunk/releases/latest/download/worktrunk-installer.ps1 | iex",
        ],
        manualHint,
      };
    }
  }
  return { command: null, manualHint };
}

export async function maybeInstallWorktrunk(input: {
  action: "install" | "update" | "uninstall";
  dryRun?: boolean;
  cancelled?: boolean;
  interactive: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  confirm?: (message: string) => Promise<boolean>;
  run?: (command: string, args: string[]) => { ok: boolean; error?: string };
}): Promise<WorktrunkInstallResult> {
  const { action, dryRun, cancelled, interactive, env, platform, confirm } = input;
  if (action === "uninstall" || dryRun || cancelled || !interactive) return { status: "skipped" };

  let command: string[] | undefined;
  try {
    if (which(["wt"], env)) return { status: "already_installed" };
    if (!confirm || !(await confirm(WORKTRUNK_PROMPT))) return { status: "skipped" };

    const plan = worktrunkInstallPlan(platform, env);
    if (!plan.command) return { status: "skipped", detail: plan.manualHint };
    command = plan.command;
    const [bin, ...args] = command;
    const result = input.run ? input.run(bin, args) : runInstaller(bin, args, env);
    if (!result.ok) throw new Error(result.error);
    return { status: "installed", command };
  } catch (error) {
    const message = error instanceof Error ? error.message : error;
    const detail =
      typeof message === "string" && message ? redact(message) : "Installer did not complete.";
    return {
      status: "failed",
      ...(command ? { command } : {}),
      detail: `${detail} ${manualHint}`,
    };
  }
}

function runInstaller(cmd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const res = crossSpawn.sync(cmd, args, {
    env,
    encoding: "utf8",
    timeout: 300_000,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!res.error && res.status === 0) return { ok: true };
  const error =
    res.error?.message ||
    res.stderr?.trim() ||
    res.stdout?.trim() ||
    res.signal ||
    `exit ${res.status}`;
  return { ok: false, error: redact(error) };
}
