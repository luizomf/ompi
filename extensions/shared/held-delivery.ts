import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const RETRY_MS = 500;
// How long Pi may stay idle after a delivery turn was requested before this
// module treats the run as failed to start.
export const START_TIMEOUT_MS = 5_000;

// The turn one instance asked Pi to start that has not reached agent_start
// yet, shared by every instance on the session. While it is set, no instance
// starts another turn, so Pi runs at most one delivery turn per settle: newer
// Pi defers a turn started inside agent_settled and still reports idle until
// it starts, and an interrupt of the first could not stop a second. Every
// extension's context returns the same session manager, so it keys the state.
interface TurnState {
  starting: object | undefined;
}
const TURNS = Symbol.for("ompi.held-delivery.turns");
const turns = ((globalThis as Record<symbol, unknown>)[TURNS] ??= new WeakMap<object, TurnState>()) as WeakMap<object, TurnState>;

export interface HeldMessage {
  customType: string;
  content: string;
  details: unknown;
}

export interface HeldDeliveryOptions {
  /** Called after each send; `turn` is false when the message was appended without one. */
  onSent?: (message: HeldMessage, turn: boolean) => void;
}

/**
 * Deliver each turn-triggering extension message exactly once, outside Pi's
 * follow-up queue.
 *
 * A follow-up queued while the session is busy can be dropped: Pi's interrupt
 * and dequeue paths clear that queue and restore only user text (#66, #70). So
 * this never sends while the session is busy. It holds messages and, once the
 * session settles idle, sends one as its own turn; that turn settles before the
 * next is sent. After an interrupted run, every held message is appended to the
 * conversation without starting a turn, so it is delivered and the interrupt
 * stands.
 *
 * Compaction and tree navigation rewrite the conversation while no run is
 * active. Newer Pi reports them through `isIdle()`; older Pi reports idle, so
 * there the `session_before_*` event starts a hold that ends with the result
 * event, the event's abort signal, or the next settle. While messages are held
 * and no run is active, delivery is re-checked shortly, so a cancelled or
 * failed operation that emits no result event does not strand them.
 *
 * Each extension owns its own instance; at most one of them starts a turn per
 * settle, and none starts one while another's turn has not started yet.
 *
 * A run can fail before it starts: newer Pi then emits no agent_settled, and
 * the message that requested it never enters the conversation. If Pi stays
 * idle for START_TIMEOUT_MS without that message entering it, its turn is
 * requested once more; after a second failure it is appended without a turn,
 * as after an interrupt, and the next held message is sent. Pi marks a run
 * active as soon as it is requested, so a session still idle right after the
 * request means newer Pi deferred the turn until every agent_settled handler
 * returns. That wait is no failure, however long a handler awaits: the clock
 * starts when the deferred run begins preparing (before_agent_start, or an
 * automatic compaction ahead of it).
 *
 * Print and JSON modes have no interrupt or dequeue, and the locked Pi 0.81.1
 * does not wait for a turn started inside agent_settled before they exit.
 * There every message goes straight to the follow-up queue, which drains
 * within the current run.
 */
