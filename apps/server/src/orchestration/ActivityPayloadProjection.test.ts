import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThreadActivity,
  type OrchestrationThreadDetailSnapshot,
} from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  projectActivityEvent,
  projectActivityPayload,
  projectThreadDetailSnapshot,
} from "./ActivityPayloadProjection.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const turnOne = TurnId.make("turn-1");
const turnTwo = TurnId.make("turn-2");

function activity(
  id: string,
  kind: OrchestrationThreadActivity["kind"],
  payload: unknown,
  options: { readonly turnId?: TurnId | null; readonly summary?: string } = {},
): OrchestrationThreadActivity {
  return {
    id: EventId.make(id),
    tone: "tool",
    kind,
    summary: options.summary ?? "Ran command",
    payload,
    turnId: options.turnId === undefined ? turnOne : options.turnId,
    createdAt: NOW,
  };
}

function snapshot(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadDetailSnapshot {
  return {
    snapshotSequence: 1,
    thread: {
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      latestTurn: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities,
      session: null,
    },
  };
}

const projectedIds = (activities: ReadonlyArray<OrchestrationThreadActivity>) =>
  projectThreadDetailSnapshot(snapshot(activities)).thread.activities.map((entry) => entry.id);

const dataOf = (projected: OrchestrationThreadActivity) =>
  (projected.payload as { readonly data: Record<string, unknown> }).data;

describe("projectActivityPayload", () => {
  it("returns activities without a data record untouched", () => {
    const plain = activity("plain", "runtime.error", { message: "boom" });

    expect(projectActivityPayload(plain)).toBe(plain);
  });

  it("replaces command output with its first line and keeps the command", () => {
    const projected = projectActivityPayload(
      activity("command", "tool.completed", {
        itemType: "command_execution",
        status: "completed",
        data: {
          item: {
            command: "ls -la",
            aggregatedOutput: "\n  first   line  \nsecond line\n",
            exitCode: 0,
            cwd: "/repo",
          },
        },
      }),
    );

    expect(dataOf(projected)).toEqual({
      item: { command: "ls -la", aggregatedOutput: "first line" },
    });
  });

  it("clips a long first output line to 84 characters ending in an ellipsis", () => {
    const projected = projectActivityPayload(
      activity("long", "tool.completed", {
        itemType: "command_execution",
        data: { rawOutput: { stdout: "x".repeat(200) } },
      }),
    );

    const content = (dataOf(projected).rawOutput as { readonly content: string }).content;
    expect(content).toBe(`${"x".repeat(83)}…`);
  });

  it("reports the item's failure when the lifecycle status only says completed", () => {
    const project = (itemStatus: string, status = "completed") =>
      (
        projectActivityPayload(
          activity("status", "tool.completed", {
            itemType: "command_execution",
            status,
            data: { item: { command: "false", status: itemStatus } },
          }),
        ).payload as { readonly status: string }
      ).status;

    expect(project("failed")).toBe("failed");
    expect(project("declined")).toBe("declined");
    expect(project("completed")).toBe("completed");
    // An in-progress row is not a completion, so the item status does not replace it.
    expect(project("failed", "inProgress")).toBe("inProgress");
  });

  it("lists each changed file once and stops at twelve", () => {
    const changes = [
      { path: "src/a.ts" },
      { path: " src/a.ts " },
      ...Array.from({ length: 20 }, (_, index) => ({ newPath: `src/file-${index}.ts` })),
    ];

    const projected = projectActivityPayload(
      activity("files", "tool.completed", {
        itemType: "file_change",
        data: { item: { changes } },
      }),
    );

    const files = dataOf(projected).files as ReadonlyArray<{ readonly path: string }>;
    expect(files).toHaveLength(12);
    expect(files.slice(0, 3)).toEqual([
      { path: "src/a.ts" },
      { path: "src/file-0.ts" },
      { path: "src/file-1.ts" },
    ]);
  });

  it("keeps the rendered MCP fields and summarizes the tool result", () => {
    const projected = projectActivityPayload(
      activity("mcp", "tool.completed", {
        itemType: "mcp_tool_call",
        data: {
          item: {
            type: "mcpToolCall",
            id: "call-1",
            server: "cadsense",
            tool: "measure",
            status: "completed",
            arguments: { part: "bracket" },
            result: {
              content: [
                { type: "text", text: "12.5 mm\nmore detail" },
                { type: "image", data: "…" },
              ],
              structuredContent: { huge: "x".repeat(1000) },
            },
            internalOnly: true,
          },
        },
      }),
    );

    expect(dataOf(projected)).toEqual({
      item: {
        type: "mcpToolCall",
        id: "call-1",
        server: "cadsense",
        tool: "measure",
        status: "completed",
        arguments: { part: "bracket" },
        result: { content: "12.5 mm" },
      },
    });
  });

  it("summarizes a top-level MCP result when the provider sends no item", () => {
    const projected = projectActivityPayload(
      activity("mcp-claude", "tool.completed", {
        itemType: "mcp_tool_call",
        data: {
          toolName: "mcp__cadsense__measure",
          input: { part: "bracket" },
          result: { type: "tool_result", content: "12.5 mm\nmore detail" },
        },
      }),
    );

    expect(dataOf(projected)).toEqual({
      toolName: "mcp__cadsense__measure",
      input: { part: "bracket" },
      result: { content: "12.5 mm" },
    });
  });
});

describe("projectThreadDetailSnapshot", () => {
  const usage = (id: string, usedTokens: unknown, turnId: TurnId | null = turnOne) =>
    activity(id, "context-window.updated", { usedTokens }, { turnId });

  it("keeps the last resolvable context-window row of each turn", () => {
    expect(
      projectedIds([
        usage("one-early", 10),
        usage("one-late", 20),
        usage("two-early", 30, turnTwo),
        usage("turnless-early", 5, null),
        usage("two-late", 40, turnTwo),
        usage("turnless-late", 6, null),
      ]),
    ).toEqual(["one-late", "two-late", "turnless-late"]);
  });

  it("lets a malformed context-window row pass without shadowing a valid one", () => {
    expect(
      projectedIds([usage("valid", 10), usage("negative", -1), usage("missing", undefined)]),
    ).toEqual(["valid", "negative", "missing"]);
  });

  const update = (id: string, toolCallId: string, turnId: TurnId = turnOne) =>
    activity(id, "tool.updated", { itemType: "command_execution", toolCallId }, { turnId });
  const completion = (id: string, toolCallId: string, turnId: TurnId = turnOne) =>
    activity(id, "tool.completed", { itemType: "command_execution", toolCallId }, { turnId });

  it("drops updates a later completion of the same call supersedes", () => {
    expect(
      projectedIds([
        update("a-update-1", "call-a"),
        update("b-update", "call-b"),
        update("a-update-2", "call-a"),
        completion("a-done", "call-a"),
      ]),
    ).toEqual(["b-update", "a-done"]);
  });

  it("keeps an update that follows the completion, a new call reusing the identity", () => {
    expect(
      projectedIds([
        update("first-update", "call-a"),
        completion("first-done", "call-a"),
        update("second-update", "call-a"),
      ]),
    ).toEqual(["first-done", "second-update"]);
  });

  it("keeps an update whose only completion is in another turn", () => {
    expect(
      projectedIds([update("update", "call-a"), completion("done", "call-a", turnTwo)]),
    ).toEqual(["update", "done"]);
  });

  it("matches calls without an id by item type, label and detail", () => {
    const labelled = (
      id: string,
      kind: "tool.updated" | "tool.completed",
      summary: string,
      detail: string,
    ) => activity(id, kind, { itemType: "command_execution", detail }, { summary });

    expect(
      projectedIds([
        labelled("ls-update", "tool.updated", "Ran command", "ls"),
        labelled("pwd-update", "tool.updated", "Ran command", "pwd"),
        // A completion's label may gain a trailing "complete" the updates lack.
        labelled("ls-done", "tool.completed", "Ran command complete", "ls"),
      ]),
    ).toEqual(["pwd-update", "ls-done"]);
  });

  it("slims the payload of every activity it keeps", () => {
    const projected = projectThreadDetailSnapshot(
      snapshot([
        activity("command", "tool.completed", {
          itemType: "command_execution",
          toolCallId: "call-a",
          data: { item: { command: "ls", aggregatedOutput: "a\nb" } },
        }),
      ]),
    );

    expect(dataOf(projected.thread.activities[0]!)).toEqual({
      item: { command: "ls", aggregatedOutput: "a" },
    });
  });
});

describe("projectActivityEvent", () => {
  const base = {
    sequence: 1,
    eventId: EventId.make("event-1"),
    aggregateKind: "thread" as const,
    aggregateId: ThreadId.make("thread-1"),
    occurredAt: NOW,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  };

  it("slims an appended activity and leaves other events alone", () => {
    const appended: OrchestrationEvent = {
      ...base,
      type: "thread.activity-appended",
      payload: {
        threadId: ThreadId.make("thread-1"),
        activity: activity("command", "tool.completed", {
          itemType: "command_execution",
          data: { item: { command: "ls", aggregatedOutput: "a\nb" } },
        }),
      },
    };
    const deleted: OrchestrationEvent = {
      ...base,
      type: "thread.deleted",
      payload: { threadId: ThreadId.make("thread-1"), deletedAt: NOW },
    };

    const projected = projectActivityEvent(appended);

    expect(projected.type).toBe("thread.activity-appended");
    if (projected.type === "thread.activity-appended") {
      expect(dataOf(projected.payload.activity)).toEqual({
        item: { command: "ls", aggregatedOutput: "a" },
      });
    }
    expect(projectActivityEvent(deleted)).toBe(deleted);
  });
});
