import { initTheme, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { RENDER_HINTS } from "../tests/render-hints.ts";
import type { OwnershipRuntime, SubagentView, TerminalResult } from "./controller.ts";
import subagentsExtension, {
  buildActiveUi,
  buildConversationList,
  buildDirectResult,
  buildOwnershipStatus,
  buildPongMessage,
} from "./index.ts";

function view(overrides: Partial<SubagentView>): SubagentView {
  return {
    id: 1,
    state: "running",
    active: true,
    startedAt: 1_000,
    cwd: "/repo",
    model: "provider/model",
    thinking: "medium",
    ...overrides,
  };
}

describe("subagent tool guidance", () => {
  it("tells the orchestrator to release its turn instead of waiting or polling", () => {
    const tools: Array<{ name: string; description: string; promptGuidelines?: string[] }> = [];
    const pi = {
      registerTool: (tool: { name: string; description: string; promptGuidelines?: string[] }) => tools.push(tool),
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      on: () => undefined,
      getThinkingLevel: () => "medium",
      sendMessage: () => undefined,
    } as unknown as ExtensionAPI;

    subagentsExtension(pi);

    const guidance = tools.flatMap((tool) => tool.promptGuidelines ?? []).join(" ");
    expect(guidance).toContain("never wait, sleep, or poll");
    expect(guidance).toContain("end the response");
    expect(guidance).toMatch(/independent delegations.*same turn.*concurrently.*do not wait/s);
    expect(guidance).toContain("subagent_list");
  });
});

describe("ownership status operation", () => {
  it("registers an on-demand active subtree tool and command without changing the default widget", async () => {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const pi = {
      registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: unknown) => commands.set(name, command),
      registerMessageRenderer: () => undefined,
      on: () => undefined,
      getThinkingLevel: () => "medium",
      sendMessage: () => undefined,
      events: { emit: () => undefined },
    } as unknown as ExtensionAPI;

    subagentsExtension(pi);

    expect(tools.has("subagent_status")).toBe(true);
    expect(commands.has("subtree")).toBe(true);
    expect(tools.get("subagent_status").description).toContain("active ownership subtree");
    const result = await tools.get("subagent_status").execute();
    expect(result.content[0].text).toContain("self · depth 1 · current");
    expect(result.details.nodes).toEqual([
      { runtimeId: "self", depth: 1, state: "current" },
    ]);
  });
});

