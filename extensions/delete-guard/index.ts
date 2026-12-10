// Runs the dotfiles delete guard (scripts/agent_delete_guard) before each bash
// call, the same check Claude Code runs as a PreToolUse hook: a recursive
// delete that would reach `/` or a home is blocked with a message that says
// what to do instead. Where the script isn't installed (a Sannux container),
// the extension does nothing.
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
  if (result.status !== 0 || !result.stdout.trim()) return undefined;
  try {
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    return output?.permissionDecision === "deny" ? String(output.permissionDecisionReason) : undefined;
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;
    const reason = checkCommand(event.input.command, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
