// Runs the dotfiles agent guards before each bash and read call, the same
// PreToolUse hooks Claude Code runs:
// - scripts/agent_delete_guard: a recursive delete that would reach `/` or a
//   home. Where it fails, only recursive deletes are held.
// - scripts/agent_command_guard: commands or reads that would print secret
//   values, broad commits in shared checkouts, gh writes outside the owner's
//   repos, kills that reach past what the agent started. Where it fails, the
//   call runs.
// Each blocks with a reason that says what to do instead. Where a script isn't
// installed (a Sannux container), that guard does nothing.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function guardPath(): string {
  return process.env.AGENT_DELETE_GUARD ?? join(homedir(), "dotfiles/scripts/agent_delete_guard");
}

export function commandGuardPath(): string {
  return process.env.AGENT_COMMAND_GUARD ?? join(homedir(), "dotfiles/scripts/agent_command_guard");
}

type Verdict = { reason?: string; failure?: string };

function ask(guard: string, toolName: string, toolInput: Record<string, string>, cwd: string): Verdict {
  if (!existsSync(guard)) return {};
  const result = spawnSync(guard, [], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd }),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.status !== 0) return { failure: result.error ? result.error.message : `exit ${result.status}` };
  if (!result.stdout.trim()) return {};
  try {
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    return output?.permissionDecision === "deny" ? { reason: String(output.permissionDecisionReason) } : {};
  } catch {
    return { failure: "unreadable output" };
  }
}

export function checkCommand(command: string, cwd: string, guard = guardPath()): string | undefined {
  const verdict = ask(guard, "Bash", { command }, cwd);
  return verdict.failure ? failed(command, verdict.failure) : verdict.reason;
}

// The command guard is a hint: when it fails, the call runs.
export function checkWithCommandGuard(
  toolName: "Bash" | "Read",
  toolInput: Record<string, string>,
  cwd: string,
  guard = commandGuardPath(),
): string | undefined {
  return ask(guard, toolName, toolInput, cwd).reason;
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
    let reason: string | undefined;
    if (isToolCallEventType("bash", event)) {
      const command = event.input.command;
      reason = checkCommand(command, ctx.cwd) ?? checkWithCommandGuard("Bash", { command }, ctx.cwd);
    } else if (isToolCallEventType("read", event)) {
      reason = checkWithCommandGuard("Read", { file_path: event.input.path }, ctx.cwd);
    }
    if (reason) return { block: true, reason };
  });
}
