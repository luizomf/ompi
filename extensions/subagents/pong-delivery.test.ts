import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPongDelivery } from "./pong-delivery.ts";
import type { TerminalResult } from "./controller.ts";
import { buildPongMessage } from "./index.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>;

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
  // What Pi emits when a queued or started custom message enters model context.
  const consume = (index: number) => emit("message_start", {
    message: { role: "custom", ...sendMessage.mock.calls[index][0] },
  });
  return { send, sendMessage, emit, consume, setIdle: (value: boolean) => { idle = value; } };
}

const pong = (id: number): TerminalResult => ({
  id, outcome: "completed", sessionRef: `session-${id}`, finalText: `result ${id}`,
});

describe("pong delivery", () => {
  it("sends each pong once as a turn-triggering follow-up and forgets it once consumed", async () => {
    const { send, sendMessage, emit, consume } = setup();
    send(pong(1));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({ customType: "subagent-pong", details: { id: 1 } });
    expect(sendMessage.mock.calls[0][1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
    await consume(0);
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("re-delivers a queued pong that a run settled without consuming (queue cleared by Pi)", async () => {
    const { send, sendMessage, emit, consume, setIdle } = setup();
    send(pong(1));
    send(pong(2));
    await consume(1);
    // A stale settled hook while a new run is busy must not resend.
    setIdle(false);
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    setIdle(true);
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage.mock.calls[2][0]).toMatchObject({ details: { id: 1 } });
    expect(sendMessage.mock.calls[2][1]).toEqual({ deliverAs: "followUp", triggerTurn: true });
    await consume(2);
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it("keeps a pong dropped by an interrupt for the next turn without starting one", async () => {
    const { send, sendMessage, emit, consume } = setup();
    send(pong(1));
    await emit("agent_settled", { aborted: true });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1][1]).toEqual({ deliverAs: "nextTurn" });
    // Parked for the next user turn: unrelated settles do not duplicate it.
    await emit("agent_settled", { aborted: false });
    await emit("agent_settled", { aborted: true });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    await consume(1);
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("ignores other custom messages and forgets pending pongs on shutdown", async () => {
    const { send, sendMessage, emit } = setup();
    send(pong(1));
    await emit("message_start", { message: { role: "custom", customType: "scheduler-wake", details: { id: 1 } } });
    await emit("session_shutdown");
    await emit("agent_settled", { aborted: false });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
