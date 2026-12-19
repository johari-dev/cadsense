import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  CommandId,
  EventId,
  onshapeProjectAccess,
  onshapeSyncBeforeSend,
  OnshapeConnectionId,
  type OnshapeProjectAccess,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeProjectSource,
  OnshapeWorkspaceId,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  type OrchestrationEvent,
} from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

const now = "2026-09-04T00:00:00.000Z";
const projectId = ProjectId.make("onshape-project");
const connectionId = OnshapeConnectionId.make("00000000-0000-4000-8000-000000000001");
const replacementConnectionId = OnshapeConnectionId.make("00000000-0000-4000-8000-000000000002");
const source = OnshapeProjectSource.make({
  connectionId,
  host: "https://cad.onshape.com",
  documentId: OnshapeDocumentId.make("05760c4d8b40fba37db8fa48"),
  workspaceType: "w",
  workspaceId: OnshapeWorkspaceId.make("f31b499c519e8471cced93dc"),
  elementId: OnshapeElementId.make("b53dde24ab8b46d679af9944"),
  configuration: "Size=Large",
});

type PlannedEvent = Omit<OrchestrationEvent, "sequence">;

function eventOfType<Type extends OrchestrationEvent["type"]>(
  result: PlannedEvent | ReadonlyArray<PlannedEvent>,
  type: Type,
): Omit<Extract<OrchestrationEvent, { readonly type: Type }>, "sequence"> {
  if (!("type" in result) || result.type !== type) {
    return assert.fail(`Expected one ${type} event.`);
  }
  return result as Omit<Extract<OrchestrationEvent, { readonly type: Type }>, "sequence">;
}

