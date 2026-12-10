import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkCommand } from "./index.ts";

async function fakeGuard(body: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "ompi-delete-guard-"));
  const path = join(root, "guard");
  await writeFile(path, `#!/bin/sh\ncat >/dev/null\n${body}\n`);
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
