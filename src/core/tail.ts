import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

import type { BatonEvent } from "#src/types";

import { taskDir } from "./store.ts";
import { status } from "./tasks.ts";

export function formatEvent(event: BatonEvent): string {
  const prefix = `[${event.ts}] turn ${event.turn}`;
  switch (event.type) {
    case "turn_started":
      return `${prefix} ${event.author}: ${event.prompt_preview}`;
    case "message":
      return `${prefix} ${event.text}`;
    case "tool_call":
      return `${prefix} call ${event.name}: ${event.detail}`;
    case "tool_result":
      return `${prefix} ${event.name} ${event.ok ? "ok" : "failed"}: ${event.detail}`;
    case "usage":
      return `${prefix} usage in=${event.input} cached=${event.cached_input} out=${event.output}${event.reasoning === undefined ? "" : ` reasoning=${event.reasoning}`}`;
    case "error":
      return `${prefix} error: ${event.text}`;
    case "raw":
      return `${prefix} ${event.stream}: ${event.line}`;
    case "check_started":
      return `${prefix} check: ${event.command}`;
    case "check_ended":
      return `${prefix} check ${event.status} (exit ${event.exit_code})`;
    case "turn_ended":
      return `${prefix} ended: ${event.status} (exit ${event.exit_code})`;
  }
}

export async function tail(
  id: string,
  options: { follow?: boolean; raw?: boolean } = {},
): Promise<void> {
  status(id);
  const file = path.join(taskDir(id), "events.jsonl");
  let offset = 0;
  let pending = "";
  const decoder = new StringDecoder("utf8");
  const drain = () => {
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let bytes: number;

      while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, offset)) > 0) {
        offset += bytes;
        pending += decoder.write(buffer.subarray(0, bytes));
      }
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line)
          process.stdout.write(
            `${options.raw ? line : formatEvent(JSON.parse(line) as BatonEvent)}\n`,
          );
      }
    } finally {
      fs.closeSync(fd);
    }
  };
  for (;;) {
    drain();
    if (!options.follow) return;
    if (status(id).status !== "running") {
      drain();
      return;
    }
    await sleep(100);
  }
}