export function createHeldDelivery(
  pi: ExtensionAPI,
  options: HeldDeliveryOptions = {},
): (message: HeldMessage) => void {
  const held: HeldMessage[] = [];
  // Set synchronously when this module starts a turn, before Pi's agent_start.
  let busy = false;
  let ctx: ExtensionContext | undefined;
  let lastStopAborted = false;
  let maintenance = false;
  const own: TurnState = { starting: undefined };
  const shared = (): TurnState => {
    let key: object | undefined;
    try {
      key = ctx?.sessionManager;
    } catch {
      // A stale context after a session replacement.
    }
    if (!key) return own;
    let state = turns.get(key);
    if (!state) turns.set(key, state = { starting: undefined });
    return state;
  };

  const send = (message: HeldMessage, turn: boolean, followUp = false) => {
    pi.sendMessage(
      { customType: message.customType, content: message.content, display: true, details: message.details },
      followUp ? { deliverAs: "followUp", triggerTurn: true } : turn ? { triggerTurn: true } : {},
    );
    options.onSent?.(message, turn);
  };

  // The message whose turn this instance requested, until it enters the
  // conversation, and the messages whose turn already failed to start once.
  let starting: { token: object; message: HeldMessage; deferred: boolean } | undefined;
  const retried = new WeakSet<HeldMessage>();
  // The requested turn did not start: try it once more; a second failure
  // appends its message without a turn.
  const startFailed = () => {
    if (!starting) return;
    const { token, message } = starting;
    starting = undefined;
    if (shared().starting === token) shared().starting = undefined;
    busy = false;
    if (!retried.has(message)) {
      retried.add(message);
      held.unshift(message);
      return;
    }
    try {
      send(message, false);
    } catch {
      // The session is gone; nothing can take the message.
    }
  };

  let startWatch: ReturnType<typeof setTimeout> | undefined;
  const watchStart = () => {
    if (startWatch) clearTimeout(startWatch);
    startWatch = setTimeout(() => {
      startWatch = undefined;
      if (!starting) return;
      // Still preparing the run (newer Pi), or another run holds the session.
      if (!(ctx?.isIdle() ?? true)) {
        watchStart();
        return;
      }
      startFailed();
      release();
    }, START_TIMEOUT_MS);
    startWatch.unref?.();
  };

  const startTurn = (message: HeldMessage) => {
    const token = {};
    busy = true;
    shared().starting = token;
    starting = { token, message, deferred: false };
    try {
      send(message, true);
    } catch (error) {
      busy = false;
      starting = undefined;
      if (shared().starting === token) shared().starting = undefined;
      throw error;
    }
    // Pi marks a started run active synchronously; still idle means newer Pi
    // queued the turn behind the agent_settled handlers still running.
    if (starting?.token === token && ctx?.isIdle()) starting.deferred = true;
    else watchStart();
  };

  // The deferred run began preparing, so the settle emission is over and an
  // idle session from here on is a run that failed to start.
  const deferredRunBegan = () => {
    if (!starting?.deferred) return;
    starting.deferred = false;
    watchStart();
  };

  const startNext = () => {
    const next = held.shift();
    if (!next) return;
    try {
      startTurn(next);
    } catch (error) {
      held.unshift(next);
      throw error;
    }
  };

  const ready = () => !busy && !maintenance && shared().starting === undefined && (ctx?.isIdle() ?? true);

  let retry: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (busy || held.length === 0) return;
    if (!ready()) {
      retry ??= setTimeout(() => {
        retry = undefined;
        release();
      }, RETRY_MS);
      retry.unref?.();
      return;
    }
    startNext();
  };

  pi.on("session_start", (_event, current) => {
    ctx = current;
  });

  const hold = (event: unknown, current: ExtensionContext) => {
    ctx = current;
    // Newer Pi already reports this operation as not idle.
    if (!current.isIdle()) return;
    maintenance = true;
    (event as { signal?: AbortSignal }).signal?.addEventListener("abort", () => {
      maintenance = false;
      release();
    }, { once: true });
  };
  pi.on("session_before_compact", (event, current) => {
    // An automatic compaction runs as a deferred run prepares; a manual one
    // can come at any time.
    if (event.reason !== "manual") deferredRunBegan();
    hold(event, current);
  });
  pi.on("session_before_tree", hold);
  // Pi emits these before it clears its compaction state and reconnects the
  // agent, so release on the next macrotask.
  const resume = (_event: unknown, current: ExtensionContext) => {
    ctx = current;
    maintenance = false;
    setTimeout(release, 0);
  };
  pi.on("session_compact", resume);
  pi.on("session_tree", resume);
  (pi.on as (event: string, handler: typeof resume) => void)("session_compact_failed", resume);

  pi.on("before_agent_start", (_event, current) => {
    ctx = current;
    deferredRunBegan();
  });

  pi.on("agent_start", (_event, current) => {
    ctx = current;
    busy = true;
    shared().starting = undefined;
  });

  // The requested turn's message entered the conversation: it started.
  pi.on("message_start", (event) => {
    const message = event.message as { role?: string; customType?: string; content?: unknown };
    if (starting && message.role === "custom" && message.customType === starting.message.customType
      && message.content === starting.message.content) starting = undefined;
  });

  // Older Pi has no `aborted` on agent_settled; the last assistant stop says it.
  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; stopReason?: string };
    if (message.role === "assistant") lastStopAborted = message.stopReason === "aborted";
  });

  pi.on("agent_settled", (event, current) => {
    ctx = current;
    // A stale settled hook, or another extension's turn, can make Pi busy here.
    if (!current.isIdle()) return;
    const aborted = (event as { aborted?: boolean }).aborted ?? lastStopAborted;
    lastStopAborted = false;
    busy = false;
    maintenance = false;
    if (aborted) {
      // A requested turn interrupted before its message entered the
      // conversation is appended like the held ones.
      const unstarted = starting?.message;
      starting = undefined;
      for (const message of unstarted ? [unstarted, ...held.splice(0)] : held.splice(0)) send(message, false);
      return;
    }
    // A run started and settled without the requested message (the gate
    // only clears on agent_start), so that turn did not start either.
    if (starting && shared().starting !== starting.token) startFailed();
    // Another instance already asked for this settle's turn.
    if (held.length === 0 || shared().starting) return;
    startNext();
  });

  pi.on("session_shutdown", () => {
    if (retry) clearTimeout(retry);
    retry = undefined;
    if (startWatch) clearTimeout(startWatch);
    startWatch = undefined;
    starting = undefined;
    shared().starting = undefined;
    held.length = 0;
    busy = false;
    maintenance = false;
    ctx = undefined;
  });

  return (message) => {
    if (ctx?.mode === "print" || ctx?.mode === "json") {
      send(message, true, true);
      return;
    }
    // An idle session takes the message at once; a failed send stays the
    // caller's error and is not retried.
    if (held.length === 0 && ready()) {
      startTurn(message);
      return;
    }
    held.push(message);
    release();
  };
}
