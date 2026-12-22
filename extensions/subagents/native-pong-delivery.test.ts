import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { RpcSubprocess } from "./rpc-child.ts";

// The locked Pi by default. Point OMPI_NATIVE_PI_CLI at another Pi's dist/cli.js
// to check a different runtime by hand.
const PI_CLI = process.env.OMPI_NATIVE_PI_CLI ?? resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const NEWER_PI = Number(JSON.parse(readFileSync(join(dirname(PI_CLI), "..", "package.json"), "utf8")).version.split(".")[0]) >= 1;

// A real root RPC Pi whose tool completes "subagents" mid-run through the
// delivery module, alongside another turn-triggering follow-up. Only the model
// is synthetic. Every pong send records whether the parent was idle.
const fixture = `
import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createHeldDelivery } from ${JSON.stringify(resolve("extensions/shared/held-delivery.ts"))};
const log = (line) => appendFileSync(process.env.OMPI_PONG_LOG, line + "\\n");
export default function (pi) {
  let ctx;
  let compacting = false;
  pi.on("session_start", (_event, current) => { ctx = current; });
  const held = createHeldDelivery({ ...pi, sendMessage(message, options) {
    log("send " + message.details.id + " idle=" + ctx.isIdle() + " turn=" + Boolean(options?.triggerTurn));
    pi.sendMessage(message, options);
  } });
  const deliver = pong => held({ customType: "subagent-pong", content: "PONG_CONTENT_" + pong.id, details: { id: pong.id } });
  pi.on("session_before_compact", () => { compacting = true; });
  pi.on("session_compact", () => { compacting = false; });
  // A child finishes as a tree navigation starts, and another extension then
  // cancels it: no session_tree and no agent_settled follow.
  pi.on("session_before_tree", () => {
    deliver({ id: 6, outcome: "completed", sessionRef: "s" });
    return { cancel: true };
  });
  pi.registerCommand("treeback", { description: "Synthetic tree navigation", handler: async (_args, c) => {
    const first = c.sessionManager.getBranch().find(entry => entry.type === "message");
    log("tree result " + JSON.stringify(await c.navigateTree(first.id, { summarize: true })));
  } });
  pi.registerTool({
    name: "finish_children", label: "Finish", description: "Synthetic child completion",
    parameters: Type.Object({ first: Type.Number(), wait: Type.Number(), other: Type.Boolean() }),
    async execute(_id, { first, wait, other }, signal) {
      deliver({ id: first, outcome: "completed", sessionRef: "s" });
      deliver({ id: first + 1, outcome: "completed", sessionRef: "s" });
      if (other) pi.sendMessage({ customType: "other-wake", content: "OTHER_WAKE", display: true }, { deliverAs: "followUp", triggerTurn: true });
      log("tool started");
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, wait);
        signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
      });
      return { content: [{ type: "text", text: "children finished" }], details: undefined };
    },
  });
  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context, options) {
      // A child finishes while compaction's summary request is in flight, and
      // the summary arrives a little later.
      if (compacting) {
        log("summarizing");
        deliver({ id: 5, outcome: "completed", sessionRef: "s" });
        const summary = { role: "assistant", content: [{ type: "text", text: "SUMMARY" }], api: model.api,
          provider: model.provider, model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now() };
        const stream = createAssistantMessageEventStream();
        setTimeout(() => {
          stream.push({ type: "start", partial: summary });
          stream.push({ type: "done", reason: "stop", message: summary });
          stream.end(summary);
        }, 300);
        return stream;
      }
      const last = context.messages.at(-1);
      const text = JSON.stringify(last);
      const pong = text.match(/PONG_CONTENT_(\\d+)/);
      const go = text.match(/GO (\\d+) (\\d+)/);
      const call = go && { type: "toolCall", id: "finish_" + go[1], name: "finish_children",
        arguments: { first: Number(go[1]), wait: Number(go[2]), other: !text.includes("HOLD") } };
      const reply = pong ? "SAW_" + pong[1] : text.includes("OTHER_WAKE") ? "SAW_OTHER" : "AFTER_TOOL";
      const content = call ? [call] : [{ type: "text", text: reply }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: call ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      // HOLD: after the tool, keep the model streaming until the run is aborted.
      if (!call && text.includes("toolResult") && JSON.stringify(context.messages).includes("HOLD")) {
        log("model waiting");
        stream.push({ type: "start", partial: { ...message, content: [] } });
        const abort = () => {
          const aborted = { ...message, content: [], stopReason: "aborted", errorMessage: "Request was aborted" };
          stream.push({ type: "error", reason: "aborted", error: aborted });
          stream.end(aborted);
        };
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
        return stream;
      }
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (call) {
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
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

it("never queues a pong while the parent is busy, delivers each once, and lets an interrupt stand", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-pong-")));
  const agentDir = join(root, "agent");
  const sessions = join(root, "sessions");
  const extension = join(root, "fixture.ts");
  const log = join(root, "pong.log");
  await mkdir(agentDir);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProjectTrust: "always",
    compaction: { keepRecentTokens: 1 }, // let manual /compact summarize this short session
  }));
  await writeFile(extension, fixture);
  await writeFile(log, "");
  const parent = new RpcSubprocess({
    command: process.execPath,
    args: [PI_CLI, "--mode", "rpc", "--no-extensions", "--extension", extension,
      "--model", "fixture/model", "--thinking", "off", "--tools", "finish_children"],
    cwd: root,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      OMPI_PONG_LOG: log,
    },
  });
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  const transcript = async () => {
    const [file] = await readdir(sessions, { recursive: true }).then(names => names.filter(name => name.endsWith(".jsonl")));
    const entries = (await readFile(join(sessions, file), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const replies: string[] = [];
    const pongs: string[] = [];
    for (const entry of entries) {
      const message = entry.message ?? entry;
      if (message.role === "assistant") {
        replies.push(...(message.content ?? []).filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text));
      } else {
        pongs.push(...(JSON.stringify(entry).match(/PONG_CONTENT_\d+/g) ?? []));
      }
    }
    return { replies, pongs };
  };
  // Pi's TUI Esc/dequeue drop queued extension follow-ups through clearQueue.
  // RPC exposes it on newer Pi only; elsewhere this request just fails.
  const clearQueue = () => parent.request({ type: "clear_queue" }).catch(() => undefined);
  try {
    await parent.prompt("GO 1 300");
    await vi.waitFor(async () => expect(await lines()).toContain("tool started"), { timeout: 10_000 });
    await clearQueue();
    await vi.waitFor(async () => expect((await transcript()).replies).toEqual(expect.arrayContaining(["SAW_1", "SAW_2"])), { timeout: 10_000 });
    await sleep(500);
    const normal = await transcript();
    expect(normal.pongs.sort()).toEqual(["PONG_CONTENT_1", "PONG_CONTENT_2"]);
    expect(normal.replies.filter(reply => reply.startsWith("SAW_") && reply !== "SAW_OTHER").sort()).toEqual(["SAW_1", "SAW_2"]);

    // Interrupt the parent's model while two more children have finished:
    // both results are appended once, and no turn starts after the interrupt.
    await parent.prompt("GO 3 100 HOLD");
    await vi.waitFor(async () => expect(await lines()).toContain("model waiting"), { timeout: 10_000 });
    await parent.request({ type: "abort" });
    await vi.waitFor(async () => expect((await transcript()).pongs).toEqual(expect.arrayContaining(["PONG_CONTENT_3", "PONG_CONTENT_4"])), { timeout: 10_000 });
    await sleep(500);
    const interrupted = await transcript();
    expect(interrupted.pongs.filter(pong => pong >= "PONG_CONTENT_3").sort()).toEqual(["PONG_CONTENT_3", "PONG_CONTENT_4"]);
    expect(interrupted.replies).not.toEqual(expect.arrayContaining(["SAW_3"]));
    expect(interrupted.replies).not.toEqual(expect.arrayContaining(["SAW_4"]));

    // A child finishing during a manual compaction is delivered once, after it.
    await parent.request({ type: "compact" });
    expect(await lines()).toContain("summarizing");
    await vi.waitFor(async () => expect((await transcript()).replies).toContain("SAW_5"), { timeout: 10_000 });
    await sleep(500);
    const compacted = await transcript();
    expect(compacted.pongs.filter(pong => pong === "PONG_CONTENT_5")).toHaveLength(1);
    expect(compacted.replies.filter(reply => reply === "SAW_5")).toHaveLength(1);

    // Newer Pi reports the navigation through isIdle(), so the pong follows its
    // cancellation without any turn; older Pi releases it at the next settle.
    await parent.prompt("/treeback");
    await vi.waitFor(async () => expect((await lines()).some(line => line.startsWith("tree result"))).toBe(true), { timeout: 10_000 });
    if (!NEWER_PI) {
      await sleep(1_000);
      expect((await transcript()).replies).not.toContain("SAW_6");
      await parent.prompt("hello");
    }
    await vi.waitFor(async () => expect((await transcript()).replies).toContain("SAW_6"), { timeout: 10_000 });
    await sleep(500);
    expect((await transcript()).replies.filter(reply => reply === "SAW_6")).toHaveLength(1);

    // No pong was ever sent while the parent was busy, compacting or navigating.
    expect((await lines()).filter(line => line.startsWith("send"))).toEqual([
      "send 1 idle=true turn=true", "send 2 idle=true turn=true",
      "send 3 idle=true turn=false", "send 4 idle=true turn=false",
      "send 5 idle=true turn=true", "send 6 idle=true turn=true",
    ]);
  } finally {
    await parent.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
