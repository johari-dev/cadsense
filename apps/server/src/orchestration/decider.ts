import { decideCadComments } from "./cadComments.ts";
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  EventId,
  initialCadProjectState,
  isBrowserSessionConnectionId,
  isCadThreadRunActive,
  onshapeProjectAccess,
  type OnshapeProjectAccess,
  projectSource,
  TURN_INTERRUPTED_ACTIVITY,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
} from "@cadsense/contracts";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import {
  listThreadsByProjectId,
  requireActiveOnshapeProjectSourceAbsent,
  requireActiveProject,
  requireNoConflictingProject,
  requireProject,
  requireProjectAbsent,
  requireThread,
  requireThreadArchived,
  requireThreadAbsent,
  requireThreadNotArchived,
  requireProjectCadIdle,
} from "./commandInvariants.ts";
import { projectEvent } from "./projector.ts";
import { decideCadState } from "./cadLifecycle.ts";
import { decideCadSession, decideCadPresentation } from "./cadSessions.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

function withEventBase(
  input: Pick<OrchestrationCommand, "commandId"> & {
    readonly aggregateKind: OrchestrationEvent["aggregateKind"];
    readonly aggregateId: OrchestrationEvent["aggregateId"];
    readonly occurredAt: string;
    readonly metadata?: OrchestrationEvent["metadata"];
  },
): Effect.Effect<
  Omit<OrchestrationEvent, "sequence" | "type" | "payload">,
  PlatformError.PlatformError,
  Crypto.Crypto
> {
  return Crypto.Crypto.pipe(
    Effect.flatMap((crypto) =>
      crypto.randomUUIDv4.pipe(
        Effect.map((eventId) => ({
          eventId: EventId.make(eventId),
          aggregateKind: input.aggregateKind,
          aggregateId: input.aggregateId,
          occurredAt: input.occurredAt,
          commandId: input.commandId,
          causationEventId: null,
          correlationId: input.commandId,
          metadata: input.metadata ?? {},
        })),
      ),
    ),
  );
}

type PlannedOrchestrationEvent = Omit<OrchestrationEvent, "sequence">;

type DecideOrchestrationCommandResult =
  | PlannedOrchestrationEvent
  | ReadonlyArray<PlannedOrchestrationEvent>;

