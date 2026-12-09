import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPongDelivery } from "./pong-delivery.ts";
import type { TerminalResult } from "./controller.ts";
import { buildPongMessage } from "./index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>;

// Drives the hooks in the order Pi emits them. `settle` omits `aborted` unless
// given, as the locked Pi 0.81.1 does; interrupts are then visible only as an
// assistant stopReason.
function setup() {
  const handlers = new Map<string, Handler>();
  const sendMessage = vi.fn();
  const pi = {
    sendMessage,
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  const send = createPongDelivery(pi, buildPongMessage);
  let idle = true;
  const ctx = { isIdle: () => idle } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx);
  const consume = (index: number) => emit("message_start", {
    message: { role: "custom", ...sendMessage.mock.calls[index][0] },
  });
  const run = async (stopReason = "stop") => {
    await emit("agent_start");
    await emit("message_end", { message: { role: "assistant", stopReason } });
  };
  const settle = (event: object = {}) => emit("agent_settled", event);
  const sentIds = () => sendMessage.mock.calls.map(([message]) => message.details.id);
  return { send, sendMessage, emit, consume, run, settle, sentIds, setIdle: (value: boolean) => { idle = value; } };
}

const pong = (id: number): TerminalResult => ({
  id, outcome: "completed", sessionRef: `session-${id}`, finalText: `result ${id}`,
});

describe("pong delivery", () => {
  it("sends each pong once as a turn-triggering follow-up and forgets it once consumed", async () => {
    const { send, sendMessage, consume, run, settle } = setup();
    await run();
    send(pong(1));
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ customType: "subagent-pong", details: { id: 1 } });
    expect(sendMessage.mock.calls[0][1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
    await consume(0);
    await settle();
    await run();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("does not resend a pong still in flight at the settle that follows its send", async () => {
    const { send, sendMessage, run, settle } = setup();
    await run();
    send(pong(1)); // queued mid-run, or deferred by Pi during the settle itself
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("re-delivers a pong that a later run settled without consuming, one per settle", async () => {
    const { send, sendMessage, consume, run, settle, sentIds, setIdle } = setup();
    await run();
    send(pong(1));
    send(pong(2));
    await settle(); // dequeue cleared both without aborting
    await run();
    setIdle(false);
    await settle(); // stale settled hook while a new run is busy
    expect(sendMessage).toHaveBeenCalledTimes(2);
    setIdle(true);
    await settle();
    expect(sentIds()).toEqual([1, 2, 1]);
    expect(sendMessage.mock.calls[2][1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
    await settle(); // the resend's run has not started: no second copy of 1, only 2
    expect(sentIds()).toEqual([1, 2, 1, 2]);
    await run();
    await consume(2);
    await consume(3);
    await settle();
    await run();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["the settled event", { aborted: true }, "stop"],
    ["the assistant stop reason (older Pi)", {}, "aborted"],
  ])("lets an interrupt stand, detected from %s, and delivers after the next normal run", async (_name, event, stopReason) => {
    const { send, sendMessage, consume, run, settle } = setup();
    await run();
    send(pong(1));
    await run(stopReason);
    await settle(event);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await run();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    await run();
    await consume(1);
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("tracks a continuation's pong separately from the same subagent's earlier one", async () => {
    const { send, sendMessage, consume, run, settle, sentIds } = setup();
    await run();
    send(pong(1));
    send(pong(1));
    await consume(1); // only the later pong reached the parent
    await settle();
    await run();
    await settle();
    expect(sentIds()).toEqual([1, 1, 1]);
    expect(sendMessage.mock.calls[2][0].details.delivery).toBe(sendMessage.mock.calls[0][0].details.delivery);
  });

  it("ignores other custom messages and forgets pending pongs on shutdown", async () => {
    const { send, sendMessage, emit, run, settle } = setup();
    send(pong(1));
    await emit("message_start", { message: { role: "custom", customType: "scheduler-wake", details: { delivery: 1 } } });
    await emit("session_shutdown");
    await run();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
