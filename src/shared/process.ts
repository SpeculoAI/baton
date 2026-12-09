import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Absolute, because a sandboxed or trimmed PATH need not contain them.
const SYSTEM32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");

// Windows 环境变量名不区分大小写，复制后的环境对象需要兼容 Path 等写法。
const envValue = (env: NodeJS.ProcessEnv, key: string) =>
  process.platform === "win32"
    ? (env[key] ?? env[Object.keys(env).find((name) => name.toUpperCase() === key) ?? key])
    : env[key];

// Windows 只匹配 cross-spawn 能执行的扩展名。与 .cmd 同名的无扩展名 npm shim 是 sh 脚本。
function fileNames(name: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [name];
  const runnable = [".com", ".exe", ".bat", ".cmd"];
  const exts = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.toLowerCase());
  return exts.filter((ext) => runnable.includes(ext)).map((ext) => name + ext);
}

export function which(names: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (envValue(env, "PATH") || "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      for (const file of fileNames(name, env)) {
        const full = path.join(dir, file);
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        } catch {
          // 继续检查候选路径。
        }
      }
    }
  }
  return null;
}

export function isAlive(pid: number | null): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return false;
  // shortcut: PID reuse can cause misjudgment; add the process start time if stricter identity checks are needed.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killGroup(pid: number | null): void {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === "win32") {
    // shortcut: taskkill follows parent pids, so a grandchild whose parent already exited escapes; a Job Object would need a native addon.
    const killed = spawnSync(
      path.join(SYSTEM32, "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" },
    );
    // libuv ends a worker's direct child (a .cmd shim's cmd.exe) when the supervisor dies, but the shim's own children keep that dead pid
    // as their parent, so taskkill finds nothing (or only a half-closed root). Kill whatever still names it as parent.
    if (killed.status !== 0) {
      const listed = spawnSync(
        path.join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}').ProcessId`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 15_000 },
      );
      for (const child of (listed.stdout ?? "").split(/\s+/).map(Number)) {
        if (Number.isSafeInteger(child) && child > 1)
          spawnSync(path.join(SYSTEM32, "taskkill.exe"), ["/PID", String(child), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // macOS returns EPERM for a group whose members have all exited but are not reaped yet (zombies); nothing is left to kill.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}
