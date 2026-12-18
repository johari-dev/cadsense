import { EnvironmentId, OrchestrationProjectShell, ProjectId } from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import type { Project } from "../../types";
import { firstImportPlan, importCadStage, needsOnboarding } from "./importCad.logic";

const environmentId = EnvironmentId.make("environment-1");
const elementId = "c".repeat(24);
const operationId = "00000000-0000-4000-8000-000000000001";
const snapshot = {
  snapshotId: "00000000-0000-4000-8000-000000000002",
  microversionId: "f".repeat(24),
  createdAt: "2026-09-05T00:00:00Z",
  manifestBytes: 1,
  assetBytes: 1,
};
const rootIdentity = {
  rootId: "1".repeat(64),
  elementId,
  kind: "assembly",
  configuration: "default",
};
const onshapeSource = {
  host: "https://cad.onshape.com",
  documentId: "a".repeat(24),
  workspaceType: "w",
  workspaceId: "b".repeat(24),
  configuration: "default",
  connectionId: "00000000-0000-4000-8000-000000000003",
};
const catalog = (roots: ReadonlyArray<unknown>, linked = false) => ({
  refreshedAt: "2026-09-05T00:00:00Z",
  microversionId: "b".repeat(24),
  roots,
  sourceElement: linked ? { elementId, status: "available" } : null,
});
const intake = { elementId, name: "Intake", kind: "assembly" };
const idleCad = { enabled: true, roots: [], operation: null, lastOutcome: null, catalog: null };

const decodeProjectShell = Schema.decodeUnknownSync(OrchestrationProjectShell);

/** A project as the client holds it; `source` is an Onshape link, or empty for a folder. */
function project(source: Record<string, unknown>, cad?: Record<string, unknown>): Project {
  return {
    ...decodeProjectShell({
      id: "project-1",
      title: "Intake",
      workspaceRoot: "/work/intake",
      defaultModelSelection: null,
      createdAt: "2026-09-05T00:00:00Z",
      updatedAt: "2026-09-05T00:00:00Z",
      ...source,
      ...(cad ? { cad: { ...idleCad, ...cad } } : {}),
    }),
    environmentId,
  };
}

const linkedOnshape = { onshapeSource: { ...onshapeSource, elementId } };
const unlinkedOnshape = { onshapeSource };

describe("firstImportPlan", () => {
  it("reads the catalog first for an Onshape link, whether or not it names a tab", () => {
    expect(firstImportPlan(project(linkedOnshape, {}))).toEqual({ kind: "discover" });
    expect(firstImportPlan(project(unlinkedOnshape, {}))).toEqual({ kind: "discover" });
  });

  it("syncs the linked tab once the catalog says what it is", () => {
    expect(firstImportPlan(project(linkedOnshape, { catalog: catalog([intake], true) }))).toEqual({
      kind: "sync",
      root: { elementId, kind: "assembly", configuration: "default" },
    });
  });

  it("has nothing to start when the catalog is in and the link names no tab", () => {
    expect(firstImportPlan(project(unlinkedOnshape, { catalog: catalog([intake]) }))).toBeNull();
  });
});

