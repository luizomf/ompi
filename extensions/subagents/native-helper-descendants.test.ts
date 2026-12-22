import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { SubagentController, type TerminalResult } from "./controller.ts";
import { buildChildInvocation, RpcSubprocess } from "./rpc-child.ts";

// The locked Pi by default; OMPI_NATIVE_PI_CLI checks another runtime by hand.
const PI_CLI = process.env.OMPI_NATIVE_PI_CLI ?? resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

// A stand-in codex_search helper that ignores SIGTERM, as do the two
// grandchildren it starts and does not wait for: one in its process group and
// one in a new session. It records their pids. The query names the run and
// picks the mode: "finish" exits after replying, "block" stays until killed.
const helper = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { existsSync, writeFileSync } = require("node:fs");
let query = "";
process.stdin.on("data", chunk => { query += chunk; });
process.stdin.on("end", () => {
  const [tag, mode] = query.trim().split(" ");
  process.on("SIGTERM", () => {});
  // Each grandchild reports once its SIGTERM handler is installed.
  const idle = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], ''); setInterval(() => {}, 1000);";
  const ready = (name) => process.env.OMPI_HELPER_DIR + "/" + tag + "." + name + ".ready";
  const same = spawn(process.execPath, ["-e", idle, ready("same")], { stdio: "ignore" });
  const detached = spawn(process.execPath, ["-e", idle, ready("detached")], { stdio: "ignore", detached: true });
  same.unref();
  detached.unref();
  const waiting = setInterval(() => {
    if (!existsSync(ready("same")) || !existsSync(ready("detached"))) return;
    clearInterval(waiting);
    writeFileSync(process.env.OMPI_HELPER_DIR + "/" + tag + ".json",
      JSON.stringify({ helper: process.pid, same: same.pid, detached: detached.pid }));
    if (mode === "finish") {
      process.stdout.write("HELPER_DONE_" + tag);
      setTimeout(() => process.exit(0), 100);
    } else {
      setInterval(() => {}, 1000);
    }
  }, 10);
});
`;

// The model calls codex_search once with the prompt's query, then reports.
const fixture = `
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context) {
      const prompt = JSON.stringify(context.messages).match(/QUERY ([\\w ]+)/)[1];
      const done = context.messages.some(m => m.role === "toolResult");
      const call = { type: "toolCall", id: "search", name: "codex_search", arguments: { query: prompt, intent: "research" } };
      const content = done ? [{ type: "text", text: "REPORTED" }] : [call];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: done ? "stop" : "toolUse", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (done) {
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: "REPORTED", partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: "REPORTED", partial: message });
        } else {
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
        }
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    }
  });
}
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Findings for #71, on the locked Pi and on Pi 1.8.0: the helper and its
// process group never outlive the child, whether the helper finishes, the
// child is interrupted, or the parent shuts down. A descendant that starts its
// own session is out of the extension's reach: it survives every path, and
// only the helper that started it can stop it. The last assertion records that.
it("leaves no helper process group behind a managed child that finishes, is interrupted, or is shut down", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-descendants-")));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const bin = join(root, "bin");
  const pids = join(root, "pids");
  const extension = join(root, "fixture.ts");
  for (const dir of [agentDir, cwd, bin, pids]) await mkdir(dir);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  await writeFile(extension, fixture);
  await writeFile(join(bin, "codex_search"), helper);
  await chmod(join(bin, "codex_search"), 0o755);
  const environment = {
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    OMPI_HELPER_DIR: pids,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const pongs: TerminalResult[] = [];
  const makeController = () => new SubagentController({
    createChild: async spec => {
      const invocation = buildChildInvocation(spec);
      return new RpcSubprocess({ ...invocation, command: process.execPath, args: [PI_CLI, ...invocation.args] });
    },
    onPong: pong => { pongs.push(pong); },
  });
  let controller = makeController();
  const codexSearch = resolve("extensions/codex-search/index.ts");
  const input = (query: string) => ({
    prompt: `QUERY ${query}`, cwd, model: "fixture/model", thinking: "off" as const,
    capabilities: { tools: [{ name: "codex_search", provider: codexSearch }], extensionPaths: [extension, codexSearch] },
  });
  const recorded: Record<string, { helper: number; same: number; detached: number }> = {};
  const started = (tag: string) => vi.waitFor(async () => {
    recorded[tag] = JSON.parse(await readFile(join(pids, `${tag}.json`), "utf8"));
  }, { timeout: 15_000 });
  const expectCleaned = async (tag: string) => {
    const { helper, same, detached } = recorded[tag];
    await vi.waitFor(() => expect({ helper: alive(helper), same: alive(same) }, tag).toEqual({ helper: false, same: false }), { timeout: 5_000 });
    expect(alive(detached), tag).toBe(true);
  };
  try {
    await controller.start(input("finish finish"));
    await started("finish");
    await vi.waitFor(() => expect(pongs).toEqual([expect.objectContaining({ outcome: "completed" })]), { timeout: 15_000 });
    await expectCleaned("finish");

    await controller.start(input("interrupt block"));
    await started("interrupt");
    await controller.interrupt(2);
    await vi.waitFor(() => expect(pongs[1]).toMatchObject({ id: 2, outcome: "interrupted" }), { timeout: 10_000 });
    await expectCleaned("interrupt");

    // Session shutdown aborts the helper, and Pi exits before the helper's
    // force-kill delay; without the exit-time kill the group survived here.
    await controller.start(input("shutdown block"));
    await started("shutdown");
    await controller.shutdown();
    controller = makeController();
    await expectCleaned("shutdown");
  } finally {
    await controller.shutdown();
    // Clean up by recorded pid only, never by executable name.
    for (const entry of Object.values(recorded)) {
      for (const pid of [entry.helper, entry.same, entry.detached]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
