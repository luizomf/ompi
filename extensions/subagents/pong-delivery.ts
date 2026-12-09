import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TerminalResult } from "./controller.ts";

const PONG_TYPE = "subagent-pong";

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

  pi.on("session_start", (_event, current) => {
    ctx = current;
  });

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
    if (aborted) {
      for (const message of held.splice(0)) send(message, false);
      return;
    }
    startNext();
  });

  pi.on("session_shutdown", () => {
    held.length = 0;
    busy = false;
    ctx = undefined;
  });

  return (pong) => {
    held.push(build(pong));
    if (!busy && (ctx?.isIdle() ?? true)) startNext();
  };
}
