import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { START_TIMEOUT_MS } from "../shared/held-delivery.ts";
import { RpcSubprocess } from "../subagents/rpc-child.ts";

// Held-delivery edges left after #75 (#77), each against a real root RPC Pi.
// The locked Pi by default; point OMPI_NATIVE_PI_CLI at another Pi's
// dist/cli.js to check a different runtime by hand.
const PI_CLI = process.env.OMPI_NATIVE_PI_CLI ?? resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const PI_VERSION = JSON.parse(readFileSync(join(dirname(PI_CLI), "..", "package.json"), "utf8")).version;
const NEWER_PI = Number(PI_VERSION.split(".")[0]) >= 1;

// The scheduler plus a second held-delivery instance ("RESULT_*" messages).
// Only the model, Queue acceptance and the faults are synthetic.
const fixture = `
import { appendFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { registerSchedulerExtension } from ${JSON.stringify(resolve("extensions/scheduler/index.ts"))};
import { createHeldDelivery } from ${JSON.stringify(resolve("extensions/shared/held-delivery.ts"))};
const log = (line) => appendFileSync(process.env.OMPI_DELIVERY_LOG, line + "\\n");
const gate = process.env.OMPI_DELIVERY_LOG + ".gate";
export default function (pi) {
  let ctx;
  pi.on("session_start", (_event, current) => { ctx = current; });
  const logged = { ...pi, sendMessage(message, options) {
    const marker = String(message.content).match(/(?:WAKE|RESULT)_[A-Z]+/)?.[0];
    log("send " + marker + " idle=" + ctx.isIdle() + " turn=" + Boolean(options?.triggerTurn));
    pi.sendMessage(message, options);
  } };
  // Callback delays for the next submissions; none runs it during acceptance.
  const delays = [];
  registerSchedulerExtension(logged, { runBq: async (invocation) => {
    const runner = invocation.args.slice(invocation.args.indexOf("--") + 1);
    const callback = () => promisify(execFile)(runner[0], runner.slice(1)).then(() => log("wake received"));
    const delay = delays.shift();
    if (delay === undefined) await callback();
    else setTimeout(callback, delay);
    return { code: 0, signal: null, cancelled: false, stdout: "accepted", stderr: "", stdoutTruncated: false, stderrTruncated: false };
  } });
  const deliver = createHeldDelivery(logged);
  const result = (marker) => deliver({ customType: "fixture-result", content: marker, details: undefined });

  // Edge 2: Pi 1.8.0 emits no agent_settled when a run fails before it
  // starts. A handler that breaks the tool loadout makes _prepareRun throw.
  let breakStart = false;
  pi.on("before_agent_start", (event) => {
    const wake = event.messageType === "custom" && JSON.stringify(event.message).match(/WAKE_[A-Z]+/)?.[0];
    if (!breakStart || !wake || !event.systemPromptOptions) return;
    breakStart = false;
    log("start broken " + wake);
    event.systemPromptOptions.selectedTools = undefined;
  });

  // Edge 4: a later settle handler awaits while another instance delivers.
  let gateSettle = false;
  pi.on("agent_settled", async () => {
    if (!gateSettle) return;
    gateSettle = false;
    result("RESULT_D");
    log("gate waiting");
    while (!existsSync(gate)) await sleep(20);
  });

  // Edge 3: a compaction cancelled by an extension, with a message held.
  pi.on("session_before_compact", () => {
    result("RESULT_K");
    log("compaction cancelled");
    return { cancel: true };
  });

  pi.registerProvider("fixture", {
    name: "Fixture", baseUrl: "http://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1024 }],
    streamSimple(model, context, options) {
      const last = context.messages.at(-1);
      const text = JSON.stringify(last);
      const go = last.role === "user" && text.match(/GO (\\w+)/)?.[1];
      const submit = (marker) => ({ type: "toolCall", id: "submit_" + marker, name: "scheduler_submit",
        arguments: { reentryPrompt: "WAKE_" + marker + ": inspect this heartbeat; never rerun it or administer OMQueue." } });
      let calls;
      if (go === "F") {
        breakStart = true;
        delays.push(300, 2000);
        calls = [submit("F"), submit("G")];
      } else if (go === "D") {
        gateSettle = true;
        calls = [submit("D")];
      }
      const marker = !go && last.role !== "toolResult" && text.match(/(WAKE|RESULT)_[A-Z]+/)?.[0];
      const reply = marker ? "SAW_" + marker : go ? "OK_" + go : "AFTER_TOOLS";
      const message = { role: "assistant", content: calls ?? [{ type: "text", text: reply }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: calls ? "toolUse" : "stop", timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      const prompt = [...context.messages].reverse().map(m => JSON.stringify(m)).find(t => /GO \\w/.test(t)) ?? "";
      if (marker && prompt.includes("ABORT_DELIVERY")) {
        log("delivery waiting");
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
      }, 0);
      return stream;
    }
  });
}
`;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function launch() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ompi-native-held-edges-")));
  const agentDir = join(root, "agent");
  const sessions = join(root, "sessions");
  const extension = join(root, "fixture.ts");
  const log = join(root, "delivery.log");
  await mkdir(agentDir);
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always", compaction: { keepRecentTokens: 1 } }));
  await writeFile(extension, fixture);
  await writeFile(log, "");
  const pi = new RpcSubprocess({
    command: process.execPath,
    args: [PI_CLI, "--mode", "rpc", "--no-extensions", "--extension", extension,
      "--model", "fixture/model", "--thinking", "off", "--tools", "scheduler_submit"],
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
  cleanup = async () => {
    await pi.close();
    await rm(root, { recursive: true, force: true });
  };
  const state = { pending: undefined as number | undefined };
  pi.onEvent((event) => {
    if (event.type === "scheduler_pending" && event.scheduler) state.pending = event.scheduler.count;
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
        const text = JSON.stringify(entry);
        const marker = /scheduler-wake|fixture-result/.test(text) && text.match(/(?:WAKE|RESULT)_[A-Z]+/);
        if (marker) delivered.push(marker[0]);
      }
    }
    return { replies, delivered };
  };
  return { pi, state, lines, transcript, gate: `${log}.gate` };
}

