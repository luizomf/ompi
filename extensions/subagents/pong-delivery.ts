import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TerminalResult } from "./controller.ts";

const PONG_TYPE = "subagent-pong";

interface PendingPong {
  content: string;
  details: { id: number };
  parked: boolean;
}

/**
 * Deliver async completion pongs until they reach model context.
 *
 * A pong sent while the parent is streaming waits in Pi's follow-up queue.
 * Pi's interrupt and dequeue paths clear that queue and restore only user
 * text, silently dropping queued extension messages (#66). Keep each pong
 * until its `message_start`; on an idle settle, send it again. After an
 * interrupted run, park it for the next user turn instead of starting a turn.
 */
export function createPongDelivery(
  pi: ExtensionAPI,
  build: (pong: TerminalResult) => { content: string; details: { id: number } },
): (pong: TerminalResult) => void {
  const pending = new Map<number, PendingPong>();

  const deliver = (entry: PendingPong, options: Parameters<ExtensionAPI["sendMessage"]>[1]) => {
    pi.sendMessage({ customType: PONG_TYPE, content: entry.content, display: true, details: entry.details }, options);
  };

  pi.on("message_start", (event) => {
    const message = event.message as { role?: string; customType?: string; details?: { id?: unknown } };
    if (message.role !== "custom" || message.customType !== PONG_TYPE) return;
    if (typeof message.details?.id === "number") pending.delete(message.details.id);
  });

  pi.on("agent_settled", (event, ctx) => {
    // A stale settled hook can arrive after a new run started; its queue is live.
    if (!ctx.isIdle()) return;
    for (const entry of pending.values()) {
      if (entry.parked) continue;
      if ((event as { aborted?: boolean }).aborted) {
        entry.parked = true;
        deliver(entry, { deliverAs: "nextTurn" });
      } else {
        deliver(entry, { deliverAs: "followUp", triggerTurn: true });
      }
    }
  });

  pi.on("session_shutdown", () => {
    pending.clear();
  });

  return (pong) => {
    const message = build(pong);
    const entry: PendingPong = { content: message.content, details: message.details, parked: false };
    pending.set(message.details.id, entry);
    deliver(entry, { deliverAs: "followUp", triggerTurn: true });
  };
}
