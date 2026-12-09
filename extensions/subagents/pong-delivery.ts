import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TerminalResult } from "./controller.ts";

const PONG_TYPE = "subagent-pong";

interface PendingPong {
  content: string;
  details: { id: number; delivery: number };
  /** Runs started before this pong was sent. */
  sentAfterRuns: number;
}

/**
 * Deliver async completion pongs until they reach model context.
 *
 * A pong sent while the parent is streaming waits in Pi's follow-up queue.
 * Pi's interrupt and dequeue paths clear that queue and restore only user
 * text, silently dropping queued extension messages (#66). Keep each pong
 * until its `message_start`. After a normal idle settle, send again the
 * oldest pong that a whole run has since started and settled without
 * consuming: a queued original drains inside such a run, so only a dropped
 * one qualifies, and a pong still in flight (sent mid-run or during the
 * settle itself) is never doubled. One resend per settle: its own run
 * settles before the next. After an aborted run, resend nothing: the
 * interrupt stands, and a surviving original drains with the next run.
 */
export function createPongDelivery(
  pi: ExtensionAPI,
  build: (pong: TerminalResult) => { content: string; details: { id: number } },
): (pong: TerminalResult) => void {
  // Keyed per delivery: a continuation reuses its subagent ID.
  const pending = new Map<number, PendingPong>();
  let nextDelivery = 1;
  let lastStopAborted = false;
  let runs = 0;

  const deliver = (entry: PendingPong) => {
    pi.sendMessage(
      { customType: PONG_TYPE, content: entry.content, display: true, details: entry.details },
      { deliverAs: "followUp", triggerTurn: true },
    );
  };

  pi.on("message_start", (event) => {
    const message = event.message as { role?: string; customType?: string; details?: { delivery?: unknown } };
    if (message.role !== "custom" || message.customType !== PONG_TYPE) return;
    if (typeof message.details?.delivery === "number") pending.delete(message.details.delivery);
  });

  pi.on("agent_start", () => {
    runs++;
  });

  // Older Pi has no `aborted` on agent_settled; the last assistant stop says it.
  pi.on("message_end", (event) => {
    const message = event.message as { role?: string; stopReason?: string };
    if (message.role === "assistant") lastStopAborted = message.stopReason === "aborted";
  });

  pi.on("agent_settled", (event, ctx) => {
    const aborted = (event as { aborted?: boolean }).aborted ?? lastStopAborted;
    lastStopAborted = false;
    // A stale settled hook can arrive after a new run started; its queue is live.
    if (aborted || !ctx.isIdle()) return;
    for (const entry of pending.values()) {
      if (entry.sentAfterRuns < runs) {
        entry.sentAfterRuns = runs;
        deliver(entry);
        return;
      }
    }
  });

  pi.on("session_shutdown", () => {
    pending.clear();
  });

  return (pong) => {
    const message = build(pong);
    const entry: PendingPong = {
      content: message.content,
      details: { ...message.details, delivery: nextDelivery++ },
      sentAfterRuns: runs,
    };
    pending.set(entry.details.delivery, entry);
    deliver(entry);
  };
}