it.layer(NodeServices.layer)("Onshape project decider", (it) => {
  it.effect("creates and projects a source-bound project", () =>
    Effect.gen(function* () {
      const event = eventOfType(
        yield* decideOrchestrationCommand({
          command: {
            type: "project.onshape.create",
            commandId: CommandId.make("server:onshape-project-create:1"),
            projectId,
            title: "FRC intake",
            workspaceRoot: "/managed/project-hash",
            defaultModelSelection: null,
            onshapeSource: source,
            createdAt: now,
          },
          readModel: createEmptyReadModel(now),
        }),
        "project.created",
      );

      assert.deepStrictEqual(event.payload.onshapeSource, {
        ...source,
        managedWorkspaceReady: false,
      });

      const projected = yield* projectEvent(createEmptyReadModel(now), {
        ...event,
        sequence: 1,
      });
      assert.deepStrictEqual(projected.projects[0]?.onshapeSource, {
        ...source,
        managedWorkspaceReady: false,
      });
    }),
  );

  it.effect("rejects a duplicate active source even through another saved connection", () =>
    Effect.gen(function* () {
      const seeded = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-onshape-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-create:1"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-create:1"),
        metadata: {},
        payload: {
          projectId,
          title: "FRC intake",
          workspaceRoot: "/managed/project-hash",
          defaultModelSelection: null,
          onshapeSource: source,
          createdAt: now,
          updatedAt: now,
        },
      });

      const error = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.onshape.create",
            commandId: CommandId.make("server:onshape-project-create:2"),
            projectId: ProjectId.make("duplicate-onshape-project"),
            title: "Duplicate intake",
            workspaceRoot: "/managed/another-project-hash",
            defaultModelSelection: null,
            onshapeSource: { ...source, connectionId: replacementConnectionId },
            createdAt: now,
          },
          readModel: seeded,
        }),
      );

      assert.include(error.message, "already exists for this Onshape source");
    }),
  );

  it.effect("rebinds only the saved connection reference", () =>
    Effect.gen(function* () {
      const seeded = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-onshape-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-create:1"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-create:1"),
        metadata: {},
        payload: {
          projectId,
          title: "FRC intake",
          workspaceRoot: "/managed/project-hash",
          defaultModelSelection: null,
          onshapeSource: source,
          createdAt: now,
          updatedAt: now,
        },
      });
      const event = eventOfType(
        yield* decideOrchestrationCommand({
          command: {
            type: "project.onshape.connection.set",
            commandId: CommandId.make("server:onshape-project-set-connection:1"),
            projectId,
            connectionId: replacementConnectionId,
          },
          readModel: seeded,
        }),
        "project.meta-updated",
      );

      const projected = yield* projectEvent(seeded, { ...event, sequence: 2 });
      // The mode a key means is written with it: the browser first, then that key.
      assert.deepStrictEqual(projected.projects[0]?.onshapeSource, {
        ...source,
        connectionId: replacementConnectionId,
        accessMode: "browser-then-key",
      });
    }),
  );

  /**
   * A project's access mode, decided by the user. Ways it can fail:
   *
   * 1. A source or event saved before modes existed no longer decodes, or decodes to another
   *    access than it had: a key project must still try the browser, then its key, and a project
   *    made in the sidebar must read through the browser only.
   * 2. Choosing "browser only" leaves a key on the source, or a key mode the built-in connection.
   * 3. Choosing a connection alone undoes a "key only" choice, or keeps "browser only" with a key.
   */
  const created = (onshapeSource: typeof source) =>
    projectEvent(createEmptyReadModel(now), {
      sequence: 1,
      eventId: EventId.make("event-onshape-project-created-for-access"),
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.created",
      occurredAt: now,
      commandId: CommandId.make("server:onshape-project-create:access"),
      causationEventId: null,
      correlationId: CommandId.make("server:onshape-project-create:access"),
      metadata: {},
      payload: {
        projectId,
        title: "FRC intake",
        workspaceRoot: "/managed/project-hash",
        defaultModelSelection: null,
        onshapeSource,
        createdAt: now,
        updatedAt: now,
      },
    });
  const decided = Effect.fn(function* (
    readModel: Effect.Success<ReturnType<typeof created>>,
    command:
      | {
          readonly type: "project.onshape.connection.set";
          readonly connectionId: OnshapeConnectionId;
        }
      | {
          readonly type: "project.onshape.access.set";
          readonly access: OnshapeProjectAccess;
        },
    sequence: number,
  ) {
    const event = eventOfType(
      yield* decideOrchestrationCommand({
        command: {
          ...command,
          commandId: CommandId.make(`server:onshape-project-access:${sequence}`),
          projectId,
        },
        readModel,
      }),
      "project.meta-updated",
    );
    return yield* projectEvent(readModel, { ...event, sequence });
  });
  const accessOf = (readModel: Effect.Success<ReturnType<typeof created>>) =>
    onshapeProjectAccess(readModel.projects[0]!.onshapeSource!);

  it.effect("reads sources and events saved before modes as they behaved (1)", () =>
    Effect.gen(function* () {
      // As stored before: a created event whose source has no mode, and a connection change
      // that carries none.
      const sidebar = yield* created({
        ...source,
        connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      });
      assert.deepStrictEqual(accessOf(sidebar), { mode: "browser-only" });
      const withKey = yield* created(source);
      assert.deepStrictEqual(accessOf(withKey), { mode: "browser-then-key", connectionId });
      const rebound = yield* projectEvent(sidebar, {
        sequence: 2,
        eventId: EventId.make("event-onshape-connection-before-modes"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.meta-updated",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-set-connection:before-modes"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-set-connection:before-modes"),
        metadata: {},
        payload: { projectId, onshapeConnectionId: replacementConnectionId, updatedAt: now },
      });
      assert.isUndefined(rebound.projects[0]?.onshapeSource?.accessMode);
      assert.deepStrictEqual(accessOf(rebound), {
        mode: "browser-then-key",
        connectionId: replacementConnectionId,
      });
    }),
  );

  it.effect("writes the mode and its connection together (2)", () =>
    Effect.gen(function* () {
      const project = yield* created(source);
      const browserOnly = yield* decided(
        project,
        { type: "project.onshape.access.set", access: { mode: "browser-only" } },
        2,
      );
      assert.strictEqual(
        browserOnly.projects[0]?.onshapeSource?.connectionId,
        BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      );
      assert.deepStrictEqual(accessOf(browserOnly), { mode: "browser-only" });
      const keyOnly = yield* decided(
        browserOnly,
        {
          type: "project.onshape.access.set",
          access: { mode: "key-only", connectionId: replacementConnectionId },
        },
        3,
      );
      assert.deepStrictEqual(accessOf(keyOnly), {
        mode: "key-only",
        connectionId: replacementConnectionId,
      });
    }),
  );

  it.effect("keeps a key-only choice when only the connection changes (3)", () =>
    Effect.gen(function* () {
      const keyOnly = yield* decided(
        yield* created(source),
        { type: "project.onshape.access.set", access: { mode: "key-only", connectionId } },
        2,
      );
      const otherKey = yield* decided(
        keyOnly,
        { type: "project.onshape.connection.set", connectionId: replacementConnectionId },
        3,
      );
      assert.deepStrictEqual(accessOf(otherKey), {
        mode: "key-only",
        connectionId: replacementConnectionId,
      });
      const builtIn = yield* decided(
        otherKey,
        {
          type: "project.onshape.connection.set",
          connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
        },
        4,
      );
      assert.deepStrictEqual(accessOf(builtIn), { mode: "browser-only" });
      const keyAgain = yield* decided(
        builtIn,
        { type: "project.onshape.connection.set", connectionId },
        5,
      );
      assert.deepStrictEqual(accessOf(keyAgain), { mode: "browser-then-key", connectionId });
    }),
  );

  /**
   * What the sidebar does before a message when the document changed: ask, or sync without
   * asking. Ways it can fail:
   *
   * 1. A source saved before the choice existed reads as anything but "ask".
   * 2. "Always" is not kept on the source, or is lost when the access or connection changes, or
   *    changing it takes the access mode or connection with it.
   * 3. Turning it back off leaves it on.
   * 4. A project that is not an Onshape project takes the choice.
   */
  const syncBeforeSendSet = Effect.fn(function* (
    readModel: Effect.Success<ReturnType<typeof created>>,
    syncBeforeSend: "ask" | "always",
    sequence: number,
  ) {
    const event = eventOfType(
      yield* decideOrchestrationCommand({
        command: {
          type: "project.onshape.sync-before-send.set",
          commandId: CommandId.make(`server:onshape-project-sync-before-send:${sequence}`),
          projectId,
          syncBeforeSend,
        },
        readModel,
      }),
      "project.meta-updated",
    );
    return yield* projectEvent(readModel, { ...event, sequence });
  });
  const syncBeforeSendOf = (readModel: Effect.Success<ReturnType<typeof created>>) =>
    onshapeSyncBeforeSend(readModel.projects[0]!.onshapeSource!);

  it.effect("asks before a message on a source saved before the choice (sync before send 1)", () =>
    Effect.gen(function* () {
      const project = yield* created(source);
      assert.isUndefined(project.projects[0]?.onshapeSource?.syncBeforeSend);
      assert.strictEqual(syncBeforeSendOf(project), "ask");
    }),
  );

  it.effect("keeps Always apart from the access, both ways (sync before send 2, 3)", () =>
    Effect.gen(function* () {
      const keyOnly = yield* decided(
        yield* created(source),
        { type: "project.onshape.access.set", access: { mode: "key-only", connectionId } },
        2,
      );
      const always = yield* syncBeforeSendSet(keyOnly, "always", 3);
      assert.strictEqual(syncBeforeSendOf(always), "always");
      assert.deepStrictEqual(accessOf(always), { mode: "key-only", connectionId });
      const browserOnly = yield* decided(
        always,
        { type: "project.onshape.access.set", access: { mode: "browser-only" } },
        4,
      );
      const rebound = yield* decided(
        browserOnly,
        { type: "project.onshape.connection.set", connectionId: replacementConnectionId },
        5,
      );
      assert.strictEqual(syncBeforeSendOf(rebound), "always");
      const asking = yield* syncBeforeSendSet(rebound, "ask", 6);
      assert.strictEqual(syncBeforeSendOf(asking), "ask");
      assert.deepStrictEqual(accessOf(asking), accessOf(rebound));
    }),
  );

  it.effect("refuses the choice for a project with no Onshape source (sync before send 4)", () =>
    Effect.gen(function* () {
      const plain = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-plain-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:project-create:plain"),
        causationEventId: null,
        correlationId: CommandId.make("server:project-create:plain"),
        metadata: {},
        payload: {
          projectId,
          title: "Notes",
          workspaceRoot: "/notes",
          defaultModelSelection: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      const error = yield* Effect.flip(syncBeforeSendSet(plain, "always", 2));
      assert.include(error.message, "is not an Onshape project");
    }),
  );

  it.effect("rejects readiness and rebinding after the project is deleted", () =>
    Effect.gen(function* () {
      const active = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-onshape-project-created-before-delete"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-create:before-delete"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-create:before-delete"),
        metadata: {},
        payload: {
          projectId,
          title: "FRC intake",
          workspaceRoot: "/managed/project-hash",
          defaultModelSelection: null,
          onshapeSource: { ...source, managedWorkspaceReady: false },
          createdAt: now,
          updatedAt: now,
        },
      });
      const deleted = yield* projectEvent(active, {
        sequence: 2,
        eventId: EventId.make("event-onshape-project-deleted-before-ready"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.deleted",
        occurredAt: now,
        commandId: CommandId.make("project-delete-before-ready"),
        causationEventId: null,
        correlationId: CommandId.make("project-delete-before-ready"),
        metadata: {},
        payload: { projectId, deletedAt: now },
      });

      const readyError = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.onshape.workspace.ready",
            commandId: CommandId.make("server:onshape-workspace-ready:after-delete"),
            projectId,
          },
          readModel: deleted,
        }),
      );
      const rebindError = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.onshape.connection.set",
            commandId: CommandId.make("server:onshape-project-set-connection:after-delete"),
            projectId,
            connectionId: replacementConnectionId,
          },
          readModel: deleted,
        }),
      );

      assert.include(readyError.message, "is deleted");
      assert.include(rebindError.message, "is deleted");
    }),
  );

  it.effect("rejects client attempts to replace a managed Onshape workspace", () =>
    Effect.gen(function* () {
      const seeded = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-onshape-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-create:1"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-create:1"),
        metadata: {},
        payload: {
          projectId,
          title: "FRC intake",
          workspaceRoot: "/managed/project-hash",
          defaultModelSelection: null,
          onshapeSource: source,
          createdAt: now,
          updatedAt: now,
        },
      });

      const error = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.meta.update",
            commandId: CommandId.make("client-project-meta-update:1"),
            projectId,
            workspaceRoot: "/user/chosen/path",
          },
          readModel: seeded,
        }),
      );

      assert.include(error.message, "server-managed Onshape workspace");
    }),
  );

  it.effect("marks the managed workspace ready before threads can be created", () =>
    Effect.gen(function* () {
      const seeded = yield* projectEvent(createEmptyReadModel(now), {
        sequence: 1,
        eventId: EventId.make("event-onshape-project-created"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: now,
        commandId: CommandId.make("server:onshape-project-create:1"),
        causationEventId: null,
        correlationId: CommandId.make("server:onshape-project-create:1"),
        metadata: {},
        payload: {
          projectId,
          title: "FRC intake",
          workspaceRoot: "/managed/project-hash",
          defaultModelSelection: null,
          onshapeSource: { ...source, managedWorkspaceReady: false },
          createdAt: now,
          updatedAt: now,
        },
      });

      const blocked = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "thread.create",
            commandId: CommandId.make("thread-create-before-workspace-ready"),
            threadId: ThreadId.make("thread-before-workspace-ready"),
            projectId,
            title: "New thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.6",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: now,
          },
          readModel: seeded,
        }),
      );
      assert.include(blocked.message, "managed workspace is not ready");

      const readyEvent = eventOfType(
        yield* decideOrchestrationCommand({
          command: {
            type: "project.onshape.workspace.ready",
            commandId: CommandId.make("server:onshape-workspace-ready:1"),
            projectId,
          },
          readModel: seeded,
        }),
        "project.meta-updated",
      );
      const ready = yield* projectEvent(seeded, { ...readyEvent, sequence: 2 });
      assert.isTrue(ready.projects[0]?.onshapeSource?.managedWorkspaceReady);
    }),
  );
});