describe("importCadStage", () => {
  it("is done once any root has imported CAD, even while another operation runs", () => {
    const roots = [{ ...rootIdentity, current: snapshot, rollback: null, lastOutcome: null }];
    expect(importCadStage(project(linkedOnshape, { roots }))).toEqual({ kind: "done" });
    expect(
      importCadStage(
        project(linkedOnshape, {
          roots,
          operation: {
            operationId,
            kind: "sync",
            root: rootIdentity,
            startedAt: "2026-09-05T00:01:00Z",
          },
        }),
      ),
    ).toEqual({ kind: "done" });
  });

  it("shows a running catalog read and a running import with their start times", () => {
    const startedAt = "2026-09-05T00:01:00.000Z";
    expect(
      importCadStage(
        project(linkedOnshape, {
          operation: { operationId, kind: "discover", root: null, startedAt },
        }),
      ),
    ).toEqual({ kind: "reading", startedAt });
    expect(
      importCadStage(
        project(linkedOnshape, {
          operation: { operationId, kind: "sync", root: rootIdentity, startedAt },
        }),
      ),
    ).toEqual({ kind: "importing", startedAt });
  });

  it("lets a new attempt replace the last failure", () => {
    const startedAt = "2026-09-05T00:01:00.000Z";
    expect(
      importCadStage(
        project(linkedOnshape, {
          operation: { operationId, kind: "sync", root: rootIdentity, startedAt },
          lastOutcome: {
            operationId,
            kind: "sync",
            status: "failed",
            completedAt: "2026-09-05T00:00:30Z",
            reason: "Onshape refused the export.",
          },
        }),
      ),
    ).toEqual({ kind: "importing", startedAt });
  });

  it("keeps a failure on screen with its reason, or a reason for how it stopped", () => {
    const outcome = (status: string, reason: string | null) => ({
      lastOutcome: {
        operationId,
        kind: "sync",
        status,
        completedAt: "2026-09-05T00:00:30Z",
        reason,
      },
    });
    expect(
      importCadStage(project(linkedOnshape, outcome("failed", "Onshape refused the export."))),
    ).toEqual({ kind: "failed", reason: "Onshape refused the export." });
    expect(importCadStage(project(linkedOnshape, outcome("failed", null)))).toEqual({
      kind: "failed",
      reason: "The import failed.",
    });
    expect(importCadStage(project(linkedOnshape, outcome("cancelled", null)))).toEqual({
      kind: "failed",
      reason: "The import was cancelled.",
    });
    expect(importCadStage(project(linkedOnshape, outcome("interrupted", null)))).toEqual({
      kind: "failed",
      reason: "The import stopped before it finished.",
    });
  });

  it("starts the sync after a catalog read that succeeded", () => {
    expect(
      importCadStage(
        project(linkedOnshape, {
          catalog: catalog([intake], true),
          lastOutcome: {
            operationId,
            kind: "discover",
            status: "succeeded",
            completedAt: "2026-09-05T00:00:30Z",
            reason: null,
          },
        }),
      ),
    ).toEqual({ kind: "starting" });
  });

  it("starts by itself for a project with nothing read yet", () => {
    expect(importCadStage(project(unlinkedOnshape, {}))).toEqual({ kind: "starting" });
  });

  it("asks the user to choose when the link names no tab and the document has some", () => {
    expect(importCadStage(project(unlinkedOnshape, { catalog: catalog([intake]) }))).toEqual({
      kind: "choose",
    });
  });

  it("fails when the document has nothing to import", () => {
    expect(importCadStage(project(unlinkedOnshape, { catalog: catalog([]) }))).toEqual({
      kind: "failed",
      reason: "Cadsense found no Assembly or Part Studio to import in this document.",
    });
  });
});

describe("needsOnboarding", () => {
  const thread = (projectId: string, threadEnvironmentId = environmentId) => ({
    environmentId: threadEnvironmentId,
    projectId: ProjectId.make(projectId),
  });
  const importing = project(linkedOnshape, {});

  it("shows onboarding when there is no project", () => {
    expect(needsOnboarding([], [])).toBe(true);
  });

  it("returns to onboarding while the only project's first import is unfinished", () => {
    expect(needsOnboarding([importing], [])).toBe(true);
  });

  it("leaves a plain folder project alone", () => {
    expect(needsOnboarding([project({})], [])).toBe(false);
  });

  it("stops once the import is done or the project has a chat", () => {
    const imported = project(linkedOnshape, {
      roots: [{ ...rootIdentity, current: snapshot, rollback: null, lastOutcome: null }],
    });
    expect(needsOnboarding([imported], [])).toBe(false);
    expect(needsOnboarding([importing], [thread("project-1")])).toBe(false);
  });

  it("only counts chats in this project on this device", () => {
    expect(needsOnboarding([importing], [thread("project-2")])).toBe(true);
    expect(
      needsOnboarding([importing], [thread("project-1", EnvironmentId.make("environment-2"))]),
    ).toBe(true);
  });

  it("never interrupts a user who already has more than one project", () => {
    expect(needsOnboarding([importing, project({})], [])).toBe(false);
  });
});
