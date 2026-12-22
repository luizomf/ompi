import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHeldDelivery, START_TIMEOUT_MS, type HeldMessage } from "./held-delivery.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void | Promise<void>;

// Pi marks a run active as soon as a turn is requested, except inside
// agent_settled, where Pi defers it until every handler returns and
// stays idle meanwhile.
function fakeSend(state: { idle: boolean; settling: boolean }) {
  return vi.fn((_message: HeldMessage & { display?: boolean; details: any }, options?: { triggerTurn?: boolean }) => {
    if (options?.triggerTurn && !state.settling) state.idle = false;
  });
}

// Drives the hooks in the order Pi emits them.
function setup() {
  const handlers = new Map<string, Handler>();
  const state = { idle: true, settling: false };
  const sendMessage = fakeSend(state);
  const pi = {
    sendMessage,
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as ExtensionAPI;
  const onSent = vi.fn();
  const send = createHeldDelivery(pi, { onSent });
  const ctx = { isIdle: () => state.idle } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => {
    state.settling = name === "agent_settled";
    try {
      await handlers.get(name)?.(event, ctx);
    } finally {
      state.settling = false;
    }
  };
  // Pi starts a requested turn's run with that message.
  const start = async (withRequested = true) => {
    state.idle = false;
    await emit("agent_start");
    const [requested, options] = sendMessage.mock.calls.at(-1) ?? [];
    if (withRequested && options?.triggerTurn) await emit("message_start", { message: { role: "custom", ...requested } });
  };
  const settle = async (aborted = false) => {
    state.idle = true;
    await emit("agent_settled", { aborted });
  };
  const sent = () => sendMessage.mock.calls.map(([message, options]) => [message.details.id, options]);
  return { send, sendMessage, onSent, emit, start, settle, sent, setIdle: (value: boolean) => { state.idle = value; } };
}

const message = (id: number): HeldMessage => ({ customType: "test-result", content: `result ${id}`, details: { id } });
const TURN = { triggerTurn: true };

describe("held delivery", () => {
  it("starts a turn at once for an idle parent, without the follow-up queue", async () => {
    const { send, sendMessage, emit, sent } = setup();
    await emit("session_start");
    send(message(1));
    expect(sendMessage.mock.calls[0][0]).toEqual({ customType: "test-result", content: "result 1", display: true, details: { id: 1 } });
    expect(sent()).toEqual([[1, TURN]]);
  });

  it("holds messages while the parent is busy and sends one per idle settle", async () => {
    const { send, start, settle, sent } = setup();
    await start();
    send(message(1));
    send(message(2));
    expect(sent()).toEqual([]);
    await settle();
    expect(sent()).toEqual([[1, TURN]]);
    await start();
    await settle();
    expect(sent()).toEqual([[1, TURN], [2, TURN]]);
    await start();
    await settle();
    expect(sent()).toHaveLength(2);
  });

  it("does not start a second turn for a message that arrives before its predecessor's run starts", async () => {
    const { send, start, settle, sent } = setup();
    send(message(1)); // idle: this module starts a turn, Pi's agent_start comes later
    send(message(2));
    expect(sent()).toEqual([[1, TURN]]);
    await start();
    await settle();
    expect(sent()).toEqual([[1, TURN], [2, TURN]]);
  });

  it("ignores a stale settled hook while a new run is busy", async () => {
    const { send, emit, start, sent, setIdle } = setup();
    await start();
    send(message(1));
    setIdle(false);
    await emit("agent_settled", {});
    expect(sent()).toEqual([]);
  });

  it("appends every held message without a turn after an interrupt", async () => {
    const { send, start, settle, sent } = setup();
    await start();
    send(message(1));
    send(message(2));
    await settle(true);
    expect(sent()).toEqual([[1, {}], [2, {}]]);
    await start();
    await settle();
    expect(sent()).toHaveLength(2);
  });

  it.each([
    ["compaction", "session_before_compact", "session_compact"],
    ["a failed compaction", "session_before_compact", "session_compact_failed"],
    ["tree navigation", "session_before_tree", "session_tree"],
  ])("holds messages during %s and releases them afterwards", async (_name, before, after) => {
    const { send, emit, sent, setIdle } = setup();
    await emit("session_start");
    setIdle(false); // Pi counts the operation as not idle
    await emit(before);
    send(message(1));
    send(message(2));
    expect(sent()).toEqual([]);
    await emit(after); // still not idle while the result event runs
    setIdle(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sent()).toEqual([[1, TURN]]);
  });

  it("releases messages once Pi reports idle after a cancelled tree navigation, without a settle", async () => {
    vi.useFakeTimers();
    try {
      const { send, emit, sent, setIdle } = setup();
      await emit("session_start");
      setIdle(false); // the branch summary already counts as not idle
      await emit("session_before_tree", { signal: new AbortController().signal });
      send(message(1));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent()).toEqual([]);
      setIdle(true); // cancelled: no session_tree, no agent_settled
      await vi.advanceTimersByTimeAsync(600);
      expect(sent()).toEqual([[1, TURN]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports each send to onSent, with whether it started a turn", async () => {
    const { send, onSent, start, settle } = setup();
    send(message(1));
    await start();
    send(message(2));
    send(message(3));
    await settle();
    await start();
    await settle(true);
    expect(onSent.mock.calls.map(([sentMessage, turn]) => [sentMessage.details.id, turn])).toEqual([[1, true], [2, true], [3, false]]);
  });

  it("leaves a failed immediate send to the caller without retrying it", async () => {
    const { send, sendMessage, start, settle, sent } = setup();
    sendMessage.mockImplementationOnce(() => { throw new Error("send failed"); });
    expect(() => send(message(1))).toThrow("send failed");
    await start();
    await settle();
    expect(sent()).toEqual([[1, TURN]]); // only the failed attempt
  });

  // Several instances on one Pi, as each extension owns one.
  function instances(count: number) {
    const handlers = new Map<string, Handler[]>();
    const state = { idle: true, settling: false };
    const sendMessage = fakeSend(state);
    const pi = {
      sendMessage,
      on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    } as unknown as ExtensionAPI;
    const sends = Array.from({ length: count }, () => createHeldDelivery(pi));
    // Like Pi, every instance sees one session manager and one event object.
    const ctx = { isIdle: () => state.idle, sessionManager: {} } as unknown as ExtensionContext;
    const emit = async (name: string, event: unknown = {}) => {
      state.settling = name === "agent_settled";
      try {
        for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
      } finally {
        state.settling = false;
      }
    };
    const sent = () => sendMessage.mock.calls.map(([message, options]) => [message.customType, options]);
    const start = async () => {
      state.idle = false;
      await emit("agent_start");
      const [requested, options] = sendMessage.mock.calls.at(-1) ?? [];
      if (options?.triggerTurn) await emit("message_start", { message: { role: "custom", ...requested } });
    };
    return { sends, emit, start, sent, setIdle: (value: boolean) => { state.idle = value; } };
  }

  it("starts one turn per settle across instances, so an interrupt of it stops the rest", async () => {
    const { sends: [first, second], emit, start, sent, setIdle } = instances(2);
    await emit("session_start");
    await start();
    first({ customType: "a", content: "a", details: undefined });
    second({ customType: "b", content: "b", details: undefined });
    setIdle(true); // a turn started inside agent_settled is deferred
    await emit("agent_settled", {});
    expect(sent()).toEqual([["a", TURN]]);
    await start();
    setIdle(true);
    await emit("agent_settled", { aborted: true });
    expect(sent()).toEqual([["a", TURN], ["b", {}]]);
  });

  it("holds a message from another instance while a requested turn has not started (#77)", async () => {
    const { sends: [first, second], emit, start, sent, setIdle } = instances(2);
    await emit("session_start");
    first({ customType: "a", content: "a", details: undefined });
    // Pi still reports idle while that turn waits for the settle
    // handlers to finish, e.g. one that awaits.
    second({ customType: "b", content: "b", details: undefined });
    expect(sent()).toEqual([["a", TURN]]);
    await start();
    setIdle(true);
    await emit("agent_settled", { aborted: true });
    expect(sent()).toEqual([["a", TURN], ["b", {}]]);
  });

  it("retries a turn that never starts once, then appends its message and moves on, across instances (#77)", async () => {
    vi.useFakeTimers();
    try {
      const { sends: [first, second], emit, start, sent, setIdle } = instances(2);
      await emit("session_start");
      first({ customType: "a", content: "a", details: undefined });
      second({ customType: "b", content: "b", details: undefined });
      // The request started the run, which is still preparing: keep waiting.
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS * 2);
      expect(sent()).toEqual([["a", TURN]]);
      setIdle(true); // the run failed before it started, no settle
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
      expect(sent()).toEqual([["a", TURN], ["a", TURN]]);
      setIdle(true); // the retry's run fails the same way
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS + 600);
      expect(sent()).toEqual([["a", TURN], ["a", TURN], ["a", {}], ["b", TURN]]);
      await start();
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS * 2);
      expect(sent()).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a turn deferred behind slow settle handlers before counting a failed start (#80)", async () => {
    vi.useFakeTimers();
    try {
      const { send, emit, start, settle, sent, setIdle } = setup();
      await start();
      send(message(1));
      await settle(); // Pi defers the requested turn and stays idle
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS * 3);
      expect(sent()).toEqual([[1, TURN]]);
      await emit("before_agent_start"); // the handlers returned; the run prepares
      setIdle(false);
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS * 2);
      expect(sent()).toEqual([[1, TURN]]);
      setIdle(true); // and then fails before it starts
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);
      expect(sent()).toEqual([[1, TURN], [1, TURN]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a requested turn whose message another run started without (#77)", async () => {
    vi.useFakeTimers();
    try {
      const { send, start, settle, sent } = setup();
      send(message(1));
      await start(false); // a user prompt won the race; message 1 never entered
      send(message(2));
      await settle();
      expect(sent()).toEqual([[1, TURN], [1, TURN]]);
      await start();
      await settle();
      expect(sent()).toEqual([[1, TURN], [1, TURN], [2, TURN]]);
      await start();
      await settle();
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS * 2);
      expect(sent()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("appends a requested turn's message when the run is interrupted before it enters", async () => {
    const { send, start, settle, sent } = setup();
    send(message(1));
    await start(false);
    await settle(true);
    expect(sent()).toEqual([[1, TURN], [1, {}]]);
  });

  it.each(["print", "json"])("queues straight to the follow-up queue in %s mode, which drains within the run", async (mode) => {
    const handlers = new Map<string, Handler>();
    const sendMessage = vi.fn();
    const onSent = vi.fn();
    const pi = { sendMessage, on: (name: string, handler: Handler) => handlers.set(name, handler) } as unknown as ExtensionAPI;
    const send = createHeldDelivery(pi, { onSent });
    const ctx = { mode, isIdle: () => false } as unknown as ExtensionContext;
    await handlers.get("session_start")?.({}, ctx);
    await handlers.get("agent_start")?.({}, ctx);
    send(message(1));
    expect(sendMessage.mock.calls.map(([sentMessage, options]) => [sentMessage.details.id, options]))
      .toEqual([[1, { deliverAs: "followUp", triggerTurn: true }]]);
    expect(onSent).toHaveBeenCalledWith(message(1), true);
  });

  it("discards held messages on shutdown", async () => {
    const { send, emit, start, settle, sent } = setup();
    await start();
    send(message(1));
    await emit("session_shutdown");
    await settle();
    expect(sent()).toEqual([]);
  });
});