it(`recovers when a delivery turn fails before it starts on Pi ${PI_VERSION}`, async () => {
  const { pi, state, lines, transcript } = await launch();
  await pi.prompt("GO F");
  await vi.waitFor(async () => expect((await lines()).filter(line => line === "wake received")).toHaveLength(2), { timeout: 10_000 });
  // Newer Pi fails to start the first wake's run once. Its turn is requested
  // again, both wakes get one, and neither keepalive is stranded.
  const broken = (await lines()).find(line => line.startsWith("start broken"))?.split(" ")[2];
  if (NEWER_PI) expect(broken).toMatch(/^WAKE_[FG]$/);
  await vi.waitFor(async () => expect((await transcript()).replies).toEqual(expect.arrayContaining(["SAW_WAKE_F", "SAW_WAKE_G"])), { timeout: 15_000 });
  await vi.waitFor(() => expect(state.pending).toBe(0), { timeout: 5_000 });
  const { delivered } = await transcript();
  expect(delivered.sort()).toEqual(["WAKE_F", "WAKE_G"]);
}, 40_000);

it(`never starts a second delivery turn from a deliver() during a later settle handler on Pi ${PI_VERSION}`, async () => {
  const { pi, lines, transcript, gate } = await launch();
  await pi.prompt("GO D ABORT_DELIVERY");
  await vi.waitFor(async () => expect(await lines()).toContain("gate waiting"), { timeout: 10_000 });
  await writeFile(gate, "");
  await vi.waitFor(async () => expect(await lines()).toContain("delivery waiting"), { timeout: 10_000 });
  await pi.request({ type: "abort" });
  await vi.waitFor(async () => expect((await transcript()).delivered).toEqual(expect.arrayContaining(["WAKE_D", "RESULT_D"])), { timeout: 10_000 });
  await sleep(1_000);
  const { delivered, replies } = await transcript();
  expect(delivered.sort()).toEqual(["RESULT_D", "WAKE_D"]);
  expect(replies.filter(reply => reply.startsWith("SAW_"))).toEqual([]);
  expect((await lines()).filter(line => line === "delivery waiting")).toHaveLength(1);
}, 40_000);

it(`waits out a settle handler slower than the start timeout without a second turn on Pi ${PI_VERSION}`, async () => {
  const { pi, lines, transcript, gate } = await launch();
  await pi.prompt("GO D");
  await vi.waitFor(async () => expect(await lines()).toContain("gate waiting"), { timeout: 10_000 });
  // Newer Pi defers the wake's turn until this handler returns and reports
  // idle meanwhile; that wait is no failed start (#80).
  await sleep(START_TIMEOUT_MS + 1_500);
  await writeFile(gate, "");
  await vi.waitFor(async () => expect((await transcript()).replies).toEqual(expect.arrayContaining(["SAW_WAKE_D", "SAW_RESULT_D"])), { timeout: 10_000 });
  await sleep(1_000);
  const { delivered, replies } = await transcript();
  expect(delivered.sort()).toEqual(["RESULT_D", "WAKE_D"]);
  expect(replies.filter(reply => reply.startsWith("SAW_")).sort()).toEqual(["SAW_RESULT_D", "SAW_WAKE_D"]);
}, 40_000);

it(`releases a message held across a cancelled manual compaction on Pi ${PI_VERSION}`, async () => {
  const { pi, lines, transcript } = await launch();
  await pi.prompt("GO K");
  await vi.waitFor(async () => expect((await transcript()).replies).toContain("OK_K"), { timeout: 10_000 });
  await pi.request({ type: "compact" }).catch(() => undefined);
  expect(await lines()).toContain("compaction cancelled");
  if (NEWER_PI) {
    // Newer Pi reports compaction as not idle, so the message goes once it ends.
    await vi.waitFor(async () => expect((await transcript()).replies).toContain("SAW_RESULT_K"), { timeout: 5_000 });
    return;
  }
  // Pi 0.81.1 reports idle while compacting and emits no event when an
  // extension cancels or the compaction fails, so the hold lasts until the
  // next settle (#77).
  await sleep(2_000);
  expect((await transcript()).delivered).not.toContain("RESULT_K");
  await pi.prompt("GO L");
  await vi.waitFor(async () => expect((await transcript()).replies).toContain("SAW_RESULT_K"), { timeout: 10_000 });
}, 40_000);
