/**
 * The sidebar's decisions before it sends a message (`turnSync.logic.ts`). Ways they could fail,
 * written before the code:
 *
 * Whether to check Onshape (`turnSyncCheck`)
 * - A key-only project is checked: the check would spend the key on every message. A project on
 *   another Onshape host reads with its key only too.
 * - A steer (a message while this chat's reply runs) is checked, though the server refuses a sync
 *   while any chat in the project runs, so it would only delay the steer.
 * - A local file project, a folder project, or a project with CAD turned off is checked.
 * - A project with no snapshot of its root yet is checked: there is nothing to compare with.
 * - A "browser only" or "browser then key" project, or one the sidebar made, is not checked.
 * - A CAD operation that already runs is checked: Send waits for it anyway.
 *
 * What follows a check (`turnSyncStep`)
 * - "unknown" (no browser, a failed read) asks, or blocks the message: it must send.
 * - "unchanged" asks.
 * - "changed" sends without asking while the preference is "ask", or asks while it is "always".
 * - "changed" asks again about the revision the user said No to.
 * - "changed" while another chat runs asks or syncs, though the sync cannot start: it must send,
 *   with the blocker's own words.
 *
 * The remembered No (`declinedRevision`, `rememberDeclined`)
 * - A No is forgotten when the sidebar reloads, or covers every later revision.
 * - A No for one project covers another.
 * - Storage that throws (a private window, blocked site data) breaks the send.
 */
import {
  EnvironmentId,
  OnshapeWorkspaceId,
  OrchestrationProjectShell,
  type OnshapeSourceCheckResult,
} from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { declinedRevision, rememberDeclined, turnSyncCheck, turnSyncStep } from "./turnSync.logic";

const decodeProject = Schema.decodeUnknownSync(OrchestrationProjectShell);
const element = "e".repeat(24);
const SNAPSHOT = "c".repeat(24);
const project = (
  fields: {
    readonly accessMode?: string;
    readonly connectionId?: string;
    readonly host?: string;
    readonly cad?: object;
    readonly local?: boolean;
    readonly snapshot?: boolean;
    readonly operation?: boolean;
  } = {},
) => ({
  ...decodeProject({
    id: "turn-sync",
    title: "Bracket",
    workspaceRoot: "C:/turn-sync",
    defaultModelSelection: null,
    createdAt: "2026-09-05T00:00:00Z",
    updatedAt: "2026-09-05T00:00:00Z",
    ...(fields.local
      ? { localCadSource: { filePath: "bracket.step" } }
      : {
          onshapeSource: {
            // The built-in browser session connection, as a sidebar project has.
            connectionId: fields.connectionId ?? "00000000-0000-4000-8000-000000000000",
            host: fields.host ?? "https://cad.onshape.com",
            documentId: "a".repeat(24),
            workspaceType: "w",
            workspaceId: "b".repeat(24),
            elementId: element,
            configuration: "",
            ...(fields.accessMode ? { accessMode: fields.accessMode } : {}),
          },
        }),
    cad: {
      enabled: true,
      roots: [
        {
          rootId: "1".repeat(64),
          elementId: element,
          kind: "assembly",
          configuration: "default",
          current:
            fields.snapshot === false
              ? null
              : {
                  snapshotId: "00000000-0000-4000-8000-000000000001",
                  microversionId: SNAPSHOT,
                  createdAt: "2026-09-05T00:00:00Z",
                  manifestBytes: 1,
                  assetBytes: 1,
                },
          rollback: null,
          lastOutcome: null,
        },
      ],
      operation: fields.operation
        ? {
            operationId: "00000000-0000-4000-8000-00000000000a",
            kind: "sync",
            root: null,
            startedAt: "2026-09-05T00:00:00Z",
          }
        : null,
      lastOutcome: null,
      catalog: {
        refreshedAt: "2026-09-05T00:00:00Z",
        microversionId: SNAPSHOT,
        roots: [{ elementId: element, name: "Bracket", kind: "assembly" }],
        sourceElement: { elementId: element, status: "available" },
      },
      ...fields.cad,
    },
  }),
  environmentId: EnvironmentId.make("test"),
});
const KEY = "11111111-1111-4111-8111-111111111111";

