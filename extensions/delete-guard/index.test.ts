import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkCommand, checkWithCommandGuard } from "./index.ts";

// The guard's body runs after it reads its input into $input.
async function fakeGuard(body: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "ompi-delete-guard-"));
  const path = join(root, "guard");
  await writeFile(path, `#!/bin/sh\ninput=$(cat)\n${body}\n`);
  await chmod(path, 0o755);
  return { path, cleanup: () => rm(root, { recursive: true }) };
}

it("blocks with the guard's reason", async () => {
  const deny = JSON.stringify({
    hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "Blocked: use trash" },
  });
  const guard = await fakeGuard(`printf '%s' '${deny}'`);
  try {
    expect(checkCommand("rm -rf /", "/tmp", guard.path)).toBe("Blocked: use trash");
  } finally {
    await guard.cleanup();
  }
});

it("allows when the guard is silent or missing", async () => {
  const guard = await fakeGuard("true");
  try {
    expect(checkCommand("rm -rf build", "/tmp", guard.path)).toBeUndefined();
    expect(checkCommand("rm -rf /", "/tmp", "/nonexistent/guard")).toBeUndefined();
  } finally {
    await guard.cleanup();
  }
});

it("holds a recursive delete when the guard fails, and nothing else", async () => {
  const guard = await fakeGuard("exit 3");
  try {
    expect(checkCommand("rm -rf build", "/tmp", guard.path)).toMatch(/delete guard failed \(exit 3\)/);
    expect(checkCommand("ls -la", "/tmp", guard.path)).toBeUndefined();
  } finally {
    await guard.cleanup();
  }
});

it("passes the tool name and input to the command guard, and runs the call when it fails", async () => {
  const deny = JSON.stringify({
    hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "Blocked: names only" },
  });
  // Denies only a Read of a .env file, so the test also checks what the guard receives.
  const guard = await fakeGuard(`case "$input" in *'"tool_name":"Read"'*'.env"'*) printf '%s' '${deny}' ;; esac`);
  const broken = await fakeGuard("exit 3");
  try {
    expect(checkWithCommandGuard("Read", { file_path: "/srv/.env" }, "/tmp", guard.path)).toBe("Blocked: names only");
    expect(checkWithCommandGuard("Bash", { command: "ls" }, "/tmp", guard.path)).toBeUndefined();
    expect(checkWithCommandGuard("Bash", { command: "env" }, "/tmp", broken.path)).toBeUndefined();
    expect(checkWithCommandGuard("Bash", { command: "env" }, "/tmp", "/nonexistent/guard")).toBeUndefined();
  } finally {
    await guard.cleanup();
    await broken.cleanup();
  }
});
