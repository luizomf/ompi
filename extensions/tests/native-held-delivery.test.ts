import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { RpcSubprocess } from "../subagents/rpc-child.ts";

// The locked Pi by default. Point OMPI_NATIVE_PI_CLI at another Pi's dist/cli.js
// to check a different runtime by hand.
const PI_CLI = process.env.OMPI_NATIVE_PI_CLI ?? resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const PI_VERSION = JSON.parse(readFileSync(join(dirname(PI_CLI), "..", "package.json"), "utf8")).version;

// A real root RPC Pi with the scheduler extension and a background-wrapped
// tool. One model turn calls both: the scheduler callback runs during bq
// acceptance and the background operation finishes during the same run, so
// both results arrive while the parent is busy. Only the model and Queue
// acceptance are synthetic. Every extension send records whether Pi was idle.
const fixture = `
import { appendFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { registerSchedulerExtension } from ${JSON.stringify(resolve("extensions/scheduler/index.ts"))};
import { createBackgroundToolManager } from ${JSON.stringify(resolve("extensions/shared/background-tool.ts"))};
const log = (line) => appendFileSync(process.env.OMPI_DELIVERY_LOG, line + "\\n");
export default function (pi) {
  let ctx;
  pi.on("session_start", (_event, current) => { ctx = current; });
  const logged = { ...pi, sendMessage(message, options) {
    const marker = String(message.content).match(/(?:WAKE|RESULT)_[A-Z]+/)?.[0];
    log("send " + marker + " idle=" + ctx.isIdle() + " turn=" + Boolean(options?.triggerTurn));
    pi.sendMessage(message, options);
  } };
  registerSchedulerExtension(logged, { runBq: async (invocation) => {
    const runner = invocation.args.slice(invocation.args.indexOf("--") + 1);
    await promisify(execFile)(runner[0], runner.slice(1));
    log("wake received");
    return { code: 0, signal: null, cancelled: false, stdout: "accepted", stderr: "", stdoutTruncated: false, stderrTruncated: false };
  } });
  const background = createBackgroundToolManager(logged, { namespace: "fixture" });
  pi.registerTool(background.wrapTool({
    name: "bg_probe", label: "Probe", description: "Synthetic background operation",
    parameters: Type.Object({ marker: Type.String() }),
    async execute(_id, { marker }) {
      await new Promise(resolve => setTimeout(resolve, 50));
      log("background finished");
      return { content: [{ type: "text", text: marker }], details: undefined };
    },
  }));
  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context, options) {
      const last = context.messages.at(-1);
      const text = JSON.stringify(last);
      const go = last.role === "user" && text.match(/GO (\\w+)/);
      const calls = go ? [
        { type: "toolCall", id: "submit_" + go[1], name: "scheduler_submit",
          arguments: { reentryPrompt: "WAKE_" + go[1] + ": inspect this heartbeat; never rerun it or administer OMQueue." } },
        { type: "toolCall", id: "probe_" + go[1], name: "bg_probe", arguments: { marker: "RESULT_" + go[1] } },
      ] : undefined;
      const marker = text.match(/(WAKE|RESULT)_\\w+/);
      const reply = marker ? "SAW_" + marker[0] : "AFTER_TOOLS";
      const content = calls ?? [{ type: "text", text: reply }];
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: calls ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      const afterTools = !calls && last.role === "toolResult";
      const prompt = [...context.messages].reverse().map(m => JSON.stringify(m)).find(t => /GO \\w/.test(t));
      // Keep the model streaming until the run is aborted: right after the
      // tools, or in the first delivery turn.
      const waiting = afterTools && prompt.includes("ABORT_AFTER_TOOLS") ? "model waiting"
        : marker && prompt.includes("ABORT_DELIVERY") ? "delivery waiting" : undefined;
      if (waiting) {
        log(waiting);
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
      // Otherwise stay busy a little after the tools, so the test can clear
      // Pi's queues while both results are pending.
      if (afterTools) log("model busy");
      setTimeout(() => {
        stream.push({ type: "start", partial: message });
        if (calls) {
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
      }, afterTools ? 500 : 0);
      return stream;
    }
  });
}
`;

