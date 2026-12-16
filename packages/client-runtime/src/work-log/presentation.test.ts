import { describe, expect, it } from "vite-plus/test";

import {
  normalizeCompactToolLabel,
  omitSupersededLifecycleMarkers,
  summarizeToolGroup,
  toolGroupAction,
  toolGroupSummaryKind,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

const entry = (overrides: Partial<WorkLogPresentationEntry>): WorkLogPresentationEntry => ({
  label: "Tool",
  tone: "tool",
  ...overrides,
});

describe("normalizeCompactToolLabel", () => {
  it("drops a trailing completion word only", () => {
    expect(normalizeCompactToolLabel("Read File completed")).toBe("Read File");
    expect(normalizeCompactToolLabel("Read File Complete  ")).toBe("Read File");
    expect(normalizeCompactToolLabel("Complete the migration")).toBe("Complete the migration");
  });
});

describe("toolGroupAction", () => {
  it("classifies entries by the most specific signal", () => {
    expect(toolGroupAction(entry({ requestKind: "file-read" }))).toBe("read");
    expect(toolGroupAction(entry({ itemType: "dynamic_tool_call", toolTitle: "Read File" }))).toBe(
      "read",
    );
    expect(toolGroupAction(entry({ changedFiles: ["a.ts"], command: "sed -i" }))).toBe("edit");
    expect(toolGroupAction(entry({ command: "ls" }))).toBe("command");
    expect(toolGroupAction(entry({ itemType: "web_search", label: "Grep completed" }))).toBe(
      "code-search",
    );
    expect(toolGroupAction(entry({ itemType: "web_search", label: "Search" }))).toBe("search");
    expect(toolGroupAction(entry({ tone: "info" }))).toBe("update");
    expect(toolGroupAction(entry({ tone: "thinking" }))).toBe("other");
  });
});

describe("summarizeToolGroup", () => {
  it("returns an empty summary for an empty group", () => {
    expect(summarizeToolGroup([])).toBe("");
  });

  it("uses singular and plural counts", () => {
    expect(summarizeToolGroup([entry({ command: "ls" })])).toBe("Ran 1 command");
    expect(summarizeToolGroup([entry({ command: "ls" }), entry({ command: "pwd" })])).toBe(
      "Ran 2 commands",
    );
  });

  it("counts distinct changed files, plus edits that name no file", () => {
    expect(
      summarizeToolGroup([
        entry({ changedFiles: ["a.ts", "b.ts"] }),
        entry({ changedFiles: ["a.ts"] }),
        entry({ itemType: "file_change" }),
      ]),
    ).toBe("Changed 3 files");
  });

  it("joins actions in first-seen order as one sentence", () => {
    expect(
      summarizeToolGroup([entry({ requestKind: "file-read" }), entry({ command: "ls" })]),
    ).toBe("Read 1 file and ran 1 command");
    expect(
      summarizeToolGroup([
        entry({ command: "ls" }),
        entry({ requestKind: "file-read" }),
        entry({ itemType: "web_search", label: "Search" }),
        entry({ command: "pwd" }),
      ]),
    ).toBe("Ran 2 commands, read 1 file, and searched the web 1 time");
  });

  it("does not count a started marker once its tool has completed", () => {
    expect(
      summarizeToolGroup([
        entry({ command: "ls", label: "Shell", sourceActivityKind: "tool.started", turnId: "t1" }),
        entry({
          command: "ls",
          label: "Shell completed",
          sourceActivityKind: "tool.completed",
          turnId: "t1",
        }),
      ]),
    ).toBe("Ran 1 command");
  });
});

describe("omitSupersededLifecycleMarkers", () => {
  const started = entry({ label: "Shell", sourceActivityKind: "tool.started", turnId: "t1" });
  const completed = entry({
    label: "Shell completed",
    sourceActivityKind: "tool.completed",
    turnId: "t1",
  });

  it("keeps a marker whose tool is still running after an earlier one finished", () => {
    const running = { ...started };
    expect(omitSupersededLifecycleMarkers([started, completed, running], (item) => item)).toEqual([
      completed,
      running,
    ]);
  });

  it("only matches markers and terminals from the same turn and item type", () => {
    const otherTurn = { ...started, turnId: "t2" };
    const otherType = entry({ ...started, itemType: "command_execution" });
    expect(
      omitSupersededLifecycleMarkers([otherTurn, otherType, completed], (item) => item),
    ).toEqual([otherTurn, otherType, completed]);
  });

  it("never drops markers that carry a tool call id or a lifecycle status", () => {
    const withId = { ...started, toolCallId: "call-1" };
    const withStatus = { ...started, toolLifecycleStatus: "inProgress" };
    expect(omitSupersededLifecycleMarkers([withId, withStatus, completed], (item) => item)).toEqual(
      [withId, withStatus, completed],
    );
  });

  it("treats a settled lifecycle status as terminal", () => {
    const failed = entry({ label: "Shell", toolLifecycleStatus: "failed", turnId: "t1" });
    expect(omitSupersededLifecycleMarkers([started, failed], (item) => item)).toEqual([failed]);
  });
});

describe("toolGroupSummaryKind", () => {
  it("reports the shared action, or mixed", () => {
    expect(toolGroupSummaryKind([entry({ command: "ls" }), entry({ command: "pwd" })])).toBe(
      "command",
    );
    expect(
      toolGroupSummaryKind([entry({ command: "ls" }), entry({ requestKind: "file-read" })]),
    ).toBe("mixed");
    expect(toolGroupSummaryKind([])).toBe("mixed");
  });

  it("refines generic tools by item type and tone", () => {
    expect(toolGroupSummaryKind([entry({ itemType: "mcp_tool_call" })])).toBe("other");
    expect(toolGroupSummaryKind([entry({ itemType: "dynamic_tool_call" })])).toBe("dynamic-tool");
    expect(toolGroupSummaryKind([entry({ taskId: "task-1" }), entry({ tone: "thinking" })])).toBe(
      "agent-tool",
    );
    expect(toolGroupSummaryKind([entry({})])).toBe("tone-tool");
    expect(toolGroupSummaryKind([entry({}), entry({ itemType: "dynamic_tool_call" })])).toBe(
      "mixed",
    );
  });
});