describe("subagent presentation", () => {
  it("exposes waiting callbacks, their age, and management actions without claiming Queue state", () => {
    const scheduler = { count: 1, oldestPendingAt: 1000, pendingIds: ["44b5f82e-a65b-4e5d-a7ed-6e41b4f40611"], omitted: 0 };
    const waiting = view({ state: "waiting-scheduler", scheduler });
    const ui = buildActiveUi([waiting], 61_000);
    expect(ui.lines?.[0]).toContain("waiting-scheduler");
    expect(ui.lines?.[0]).toContain("1 pending (60s old");
    const list = buildConversationList([waiting]);
    expect(list.text).toContain("subagent_steer");
    expect(list.text).toContain("subagent_interrupt");
    expect(list.text).toContain(scheduler.pendingIds[0]);
    expect(list.text).toContain("not Queue state");
    const ownership = buildOwnershipStatus(1, [{ path: [1], parentPath: [], id: 1, depth: 2, state: "waiting-scheduler", model: "p/m", thinking: "high", scheduler }]);
    expect(ownership.nodes[1].scheduler).toEqual(scheduler);
    expect(ownership.lines[1]).toContain("scheduler: 1 pending");
  });
  it("shows direct widget lines and direct, nested, and total footer counts", () => {
    const ownership: OwnershipRuntime[] = [
      {
        path: [1], parentPath: [], id: 1, depth: 2, state: "running",
        model: "provider/model", thinking: "medium",
      },
      {
        path: [1, 7], parentPath: [1], id: 7, depth: 3, state: "running",
        model: "provider/model", thinking: "medium",
      },
      {
        path: [2], parentPath: [], id: 2, depth: 2, state: "finalizing",
        model: "provider/model", thinking: "medium",
      },
      {
        path: [2, 8], parentPath: [2], id: 8, depth: 3, state: "running",
        model: "provider/model", thinking: "medium",
      },
    ];
    const presentation = buildActiveUi([
      view({ id: 1, name: "reader", currentTool: "read", preview: "visible progress" }),
      view({ id: 2, state: "finalizing" }),
      view({ id: 3, active: false, state: "completed" }),
    ], 4_500, ownership);

    expect(presentation.status).toBe("direct: 2 • nested: 2 • total: 4");
    expect(presentation.lines).toHaveLength(2);
    expect(presentation.lines?.[0]).toContain("#1 reader · running · 3s · provider/model · reasoning medium · read · visible progress");
    expect(presentation.lines?.join(" ")).not.toContain("#3");
    expect(buildActiveUi([view({ active: false, state: "completed" })], 5_000)).toEqual({});
  });

  it.each(["completed", "failed", "interrupted"] as const)("distinguishes %s child state from result receipt in snapshots", (state) => {
    const list = buildConversationList([view({ active: false, state })]);

    expect(list.text).toContain(`#1: ${state}`);
    expect(list.text).toMatch(/terminal child state does not confirm.*received the result/s);
    expect(list.text).toMatch(/held while the parent is working.*current turn/s);
    expect(list.text).toContain("end this response");
    expect(list.text).toContain("do not poll or read the session file merely to bypass pending delivery");
    expect(list.details.subagents[0]).toMatchObject({ state, active: false });
  });

  it("bounds long-lived direct-conversation inventories and marks every omission", () => {
    const views = Array.from({ length: 75 }, (_, index) => view({
      id: index + 1,
      active: false,
      state: "failed",
      name: `worker-${index + 1}-${"n".repeat(200)}`,
      cwd: `/repo/${"c".repeat(700)}`,
      model: `provider/${"m".repeat(300)}`,
      sessionRef: `/sessions/${index + 1}.jsonl`,
      error: `failure-${"e".repeat(2_000)}`,
      tools: Array.from({ length: 40 }, (_, tool) => `tool-${tool + 1}`),
    }));

    const list = buildConversationList(views);

    expect(list.details).toMatchObject({ total: 75, omitted: 55, textTruncated: false });
    expect(list.details.subagents).toHaveLength(20);
    expect(list.details.subagents[0].id).toBe(56);
    expect(list.details.subagents.at(-1)).toMatchObject({
      id: 75,
      sessionRef: "/sessions/75.jsonl",
      toolsOmitted: 24,
    });
    expect(list.details.subagents[0].tools).toHaveLength(16);
    expect(list.text).toContain("[55 known conversations omitted; all active entries shown]");
    expect(list.text).toContain("characters omitted");
    expect(list.text.length).toBeLessThanOrEqual(16_000);
  });

  it("retains old active entries while bounding a long-lived conversation inventory", () => {
    const views = Array.from({ length: 30 }, (_, index) => view({
      id: index + 1,
      active: index === 0,
      state: index === 0 ? "running" : "completed",
    }));

    const list = buildConversationList(views);

    expect(list.details).toMatchObject({ total: 30, omitted: 10 });
    expect(list.details.subagents).toHaveLength(20);
    expect(list.details.subagents.map((item) => item.id)).toEqual([
      1,
      ...Array.from({ length: 19 }, (_, index) => index + 12),
    ]);
    expect(list.text).toContain("all active entries shown");
  });

  it("builds an on-demand active ownership tree with owner-scoped runtime IDs", () => {
    const status = buildOwnershipStatus(2, [{
      path: [3],
      parentPath: [],
      id: 3,
      depth: 3,
      state: "interrupting",
      name: "leaf",
      model: "provider/model",
      thinking: "high",
    }]);

    expect(status.lines[0]).toContain("self · depth 2 · current");
    expect(status.lines[1]).toContain("runtime 3 (leaf)");
    expect(status.lines[1]).toContain("depth 3 · interrupting");
    expect(status.lines[1]).toContain("parent self");
    expect(status.lines[1]).toContain("owner-local ID #3");
    expect(status.nodes).toEqual([
      { runtimeId: "self", depth: 2, state: "current" },
      {
        runtimeId: "3",
        parentRuntimeId: "self",
        managementId: 3,
        depth: 3,
        state: "interrupting",
        name: "leaf",
        model: "provider/model",
        thinking: "high",
      },
    ]);
    expect(JSON.stringify(status)).not.toContain("preview");
    expect(JSON.stringify(status)).not.toContain("finalText");
  });

  it("bounds ownership snapshots and marks omitted active runtimes", () => {
    const ownership: OwnershipRuntime[] = Array.from({ length: 40 }, (_, index) => ({
      path: [index + 1],
      parentPath: [],
      id: index + 1,
      depth: 2,
      state: "running",
      name: `owner-${"n".repeat(200)}`,
      model: `provider/${"m".repeat(300)}`,
      thinking: "medium",
    }));

    const status = buildOwnershipStatus(1, ownership);

    expect(status).toMatchObject({ total: 41, omitted: 4 });
    expect(status.nodes).toHaveLength(37);
    expect(status.lines.at(-1)).toBe("[4 additional active runtimes omitted]");
    expect(status.nodes[1].name).toContain("characters omitted");
    expect(status.nodes[1].model).toContain("characters omitted");
  });

  it("collapses final assistant text behind Pi's native expansion state", () => {
    initTheme(undefined, false);
    let renderer: MessageRenderer | undefined;
    const pi = {
      registerTool: () => undefined,
      registerCommand: () => undefined,
      registerMessageRenderer: (customType: string, candidate: MessageRenderer) => {
        if (customType === "subagent-pong") renderer = candidate;
      },
      on: () => undefined,
      getThinkingLevel: () => "medium",
      sendMessage: () => undefined,
    } as unknown as ExtensionAPI;

    subagentsExtension(pi);
    expect(renderer).toBeDefined();
    if (!renderer) throw new Error("subagent-pong renderer was not registered");
    const registeredRenderer = renderer;

    const marker = "FULL SUBAGENT RESULT";
    const message = buildPongMessage({
      id: 7,
      name: "reader",
      outcome: "completed",
      sessionRef: "/sessions/7.jsonl",
      finalText: marker,
    });
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
    };
    const render = (expanded: boolean) => {
      const component = registeredRenderer(
        {
          role: "custom",
          customType: "subagent-pong",
          content: message.content,
          display: true,
          details: message.details,
          timestamp: 1,
        },
        { expanded, ...RENDER_HINTS },
        theme as never,
      );
      if (!component) throw new Error("subagent-pong renderer returned no component");
      return component.render(120).join("\n");
    };

    const collapsed = render(false);
    expect(collapsed).toContain("[PONG subagent #7 reader] completed");
    expect(collapsed).toContain("to expand");
    expect(collapsed).not.toContain(marker);
    expect(render(true)).toContain(marker);
    expect(message.content).toContain(marker);
  });

  it("bounds final assistant text and marks truncation", () => {
    const pong: TerminalResult = {
      id: 7,
      outcome: "completed",
      sessionRef: "/sessions/7.jsonl",
      finalText: "x".repeat(8_050),
    };
    const message = buildPongMessage(pong);

    expect(message.details.finalText).toHaveLength(8_000);
    expect(message.details.truncated).toBe(true);
    expect(message.content).toContain("truncated to 8,000 characters");
    expect(message.content).toContain("/sessions/7.jsonl");
  });

  it("keeps the native session reference in bounded direct failure and interruption results", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      const message = buildDirectResult({
        id: 9,
        outcome,
        sessionRef: "/sessions/recover.jsonl",
        finalText: "x".repeat(8_050),
        error: outcome === "failed" ? `provider failed: ${"e".repeat(8_000)}` : undefined,
      });

      expect(message.content).toContain(`[SUBAGENT #9] ${outcome}`);
      expect(message.content).toContain("/sessions/recover.jsonl");
      expect(message.details).toMatchObject({
        outcome,
        sessionRef: "/sessions/recover.jsonl",
        truncated: true,
        errorTruncated: outcome === "failed",
      });
      if (outcome === "failed") {
        expect(message.details.error).toHaveLength(4_000);
        expect(message.details.error).toContain("characters omitted");
      }
    }
  });
});