describe("whether to check Onshape before a message", () => {
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly project: ReturnType<typeof project>;
    readonly steering?: boolean;
    readonly check: boolean;
  }> = [
    { name: "a sidebar project (browser only)", project: project(), check: true },
    {
      name: "browser only, chosen",
      project: project({ connectionId: KEY, accessMode: "browser-only" }),
      check: true,
    },
    {
      name: "browser then key",
      project: project({ connectionId: KEY, accessMode: "browser-then-key" }),
      check: true,
    },
    {
      name: "a key project saved before modes (browser then key)",
      project: project({ connectionId: KEY }),
      check: true,
    },
    {
      name: "key only",
      project: project({ connectionId: KEY, accessMode: "key-only" }),
      check: false,
    },
    {
      name: "another Onshape host, which reads with its key only",
      project: project({
        connectionId: KEY,
        accessMode: "browser-then-key",
        host: "https://acme.onshape.com",
      }),
      check: false,
    },
    { name: "a steer while this chat runs", project: project(), steering: true, check: false },
    { name: "a local file project", project: project({ local: true }), check: false },
    { name: "CAD turned off", project: project({ cad: { enabled: false } }), check: false },
    { name: "no snapshot yet", project: project({ snapshot: false }), check: false },
    { name: "a CAD operation running", project: project({ operation: true }), check: false },
  ];
  for (const row of rows)
    it(`${row.check ? "checks" : "does not check"}: ${row.name}`, () => {
      const decided = turnSyncCheck(row.project, row.steering ?? false);
      expect(decided === null ? "skip" : "check").toBe(row.check ? "check" : "skip");
      if (decided)
        expect(decided).toEqual({ elementId: element, kind: "assembly", configuration: "default" });
    });
});

describe("what follows a check", () => {
  const NEW = OnshapeWorkspaceId.make("d".repeat(24));
  const OTHER = OnshapeWorkspaceId.make("f".repeat(24));
  const changed: OnshapeSourceCheckResult = { status: "changed", revision: NEW };
  const blocker = "Wall review is running in this project. Sync after it finishes.";
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly answer: OnshapeSourceCheckResult;
    readonly preference: "ask" | "always";
    readonly declined?: string | null;
    readonly blocker?: string | null;
    readonly step: ReturnType<typeof turnSyncStep>;
  }> = [
    {
      name: "unknown: no browser",
      answer: { status: "unknown", reason: "no-browser" },
      preference: "ask",
      step: { kind: "send" },
    },
    {
      name: "unknown: the read failed, with Always",
      answer: { status: "unknown", reason: "failed" },
      preference: "always",
      step: { kind: "send" },
    },
    {
      name: "unchanged",
      answer: { status: "unchanged", revision: NEW },
      preference: "ask",
      step: { kind: "send" },
    },
    { name: "changed, asking", answer: changed, preference: "ask", step: { kind: "ask" } },
    { name: "changed, Always", answer: changed, preference: "always", step: { kind: "sync" } },
    {
      name: "changed to the revision the user said No to",
      answer: changed,
      preference: "ask",
      declined: NEW,
      step: { kind: "send" },
    },
    {
      name: "changed again after a No",
      answer: changed,
      preference: "ask",
      declined: OTHER,
      step: { kind: "ask" },
    },
    {
      name: "changed while another chat runs",
      answer: changed,
      preference: "ask",
      blocker,
      step: { kind: "blocked", reason: blocker },
    },
    {
      name: "changed while another chat runs, with Always",
      answer: changed,
      preference: "always",
      blocker,
      step: { kind: "blocked", reason: blocker },
    },
    {
      name: "unchanged while another chat runs",
      answer: { status: "unchanged", revision: NEW },
      preference: "ask",
      blocker,
      step: { kind: "send" },
    },
  ];
  for (const row of rows)
    it(row.name, () => {
      expect(
        turnSyncStep({
          answer: row.answer,
          preference: row.preference,
          declined: row.declined ?? null,
          blocker: row.blocker ?? null,
        }),
      ).toEqual(row.step);
    });
});

describe("the remembered No", () => {
  afterEach(() => vi.unstubAllGlobals());
  const memoryStorage = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };

  it("keeps the revision per project, across a reload of the sidebar", () => {
    vi.stubGlobal("localStorage", memoryStorage());
    expect(declinedRevision("project-a")).toBeNull();
    rememberDeclined("project-a", "d".repeat(24));
    expect(declinedRevision("project-a")).toBe("d".repeat(24));
    expect(declinedRevision("project-b")).toBeNull();
    // A later No replaces the earlier one: only the newest revision is covered.
    rememberDeclined("project-a", "f".repeat(24));
    expect(declinedRevision("project-a")).toBe("f".repeat(24));
  });

  it("still remembers for this page when storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(() => rememberDeclined("project-c", "d".repeat(24))).not.toThrow();
    expect(declinedRevision("project-c")).toBe("d".repeat(24));
  });
});
