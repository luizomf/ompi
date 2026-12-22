import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// The guard only protects anything if Pi honors its block, so this runs a real
// Pi whose scripted model makes one bash call.
const PI_CLI = process.env.OMPI_NATIVE_PI_CLI ?? resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

const provider = `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context) {
      const last = context.messages.at(-1);
      const call = last.role === "user";
      const content = call
        ? { type: "toolCall", id: "call_1", name: "bash", arguments: { command: process.env.OMPI_GUARD_COMMAND } }
        : { type: "text", text: "TOOL_RESULT " + JSON.stringify(last.content) };
      const message = { role: "assistant", content: [content], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: call ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}
`;

it.each([
  ["denies", { hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "GUARD_REASON" } }, false],
  ["allows", {}, true],
])("a real Pi runs the bash call only when the guard %s it", async (_name, verdict, runs) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-guard-")));
  try {
    const guard = join(root, "guard");
    const ran = join(root, "ran");
    await mkdir(join(root, "agent"));
    await writeFile(join(root, "provider.ts"), provider);
    await writeFile(guard, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify(verdict)}'\n`);
    await chmod(guard, 0o755);
    const run = promisify(execFile)(process.execPath, [PI_CLI, "-p", "go", "--no-session", "--no-extensions",
      "--extension", join(root, "provider.ts"), "--extension", resolve("extensions/delete-guard/index.ts"),
      "--model", "fixture/model", "--thinking", "off", "--tools", "bash"], {
      cwd: root,
      env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
        AGENT_DELETE_GUARD: guard, AGENT_COMMAND_GUARD: join(root, "missing"), OMPI_GUARD_COMMAND: `touch '${ran}'` },
      timeout: 20_000,
    });
    run.child.stdin?.end(); // print mode reads piped stdin until EOF
    const { stdout } = await run;
    expect(stdout).toContain("TOOL_RESULT");
    expect(stdout.includes("GUARD_REASON")).toBe(!runs);
    expect(existsSync(ran)).toBe(runs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
