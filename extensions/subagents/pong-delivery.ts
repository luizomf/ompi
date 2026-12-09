import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TerminalResult } from "./controller.ts";

const PONG_TYPE = "subagent-pong";
const RETRY_MS = 500;

type PongMessage = { content: string; details: unknown };

/**
 * Deliver each async completion pong exactly once, outside Pi's follow-up queue.
 *
 * A follow-up queued while the parent is busy can be dropped: Pi's interrupt
 * and dequeue paths clear that queue and restore only user text (#66). So the
 * extension never sends a pong while the parent is busy. It holds pongs and,
 * once the parent settles idle, sends one as its own turn; that turn settles
 * before the next is sent. After an interrupted run, every held pong is
 * appended to the conversation without starting a turn, so the result is
 * delivered and the interrupt stands.
 *
 * Compaction and tree navigation rewrite the conversation while no run is
 * active. Newer Pi reports them through `isIdle()`; older Pi reports idle, so
 * there the `session_before_*` event starts a hold that ends with the result
 * event, the event's abort signal, or the next settle. While pongs are held
 * and no run is active, delivery is re-checked shortly, so a cancelled or
 * failed operation that emits no result event does not strand them.
 */
export function createPongDelivery(
  pi: ExtensionAPI,
  build: (pong: TerminalResult) => PongMessage,
): (pong: TerminalResult) => void {
  const held: PongMessage[] = [];
  // Set synchronously when this module starts a turn, before Pi's agent_start.
  let busy = false;
  let ctx: ExtensionContext | undefined;
  let lastStopAborted = false;
  let maintenance = false;

  const send = (message: PongMessage, triggerTurn: boolean) => {
    pi.sendMessage(
      { customType: PONG_TYPE, content: message.content, display: true, details: message.details },
      triggerTurn ? { triggerTurn: true } : {},
    );
  };

  const startNext = () => {
    const next = held.shift();
    if (!next) return;
    busy = true;
    try {
      send(next, true);
    } catch (error) {
      busy = false;
      held.unshift(next);
      throw error;
    }
  };

  let retry: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (busy || held.length === 0) return;
    if (maintenance || !(ctx?.isIdle() ?? true)) {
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
    // A stale settled hook can arrive after a new run started.
    if (!current.isIdle()) return;
    const aborted = (event as { aborted?: boolean }).aborted ?? lastStopAborted;
    lastStopAborted = false;
    busy = false;
    maintenance = false;
    if (aborted) {
      for (const message of held.splice(0)) send(message, false);
      return;
    }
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

  return (pong) => {
    held.push(build(pong));
    release();
  };
}