const decideCommandSequence = Effect.fn("decideCommandSequence")(function* ({
  commands,
  readModel,
}: {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<
  ReadonlyArray<PlannedOrchestrationEvent>,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  let nextReadModel = readModel;
  let nextSequence = readModel.snapshotSequence;
  const plannedEvents: PlannedOrchestrationEvent[] = [];

  for (const nextCommand of commands) {
    const decided = yield* decideOrchestrationCommand({
      command: nextCommand,
      readModel: nextReadModel,
    });
    const nextEvents = Array.isArray(decided) ? decided : [decided];
    for (const nextEvent of nextEvents) {
      plannedEvents.push(nextEvent);
      nextSequence += 1;
      nextReadModel = yield* projectEvent(nextReadModel, {
        ...nextEvent,
        sequence: nextSequence,
      }).pipe(Effect.orDie);
    }
  }

  return plannedEvents;
});

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  switch (command.type) {
    // These names predate local CAD projects and stay because events are persisted. They remove,
    // clean up, and restore local CAD projects too.
    case "project.onshape.remove":
    case "project.onshape.cleanup.complete":
    case "project.onshape.cleanup.request":
    case "project.onshape.restore": {
      const project = yield* requireProject({ readModel, command, projectId: command.projectId });
      const fail = (detail: string) =>
        new OrchestrationCommandInvariantError({ commandType: command.type, detail });
      const source = projectSource(project);
      if (source.kind === "folder") return yield* fail("This project has no CAD source.");
      // Only a server-managed Onshape workspace can be deleted. A local folder is the user's.
      if (source.kind === "local-cad" && "deleteWorkspace" in command && command.deleteWorkspace)
        return yield* fail("A local CAD project's folder is never deleted.");
      const occurredAt = yield* nowIso;
      let cad = project.cad ?? initialCadProjectState();
      let deletedAt = project.deletedAt;
      if (command.type === "project.onshape.remove") {
        if (
          deletedAt !== null ||
          cad.operation?.kind !== "cleanup" ||
          cad.operation.operationId !== command.operationId
        )
          return yield* fail("This removal is no longer reserved.");
        if (
          (cad.pendingPresentations?.length ?? 0) > 0 ||
          readModel.threads.some(
            (thread) => thread.projectId === project.id && isCadThreadRunActive(thread),
          )
        )
          return yield* fail("An agent run is active for this project.");
        // The reservation fenced new runs before native quiescence was confirmed.
        cad = {
          ...cad,
          operation: null,
          storage: {
            removedAt: occurredAt,
            deleteCad: command.deleteCad,
            deleteWorkspace: command.deleteWorkspace,
            cleanupPending: command.deleteCad || command.deleteWorkspace,
          },
        };
        deletedAt = occurredAt;
      } else {
        const storage = cad.storage;
        if (deletedAt === null || !storage || storage.removedAt !== command.removedAt)
          return yield* fail("This retained project has changed.");
        if (command.type === "project.onshape.cleanup.request") {
          cad = {
            ...cad,
            storage: {
              ...storage,
              deleteCad: storage.deleteCad || command.deleteCad,
              deleteWorkspace: storage.deleteWorkspace || command.deleteWorkspace,
              cleanupPending: true,
            },
          };
        } else if (command.type === "project.onshape.cleanup.complete") {
          cad = {
            ...cad,
            roots: storage.deleteCad ? [] : cad.roots,
            storage: { ...storage, cleanupPending: false },
          };
        } else {
          if (storage.cleanupPending)
            return yield* fail("Finish pending cleanup before restoring this project.");
          // Another project may have taken the folder or the file while this one was removed.
          yield* requireNoConflictingProject({
            readModel,
            command,
            workspaceRoot: project.workspaceRoot,
            filePath: source.kind === "local-cad" ? source.source.filePath : undefined,
            exceptProjectId: project.id,
          });
          if (source.kind === "onshape")
            yield* requireActiveOnshapeProjectSourceAbsent({
              readModel,
              command,
              source: source.source,
            });
          const { storage: _storage, ...retained } = cad;
          cad = retained;
          deletedAt = null;
        }
      }
      return {
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt,
        })),
        type: "project.onshape.storage-set",
        payload: { projectId: project.id, cad, deletedAt, updatedAt: occurredAt },
      };
    }
    case "thread.cad.presentation.settle": {
      const { project, cad } = yield* decideCadPresentation(command, readModel);
      const occurredAt = yield* nowIso;
      const events: PlannedOrchestrationEvent[] = [];
      if (command.view)
        events.push({
          ...(yield* withEventBase({
            commandId: command.commandId,
            aggregateKind: "thread",
            aggregateId: command.threadId,
            occurredAt,
          })),
          type: "thread.cad-user-view-set",
          payload: { threadId: command.threadId, view: command.view },
        });
      events.push({
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt,
        })),
        type: "project.cad-state-set",
        payload: { projectId: project.id, updatedAt: occurredAt, cad },
      });
      events.push({
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
        })),
        type: "thread.cad-presentation-settled",
        payload: { threadId: command.threadId, captureId: command.captureId },
      });
      return events;
    }
    case "thread.cad.comments.commit":
    case "thread.cad.comment.review":
    case "thread.cad.comments.outdate": {
      const occurredAt = yield* nowIso;
      const event = {
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
        })),
        ...(yield* decideCadComments(command, readModel)),
      };
      if (
        event.type !== "thread.cad-comment-reviewed" ||
        event.payload.state !== "dismissed" ||
        event.payload.reason === undefined
      )
        return event;
      // A dismissal with a reason also teaches the project. The review command ID doubles as
      // the learning ID so a replayed command cannot create a second learning.
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      return [
        event,
        {
          ...(yield* withEventBase({
            commandId: command.commandId,
            aggregateKind: "project",
            aggregateId: thread.projectId,
            occurredAt,
          })),
          type: "project.cad-review-learning-added",
          payload: {
            projectId: thread.projectId,
            learning: {
              id: command.commandId,
              projectId: thread.projectId,
              text: event.payload.reason,
              sourceCommentId: event.payload.commentId,
              sourceThreadId: thread.id,
              createdAt: occurredAt,
            },
          },
        },
      ];
    }
    case "project.cad.review-learning.remove": {
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const known = (readModel.cadReviewLearnings ?? []).some(
        (l) => l.id === command.learningId && l.projectId === project.id,
      );
      if (!known)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "learning-unavailable",
        });
      return {
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: yield* nowIso,
        })),
        type: "project.cad-review-learning-removed",
        payload: { projectId: project.id, learningId: command.learningId },
      };
    }
    case "thread.cad.context.ensure":
    case "thread.cad.view.set":
    case "thread.cad.user-view.set":
    case "thread.cad.capture.record": {
      const occurredAt = yield* nowIso;
      const event = {
        ...(yield* withEventBase({
          commandId: command.commandId,
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
        })),
        ...(yield* decideCadSession(command, readModel)),
      };
      if (command.type !== "thread.cad.capture.record") return event;
      const thread = yield* requireThread({ readModel, command, threadId: command.threadId });
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: thread.projectId,
      });
      const cad = project.cad ?? initialCadProjectState();
      return [
        {
          ...(yield* withEventBase({
            commandId: command.commandId,
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt,
          })),
          type: "project.cad-state-set",
          payload: {
            projectId: project.id,
            updatedAt: occurredAt,
            cad: {
              ...cad,
              pendingPresentations: [
                ...(cad.pendingPresentations ?? []).filter(
                  (pending) => pending.threadId !== thread.id,
                ),
                {
                  threadId: thread.id,
                  turnId: command.turnId,
                  captureId: command.capture.captureId,
                  rootId: command.capture.rootId,
                },
              ],
            },
          },
        },
        event,
        {
          ...(yield* withEventBase({
            commandId: command.commandId,
            aggregateKind: "thread",
            aggregateId: thread.id,
            occurredAt,
          })),
          type: "thread.activity-appended",
          payload: {
            threadId: thread.id,
            activity: {
              id: EventId.make(`cad-${command.capture.captureId}`),
              tone: "info",
              kind: "cad.captured",
              summary: "CAD view captured",
              payload: {
                captureId: command.capture.captureId,
                snapshotId: command.capture.snapshotId,
                revision: command.capture.revision,
              },
              turnId: command.turnId,
              createdAt: occurredAt,
            },
          },
        },
      ];
    }
    case "project.create":
    case "project.onshape.create":
    case "project.local-cad.create": {
      yield* requireProjectAbsent({
        readModel,
        command,
        projectId: command.projectId,
      });
      yield* requireNoConflictingProject({
        readModel,
        command,
        workspaceRoot: command.workspaceRoot,
        filePath:
          command.type === "project.local-cad.create" ? command.localCadSource.filePath : undefined,
        exceptProjectId: command.projectId,
      });
      if (command.type === "project.onshape.create") {
        yield* requireActiveOnshapeProjectSourceAbsent({
          readModel,
          command,
          source: command.onshapeSource,
        });
      }

      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "project.created",
        payload: {
          projectId: command.projectId,
          title: command.title,
          workspaceRoot: command.workspaceRoot,
          defaultModelSelection: command.defaultModelSelection ?? null,
          ...(command.type === "project.onshape.create"
            ? {
                onshapeSource: {
                  ...command.onshapeSource,
                  managedWorkspaceReady: false,
                },
              }
            : {}),
          ...(command.type === "project.local-cad.create"
            ? { localCadSource: command.localCadSource }
            : {}),
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "project.meta.update": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (command.workspaceRoot !== undefined) {
        const source = projectSource(project);
        if (source.kind === "onshape") {
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: `Project '${command.projectId}' has a server-managed Onshape workspace.`,
          });
        }
        yield* requireNoConflictingProject({
          readModel,
          command,
          workspaceRoot: command.workspaceRoot,
          filePath: source.kind === "local-cad" ? source.source.filePath : undefined,
          exceptProjectId: command.projectId,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.workspaceRoot !== undefined ? { workspaceRoot: command.workspaceRoot } : {}),
          ...(command.defaultModelSelection !== undefined
            ? { defaultModelSelection: command.defaultModelSelection }
            : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "project.cad.enabled.set":
    case "project.cad.operation.reserve":
    case "project.cad.operation.complete":
    case "project.cad.operation.end": {
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const occurredAt = yield* nowIso;
      const cad = yield* decideCadState(project, command, readModel, occurredAt);
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.cad-state-set",
        payload: { projectId: project.id, cad, updatedAt: occurredAt },
      };
    }

    case "project.onshape.connection.set":
    case "project.onshape.access.set": {
      yield* requireProjectCadIdle({ readModel, command, projectId: command.projectId });
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (project.onshapeSource === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not an Onshape project.`,
        });
      }
      // The connection and the mode are written together, so a source never holds a key mode
      // with the built-in connection. Choosing a connection alone keeps a key mode the project
      // has, and otherwise means what a project saved on that connection always meant.
      const access: OnshapeProjectAccess =
        command.type === "project.onshape.access.set"
          ? command.access
          : isBrowserSessionConnectionId(command.connectionId)
            ? { mode: "browser-only" }
            : {
                mode:
                  onshapeProjectAccess(project.onshapeSource).mode === "key-only"
                    ? "key-only"
                    : "browser-then-key",
                connectionId: command.connectionId,
              };
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          // A mode that reads with no saved connection keeps the built-in browser one.
          onshapeConnectionId:
            "connectionId" in access ? access.connectionId : BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
          onshapeAccessMode: access.mode,
          updatedAt: occurredAt,
        },
      };
    }

    case "project.local-cad.set": {
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      // The one transition that adds a source to an existing project. Refusing Onshape projects
      // keeps `projectSource()` from ever seeing both fields set.
      if (projectSource(project).kind === "onshape") {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is an Onshape project.`,
        });
      }
      // Another project in the folder may already review this file.
      yield* requireNoConflictingProject({
        readModel,
        command,
        workspaceRoot: project.workspaceRoot,
        filePath: command.localCadSource.filePath,
        exceptProjectId: project.id,
      });
      yield* requireProjectCadIdle({
        readModel,
        command,
        projectId: command.projectId,
        includeRuns: true,
        linksSource: true,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          localCadSource: command.localCadSource,
          updatedAt: occurredAt,
        },
      };
    }

    case "project.onshape.workspace.ready": {
      const project = yield* requireActiveProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (project.onshapeSource === undefined) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not an Onshape project.`,
        });
      }
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.meta-updated",
        payload: {
          projectId: command.projectId,
          onshapeManagedWorkspaceReady: true,
          updatedAt: occurredAt,
        },
      };
    }

    case "project.delete": {
      const target = yield* requireProject({ readModel, command, projectId: command.projectId });
      const source = projectSource(target);
      if (source.kind === "onshape" && source.source.managedWorkspaceReady === true)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "Remove this Onshape project through CAD storage controls to choose which files to retain.",
        });
      // Like a ready Onshape project, a local CAD project leaves only through CAD storage removal,
      // which keeps its threads, asks about its imported CAD, and can be restored.
      if (source.kind === "local-cad")
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail:
            "Remove this local CAD project through CAD storage controls to choose whether to keep its imported CAD.",
        });
      yield* requireProjectCadIdle({
        readModel,
        command,
        projectId: command.projectId,
        includeRuns: true,
      });
      yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      const activeThreads = listThreadsByProjectId(readModel, command.projectId).filter(
        (thread) => thread.deletedAt === null,
      );
      if (activeThreads.length > 0 && command.force !== true) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' is not empty and cannot be deleted without force=true.`,
        });
      }
      if (activeThreads.length > 0) {
        return yield* decideCommandSequence({
          readModel,
          commands: [
            ...activeThreads.map(
              (thread): Extract<OrchestrationCommand, { type: "thread.delete" }> => ({
                type: "thread.delete",
                commandId: command.commandId,
                threadId: thread.id,
              }),
            ),
            {
              type: "project.delete",
              commandId: command.commandId,
              projectId: command.projectId,
            },
          ],
        });
      }

      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "project",
          aggregateId: command.projectId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "project.deleted" as const,
        payload: {
          projectId: command.projectId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.create": {
      const project = yield* requireProject({
        readModel,
        command,
        projectId: command.projectId,
      });
      if (
        project.onshapeSource !== undefined &&
        project.onshapeSource.managedWorkspaceReady !== true
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Project '${command.projectId}' managed workspace is not ready.`,
        });
      }
      yield* requireThreadAbsent({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.created",
        payload: {
          threadId: command.threadId,
          projectId: command.projectId,
          title: command.title,
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.delete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.deleted",
        payload: {
          threadId: command.threadId,
          deletedAt: occurredAt,
        },
      };
    }

    case "thread.archive": {
      yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.archived",
        payload: {
          threadId: command.threadId,
          archivedAt: occurredAt,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.unarchive": {
      yield* requireThreadArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unarchived",
        payload: {
          threadId: command.threadId,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.pin": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      // Re-pinning an already-pinned thread is a duplicate (double-click,
      // raced clients): re-emit with the original timestamps so the
      // projection is a no-op. Pinning has no lifecycle invariants — a pin
      // only ever promotes visibility, so it can never hide pending work.
      const existingPinnedAt = thread.pinnedAt ?? null;
      const pinnedEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pinned" as const,
        payload: {
          threadId: command.threadId,
          pinnedAt: existingPinnedAt ?? occurredAt,
          // A fresh pin takes the client's slot in the arranged order; on a
          // re-pin the existing key wins so raced duplicates cannot move a
          // thread the user already placed.
          ...(existingPinnedAt === null && command.orderKey !== undefined
            ? { pinOrderKey: command.orderKey }
            : {}),
          updatedAt: existingPinnedAt !== null ? thread.updatedAt : occurredAt,
        },
      };
      return pinnedEvent;
    }

    case "thread.unpin": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Re-emitting an unchanged unpin keeps updatedAt stable.
      const alreadyUnpinned = thread.pinnedAt == null;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.unpinned",
        payload: {
          threadId: command.threadId,
          updatedAt: alreadyUnpinned ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.pin.reorder": {
      const thread = yield* requireThreadNotArchived({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Only pinned threads have a slot in the arranged order. Rejecting
      // (rather than silently pinning) keeps a raced reorder-after-unpin
      // from resurrecting a pin the user just cleared.
      if (thread.pinnedAt == null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `thread ${command.threadId} is not pinned and cannot be reordered`,
        });
      }
      // A duplicate drop on the same slot keeps the existing updatedAt.
      const keyUnchanged = thread.pinOrderKey === command.orderKey;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.pin-reordered",
        payload: {
          threadId: command.threadId,
          orderKey: command.orderKey,
          updatedAt: keyUnchanged ? thread.updatedAt : occurredAt,
        },
      };
    }

    case "thread.meta.update": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.regenerateTitle === true
            ? {
                regenerateTitle: true as const,
                previousTitle: thread.title,
                titleRegeneration: {
                  requestId: command.commandId,
                  startedAt: occurredAt,
                },
              }
            : {}),
          ...(command.title !== undefined && thread.titleRegeneration != null
            ? { titleRegeneration: null }
            : {}),
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.message.rating.set": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      // Only finished agent responses can be rated. The engine adds messages
      // that predate its in-memory read model, so a miss here is unknown.
      const message = thread.messages.find((entry) => entry.id === command.messageId);
      const rejection =
        message === undefined
          ? `Message '${command.messageId}' does not exist in thread '${command.threadId}'.`
          : message.role !== "assistant"
            ? `Message '${command.messageId}' is not an assistant response.`
            : message.streaming
              ? `Message '${command.messageId}' is still streaming.`
              : null;
      if (rejection !== null) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: rejection,
        });
      }
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: yield* nowIso,
          commandId: command.commandId,
        })),
        type: "thread.message-rating-set",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          rating: command.rating,
        },
      };
    }

    case "thread.title.regeneration.complete": {
      const thread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestIsCurrent = thread.titleRegeneration?.requestId === command.requestId;
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.meta-updated",
        payload: {
          threadId: command.threadId,
          ...(requestIsCurrent && command.title !== undefined ? { title: command.title } : {}),
          ...(requestIsCurrent ? { titleRegeneration: null } : {}),
          updatedAt: requestIsCurrent ? occurredAt : thread.updatedAt,
        },
      };
    }

    case "thread.runtime-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.runtime-mode-set",
        payload: {
          threadId: command.threadId,
          runtimeMode: command.runtimeMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.interaction-mode.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const occurredAt = yield* nowIso;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt,
          commandId: command.commandId,
        })),
        type: "thread.interaction-mode-set",
        payload: {
          threadId: command.threadId,
          interactionMode: command.interactionMode,
          updatedAt: occurredAt,
        },
      };
    }

    case "thread.turn.start.settle":
    case "thread.turn.lifecycle.settle": {
      yield* requireThread({ readModel, command, threadId: command.threadId });
      const occurredAt = yield* nowIso;
      const base = yield* withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt,
        commandId: command.commandId,
      });
      return command.type === "thread.turn.start.settle"
        ? {
            ...base,
            type: "thread.turn-start-settled",
            payload: {
              threadId: command.threadId,
              messageId: command.messageId,
              turnId: command.turnId,
              updatedAt: occurredAt,
            },
          }
        : {
            ...base,
            type: "thread.turn-lifecycle-settled",
            payload: { threadId: command.threadId, turnId: command.turnId, updatedAt: occurredAt },
          };
    }

    case "thread.turn.start": {
      const targetThread = yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      yield* requireProjectCadIdle({ readModel, command, projectId: targetThread.projectId });
      yield* requireActiveProject({ readModel, command, projectId: targetThread.projectId });
      if (targetThread.deletedAt !== null)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "A removed thread cannot start an agent run.",
        });
      if ((targetThread.turnAdmission?.pending.length ?? 0) >= 1000)
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Too many pending turn starts.",
        });
      const sourceProposedPlan = command.sourceProposedPlan;
      const sourceThread = sourceProposedPlan
        ? yield* requireThread({
            readModel,
            command,
            threadId: sourceProposedPlan.threadId,
          })
        : null;
      const sourcePlan =
        sourceProposedPlan && sourceThread
          ? sourceThread.proposedPlans.find((entry) => entry.id === sourceProposedPlan.planId)
          : null;
      if (sourceProposedPlan && !sourcePlan) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan.planId}' does not exist on thread '${sourceProposedPlan.threadId}'.`,
        });
      }
      if (sourceThread && sourceThread.projectId !== targetThread.projectId) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: `Proposed plan '${sourceProposedPlan?.planId}' belongs to thread '${sourceThread.id}' in a different project.`,
        });
      }
      const userMessageEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.message.messageId,
          role: "user",
          text: command.message.text,
          attachments: command.message.attachments,
          turnId: null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
      const turnStartRequestedEvent: Omit<OrchestrationEvent, "sequence"> = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        causationEventId: userMessageEvent.eventId,
        type: "thread.turn-start-requested",
        payload: {
          admissionTracked: true,
          threadId: command.threadId,
          messageId: command.message.messageId,
          ...(command.modelSelection !== undefined
            ? { modelSelection: command.modelSelection }
            : {}),
          ...(command.titleSeed !== undefined ? { titleSeed: command.titleSeed } : {}),
          runtimeMode: targetThread.runtimeMode,
          interactionMode: targetThread.interactionMode,
          ...(sourceProposedPlan !== undefined ? { sourceProposedPlan } : {}),
          createdAt: command.createdAt,
        },
      };
      return [userMessageEvent, turnStartRequestedEvent];
    }

    case "thread.turn.interrupt": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const interruptRequestedEvent: PlannedOrchestrationEvent = {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.turn-interrupt-requested",
        payload: {
          threadId: command.threadId,
          ...(command.turnId !== undefined ? { turnId: command.turnId } : {}),
          createdAt: command.createdAt,
        },
      };
      // A stop without a turn id ends background work, not a turn, so it leaves no marker.
      if (command.turnId === undefined) {
        return interruptRequestedEvent;
      }
      const stoppedMarkerBase = yield* withEventBase({
        aggregateKind: "thread",
        aggregateId: command.threadId,
        occurredAt: command.createdAt,
        commandId: command.commandId,
      });
      const stoppedMarkerEvent: PlannedOrchestrationEvent = {
        ...stoppedMarkerBase,
        causationEventId: interruptRequestedEvent.eventId,
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: {
            id: stoppedMarkerBase.eventId,
            tone: "info",
            kind: TURN_INTERRUPTED_ACTIVITY,
            summary: "You stopped this response",
            payload: {},
            turnId: command.turnId,
            createdAt: command.createdAt,
          },
        },
      };
      return [interruptRequestedEvent, stoppedMarkerEvent];
    }

    case "thread.approval.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.approval-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          decision: command.decision,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.user-input.respond": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {
            requestId: command.requestId,
          },
        })),
        type: "thread.user-input-response-requested",
        payload: {
          threadId: command.threadId,
          requestId: command.requestId,
          answers: command.answers,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.stop": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.session-stop-requested",
        payload: {
          threadId: command.threadId,
          createdAt: command.createdAt,
        },
      };
    }

    case "thread.session.set": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          metadata: {},
        })),
        type: "thread.session-set",
        payload: {
          threadId: command.threadId,
          session: command.session,
        },
      };
    }

    case "thread.message.assistant.delta": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: command.delta,
          turnId: command.turnId ?? null,
          streaming: true,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.message.assistant.complete": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.message-sent",
        payload: {
          threadId: command.threadId,
          messageId: command.messageId,
          role: "assistant",
          text: "",
          turnId: command.turnId ?? null,
          streaming: false,
          createdAt: command.createdAt,
          updatedAt: command.createdAt,
        },
      };
    }

    case "thread.proposed-plan.upsert": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
        })),
        type: "thread.proposed-plan-upserted",
        payload: {
          threadId: command.threadId,
          proposedPlan: command.proposedPlan,
        },
      };
    }

    case "thread.activity.append": {
      yield* requireThread({
        readModel,
        command,
        threadId: command.threadId,
      });
      const requestId =
        typeof command.activity.payload === "object" &&
        command.activity.payload !== null &&
        "requestId" in command.activity.payload &&
        typeof (command.activity.payload as { requestId?: unknown }).requestId === "string"
          ? ((command.activity.payload as { requestId: string })
              .requestId as OrchestrationEvent["metadata"]["requestId"])
          : undefined;
      return {
        ...(yield* withEventBase({
          aggregateKind: "thread",
          aggregateId: command.threadId,
          occurredAt: command.createdAt,
          commandId: command.commandId,
          ...(requestId !== undefined ? { metadata: { requestId } } : {}),
        })),
        type: "thread.activity-appended",
        payload: {
          threadId: command.threadId,
          activity: command.activity,
        },
      };
    }

    default: {
      command satisfies never;
      const fallback = command as never as { type: string };
      return yield* new OrchestrationCommandInvariantError({
        commandType: fallback.type,
        detail: `Unknown command type: ${fallback.type}`,
      });
    }
  }
});