it(`never queues a scheduler wake or background result while Pi ${PI_VERSION} is busy, and lets an interrupt stand`, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-held-")));
  const agentDir = join(root, "agent");
  const sessions = join(root, "sessions");
  const extension = join(root, "fixture.ts");
  const log = join(root, "delivery.log");
  await mkdir(agentDir);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  await writeFile(extension, fixture);
  await writeFile(log, "");
  const parent = new RpcSubprocess({
    command: process.execPath,
    args: [PI_CLI, "--mode", "rpc", "--no-extensions", "--extension", extension,
      "--model", "fixture/model", "--thinking", "off", "--tools", "scheduler_submit,bg_probe"],
    cwd: root,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      OMPI_DELIVERY_LOG: log,
    },
  });
  let pending: number | undefined;
  parent.onEvent((event) => {
    if (event.type === "scheduler_pending" && event.scheduler) pending = event.scheduler.count;
  });
  const lines = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  const transcript = async () => {
    const [file] = await readdir(sessions, { recursive: true }).then(names => names.filter(name => name.endsWith(".jsonl")));
    const entries = (await readFile(join(sessions, file), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const replies: string[] = [];
    const delivered: string[] = [];
    for (const entry of entries) {
      const message = entry.message ?? entry;
      if (message.role === "assistant") {
        replies.push(...(message.content ?? []).filter((part: { type: string }) => part.type === "text").map((part: { text: string }) => part.text));
      } else {
        // One marker per delivered message; a wake's details repeat its prompt.
        const text = JSON.stringify(entry);
        const marker = /scheduler-wake|background-fixture/.test(text) && text.match(/(?:WAKE|RESULT)_[A-Z]+/);
        if (marker) delivered.push(marker[0]);
      }
    }
    return { replies, delivered };
  };
  // Pi's TUI Esc/dequeue drop queued extension follow-ups through clearQueue.
  // RPC exposes it on newer Pi only; elsewhere this request just fails.
  const clearQueue = () => parent.request({ type: "clear_queue" }).catch(() => undefined);
  try {
    await parent.prompt("GO A");
    await vi.waitFor(async () => expect(await lines()).toEqual(expect.arrayContaining(["wake received", "background finished", "model busy"])), { timeout: 10_000 });
    await clearQueue();
    await vi.waitFor(async () => expect((await transcript()).replies).toEqual(expect.arrayContaining(["SAW_WAKE_A", "SAW_RESULT_A"])), { timeout: 10_000 });
    await sleep(500);
    const normal = await transcript();
    expect(normal.delivered.sort()).toEqual(["RESULT_A", "WAKE_A"]);
    expect(normal.replies.filter(reply => reply.startsWith("SAW_")).sort()).toEqual(["SAW_RESULT_A", "SAW_WAKE_A"]);
    expect(pending).toBe(0); // The consumed wake released its keepalive.

    // Interrupt the model while both results are held: each is appended once,
    // no turn starts after the interrupt, and the wake's keepalive is released.
    await parent.prompt("GO B ABORT_AFTER_TOOLS");
    await vi.waitFor(async () => expect(await lines()).toContain("model waiting"), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await lines()).filter(line => line === "background finished")).toHaveLength(2), { timeout: 10_000 });
    await parent.request({ type: "abort" });
    await vi.waitFor(async () => expect((await transcript()).delivered).toEqual(expect.arrayContaining(["WAKE_B", "RESULT_B"])), { timeout: 10_000 });
    await sleep(500);
    const interrupted = await transcript();
    expect(interrupted.delivered.filter(marker => marker.endsWith("_B")).sort()).toEqual(["RESULT_B", "WAKE_B"]);
    expect(interrupted.replies.filter(reply => reply.endsWith("_B"))).toEqual([]);
    expect(pending).toBe(0);

    // Both extensions release at the same settle. Interrupting the first
    // delivery turn must also stop the other one from starting a turn.
    await parent.prompt("GO C ABORT_DELIVERY");
    await vi.waitFor(async () => expect(await lines()).toContain("delivery waiting"), { timeout: 10_000 });
    await parent.request({ type: "abort" });
    await vi.waitFor(async () => expect((await transcript()).delivered).toEqual(expect.arrayContaining(["WAKE_C", "RESULT_C"])), { timeout: 10_000 });
    await sleep(1_000);
    const second = await transcript();
    expect(second.delivered.filter(marker => marker.endsWith("_C")).sort()).toEqual(["RESULT_C", "WAKE_C"]);
    expect(second.replies.filter(reply => reply.endsWith("_C"))).toEqual([]);
    expect((await lines()).filter(line => line === "delivery waiting")).toHaveLength(1);
    expect(pending).toBe(0);

    // Nothing was ever sent while Pi was busy, and each result was sent once.
    const sends = (await lines()).filter(line => line.startsWith("send"));
    expect(sends.filter(line => !line.includes("idle=true"))).toEqual([]);
    expect(sends.map(line => line.split(" ")[1]).sort()).toEqual(["RESULT_A", "RESULT_B", "RESULT_C", "WAKE_A", "WAKE_B", "WAKE_C"]);
    expect(sends.filter(line => /_[AC] /.test(line) && line.endsWith("turn=false"))).toHaveLength(1);
    expect(sends.filter(line => line.includes("_B ")).every(line => line.endsWith("turn=false"))).toBe(true);
  } finally {
    await parent.close();
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

// Print and JSON modes on Pi 0.81.1 exit without waiting for a turn started
// inside agent_settled, so a wake held until then was lost; there it must take
// the follow-up queue, which drains within the run.
it.each([
  ["print", ["-p", "GO P"]],
  ["json", ["--mode", "json", "GO P"]],
])(`processes a scheduler wake that arrives mid-run in %s mode on Pi ${PI_VERSION}`, async (_mode, prompt) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-held-print-")));
  const agentDir = join(root, "agent");
  const sessions = join(root, "sessions");
  const extension = join(root, "fixture.ts");
  const log = join(root, "delivery.log");
  await mkdir(agentDir);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  await writeFile(extension, fixture);
  await writeFile(log, "");
  try {
    const run = promisify(execFile)(process.execPath, [PI_CLI, ...prompt, "--no-extensions", "--extension", extension,
      "--model", "fixture/model", "--thinking", "off", "--tools", "scheduler_submit,bg_probe"], {
      cwd: root,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessions,
        PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", OMPI_DELIVERY_LOG: log },
      timeout: 20_000,
    });
    run.child.stdin?.end(); // print mode reads piped stdin until EOF
    const { stdout } = await run;
    expect(await readFile(log, "utf8")).toContain("wake received");
    expect(stdout).toContain("SAW_WAKE_P");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
