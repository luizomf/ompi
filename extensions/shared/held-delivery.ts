import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const RETRY_MS = 500;

// Every extension's agent_settled handlers receive the same event object.
// Newer Pi defers a turn started inside agent_settled and still reports idle
// meanwhile, so each instance with held messages would start one, and an
// interrupt of the first could not stop the rest. The first instance to claim
// a settle starts the only turn; the others wait for that turn's settle.
const CLAIMS = Symbol.for("ompi.held-delivery.settle-claims");
const settleClaims = ((globalThis as Record<symbol, unknown>)[CLAIMS] ??= new WeakSet<object>()) as WeakSet<object>;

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
 * settle.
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

  const send = (message: HeldMessage, turn: boolean, followUp = false) => {
    pi.sendMessage(
      { customType: message.customType, content: message.content, display: true, details: message.details },
      followUp ? { deliverAs: "followUp", triggerTurn: true } : turn ? { triggerTurn: true } : {},
    );
    options.onSent?.(message, turn);
  };

  const startTurn = (message: HeldMessage) => {
    busy = true;
    try {
      send(message, true);
    } catch (error) {
      busy = false;
      throw error;
    }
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

  const ready = () => !busy && !maintenance && (ctx?.isIdle() ?? true);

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
  pi.on("session_before_compact", hold);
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

  pi.on("agent_start", (_event, current) => {
    ctx = current;
    busy = true;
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
      for (const message of held.splice(0)) send(message, false);
      return;
    }
    if (held.length === 0 || settleClaims.has(event as object)) return;
    settleClaims.add(event as object);
    startNext();
  });

  pi.on("session_shutdown", () => {
    if (retry) clearTimeout(retry);
    retry = undefined;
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
