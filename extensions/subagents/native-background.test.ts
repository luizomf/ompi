import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { SubagentController, type TerminalResult } from "./controller.ts";
import { buildChildInvocation, RpcSubprocess } from "./rpc-child.ts";

const PI_CLI = resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

// A real managed RPC child with a finite helper wrapped by the shared background
// tool manager, loaded through an extension's alias like codex-search. Only the
// model and the helper's work are synthetic.
const fixture = `
import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createBackgroundToolManager } from ${JSON.stringify(resolve("extensions/codex-search/background-tool.ts"))};
const log = (line) => appendFileSync(process.env.OMPI_HELPER_LOG, line + "\\n");
export default function (pi) {
  const manager = createBackgroundToolManager(pi, { namespace: "fixture-helper" });
  pi.registerTool(manager.wrapTool({
    name: "slow_helper", label: "Slow Helper", description: "Finite synthetic helper",
    parameters: Type.Object({ tag: Type.String(), ms: Type.Number() }),
    async execute(_id, { tag, ms }, signal) {
      log("start " + tag + (process.env.OMPI_SUBAGENT_LINEAGE === undefined ? "" : " LEAKED"));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => { clearTimeout(timer); log("abort " + tag); reject(new Error("aborted")); }, { once: true });
      });
      log("end " + tag);
      return { content: [{ type: "text", text: "HELPER_RESULT_" + tag }], details: undefined };
    },
  }));
  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context) {
      const text = JSON.stringify(context.messages);
      const results = context.messages.filter(m => m.role === "toolResult");
      const ms = text.includes("CANCEL") ? 20000 : 400;
      const calls = results.length ? [] : ["a", "b"].map(tag => ({
        type: "toolCall", id: "call_" + tag, name: "slow_helper", arguments: { tag, ms },
      }));
      const reply = results.map(r => r.content.map(c => c.text).join("")).join(" | ");
      const content = calls.length ? calls : [{ type: "text", text: reply }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: calls.length ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (calls.length) {
          calls.forEach((call, index) => {
            stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
            stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: message });
          });
        } else {
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: message });
        }
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    }
  });
}
`;

// Load orders: the helper's extension alone, or after the subagents extension,
// which reads the lineage first.
it.each([
  ["helper only", false],
  ["subagents first", true],
])("runs wrapped finite helpers directly inside a managed child (%s)", async (_name, subagentsFirst) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-background-")));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const extension = join(root, "fixture.ts");
  const log = join(root, "helper.log");
  await mkdir(agentDir);
  await mkdir(cwd);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  await writeFile(extension, fixture);
  await writeFile(log, "");
  const environment = {
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    OMPI_HELPER_LOG: log,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  const pongs: TerminalResult[] = [];
  const controller = new SubagentController({
    createChild: async spec => {
      const invocation = buildChildInvocation(spec);
      return new RpcSubprocess({ ...invocation, command: process.execPath, args: [PI_CLI, ...invocation.args] });
    },
    onPong: pong => { pongs.push(pong); },
  });
  const input = {
    prompt: "Run both helpers and report their results.",
    cwd, model: "fixture/model", thinking: "off" as const,
    capabilities: {
      tools: [{ name: "slow_helper", provider: extension }],
      extensionPaths: [...(subagentsFirst ? [resolve("extensions/subagents/index.ts")] : []), extension],
    },
  };
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  try {
    // Deferred helper work settles inside the child turn: no acceptance-only
    // result, and the terminal pong carries both sibling results.
    await controller.start(input);
    await vi.waitFor(() => expect(pongs).toHaveLength(1), { timeout: 15_000 });
    expect(pongs[0]).toMatchObject({ outcome: "completed" });
    expect(pongs[0].finalText).toBe("HELPER_RESULT_a | HELPER_RESULT_b");
    expect(pongs[0].finalText).not.toContain("started");
    // Siblings still run concurrently.
    expect((await lines()).slice(0, 2).sort()).toEqual(["start a", "start b"]);

    // Interrupting the child cancels the helpers it is still awaiting. One
    // load order suffices; each extra real child slows the whole suite.
    if (subagentsFirst) return;
    await writeFile(log, "");
    await controller.start({ ...input, prompt: "CANCEL: run both helpers" });
    await vi.waitFor(async () => expect((await lines()).sort()).toEqual(["start a", "start b"]), { timeout: 10_000 });
    await controller.interrupt(2);
    await vi.waitFor(() => expect(pongs[1]).toMatchObject({ outcome: "interrupted" }), { timeout: 10_000 });
    // The turn's abort reached the awaited helpers: their failures were
    // recorded as tool results in the child session, before any shutdown.
    const session = await readFile(pongs[1].sessionRef, "utf8");
    const results = session.trim().split("\n").map(line => JSON.parse(line))
      .filter(entry => entry.message?.role === "toolResult" && entry.message.toolName === "slow_helper");
    expect(results.map(entry => [entry.message.isError, JSON.stringify(entry.message.content)]))
      .toEqual([[true, expect.stringContaining("aborted")], [true, expect.stringContaining("aborted")]]);
    await vi.waitFor(async () => expect((await lines()).filter(line => line.startsWith("abort")).sort())
      .toEqual(["abort a", "abort b"]), { timeout: 5_000 });
  } finally {
    await controller.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
