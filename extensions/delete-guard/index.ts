// Runs the dotfiles delete guard (scripts/agent_delete_guard) before each bash
// call, the same check Claude Code runs as a PreToolUse hook: a recursive
// delete that would reach `/` or a home is blocked with a message that says
// what to do instead. Where the script isn't installed (a Sannux container),
// the extension does nothing; where it fails, only recursive deletes are held.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function guardPath(): string {
  return process.env.AGENT_DELETE_GUARD ?? join(homedir(), "dotfiles/scripts/agent_delete_guard");
}

export function checkCommand(command: string, cwd: string, guard = guardPath()): string | undefined {
  if (!existsSync(guard)) return undefined;
  const result = spawnSync(guard, [], {
    input: JSON.stringify({ tool_input: { command }, cwd }),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.status !== 0) return failed(command, result.error ? result.error.message : `exit ${result.status}`);
  if (!result.stdout.trim()) return undefined;
  try {
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    return output?.permissionDecision === "deny" ? String(output.permissionDecisionReason) : undefined;
  } catch {
    return failed(command, "unreadable output");
  }
}

// A broken guard lets ordinary commands through but not a recursive delete.
const DELETE_HINT = /(?:^|[\s;&|(`$])(?:g?rm|trash|g?find|rimraf)\b/;
const RECURSIVE_HINT = /\s-[a-zA-Z]*[rR]|--rec|-delete|trash|rimraf/;

function failed(command: string, status: string): string | undefined {
  if (!DELETE_HINT.test(command) || !RECURSIVE_HINT.test(command)) return undefined;
  return `Blocked: the delete guard failed (${status}), so this recursive delete wasn't checked. Run the guard by hand to see why, or split out the delete with its targets spelled out.`;
}

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;
    const reason = checkCommand(event.input.command, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
