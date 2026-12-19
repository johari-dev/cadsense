import type { OrchestrationEvent, OrchestrationReadModel, ThreadId } from "@cadsense/contracts";
import {
  CAD_REVIEW_LEARNINGS_LIMIT,
  OrchestrationMessage,
  OrchestrationSession,
  OrchestrationThread,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { toProjectorDecodeError, type OrchestrationProjectorDecodeError } from "./Errors.ts";
import {
  MessageSentPayloadSchema,
  ProjectCreatedPayload,
  ProjectCadStateSetPayload,
  ThreadTurnStartRequestedPayload,
  ThreadTurnStartSettledPayload,
  ThreadTurnLifecycleSettledPayload,
  ProjectDeletedPayload,
  ProjectMetaUpdatedPayload,
  ThreadActivityAppendedPayload,
  ThreadArchivedPayload,
  ThreadCreatedPayload,
  ThreadDeletedPayload,
  ThreadInteractionModeSetPayload,
  ThreadMetaUpdatedPayload,
  ThreadProposedPlanUpsertedPayload,
  ThreadRuntimeModeSetPayload,
  ThreadPinnedPayload,
  ThreadPinReorderedPayload,
  ThreadUnpinnedPayload,
  ThreadUnarchivedPayload,
  ThreadSessionSetPayload,
} from "./Schemas.ts";
import {
  requestTurnAdmission,
  settleTurnAdmission,
  completeTurnAdmission,
} from "./turnAdmission.ts";

type ThreadPatch = Partial<Omit<OrchestrationThread, "id" | "projectId">>;
const MAX_THREAD_MESSAGES = 2_000;

/**
 * Turn state to settle a still-running latest turn with when its session
 * leaves the "running" status, or null while the session is (re)starting or
 * running and the turn must stay unsettled.
 */
function settledTurnStateForSessionStatus(
  status: OrchestrationSession["status"],
): "completed" | "interrupted" | "error" | null {
  switch (status) {
    case "idle":
    case "ready":
      return "completed";
    case "error":
      return "error";
    case "interrupted":
    case "stopped":
      return "interrupted";
    case "starting":
    case "running":
      return null;
  }
}

// Runs for every thread event, streamed deltas included, against every thread
// the read model holds. Copy the array instead of mapping it. A missing thread
// returns the input array, and untouched threads keep their identity.
function updateThread(
  threads: ReadonlyArray<OrchestrationThread>,
  threadId: ThreadId,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  const index = threads.findIndex((thread) => thread.id === threadId);
  return index === -1 ? threads : patchThreadAt(threads, index, patch);
}

/** For callers that already found the thread's index, so they do not scan again. */
function patchThreadAt(
  threads: ReadonlyArray<OrchestrationThread>,
  index: number,
  patch: ThreadPatch,
): ReadonlyArray<OrchestrationThread> {
  return threads.with(index, { ...threads[index]!, ...patch });
}

function decodeForEvent<A>(
  schema: Schema.Decoder<A, never>,
  value: unknown,
  eventType: OrchestrationEvent["type"],
  field: string,
): Effect.Effect<A, OrchestrationProjectorDecodeError> {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(toProjectorDecodeError(`${eventType}:${field}`)),
  );
}

function compareThreadActivities(
  left: OrchestrationThread["activities"][number],
  right: OrchestrationThread["activities"][number],
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

export function createEmptyReadModel(nowIso: string): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [],
    updatedAt: nowIso,
  };
}

export function projectEvent(
  model: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError> {
  const nextBase: OrchestrationReadModel = {
    ...model,
    snapshotSequence: event.sequence,
    updatedAt: event.occurredAt,
  };

  switch (event.type) {
    case "project.onshape.storage-set":
      return Effect.succeed({
        ...nextBase,
        projects: nextBase.projects.map((project) =>
          project.id === event.payload.projectId
            ? {
                ...project,
                cad: event.payload.cad,
                deletedAt: event.payload.deletedAt,
                updatedAt: event.payload.updatedAt,
              }
            : project,
        ),
      });
    case "thread.cad-comments-committed": {
      const proposals = new Map(event.payload.proposals.map((p) => [p.commentId, p.proposal]));
      return Effect.succeed({
        ...nextBase,
        cadComments: [
          ...(model.cadComments ?? []).map((c) => {
            const proposal = proposals.get(c.id);
            return proposal ? { ...c, proposal } : c;
          }),
          ...event.payload.comments,
        ],
        cadCommentReceipts: [...(model.cadCommentReceipts ?? []), ...event.payload.receipts],
      });
    }
    case "thread.cad-comment-reviewed":
      // The user's judgment supersedes any agent proposal.
      return Effect.succeed({
        ...nextBase,
        cadComments: (model.cadComments ?? []).map((c) => {
          if (c.id !== event.payload.commentId) return c;
          const { reviewReason: _previousReason, ...rest } = c;
          return {
            ...rest,
            state: event.payload.state,
            version: event.payload.version,
            proposal: null,
            ...(event.payload.reason === undefined ? {} : { reviewReason: event.payload.reason }),
          };
        }),
        cadCommentReviews: [...(model.cadCommentReviews ?? []), event.payload],
      });
    case "thread.cad-comments-outdated": {
      const entries = new Map(event.payload.entries.map((e) => [e.commentId, e.outdated]));
      return Effect.succeed({
        ...nextBase,
        cadComments: (model.cadComments ?? []).map((c) => {
          const outdated = entries.get(c.id);
          return outdated === undefined ? c : { ...c, outdated };
        }),
      });
    }
    case "project.cad-review-learning-added": {
      // Newest last; the per-project cap drops the oldest learnings first.
      const others = (model.cadReviewLearnings ?? []).filter(
        (l) => l.projectId !== event.payload.projectId,
      );
      const own = [
        ...(model.cadReviewLearnings ?? []).filter(
          (l) => l.projectId === event.payload.projectId && l.id !== event.payload.learning.id,
        ),
        event.payload.learning,
      ].slice(-CAD_REVIEW_LEARNINGS_LIMIT);
      return Effect.succeed({ ...nextBase, cadReviewLearnings: [...others, ...own] });
    }
    case "project.cad-review-learning-removed":
      return Effect.succeed({
        ...nextBase,
        cadReviewLearnings: (model.cadReviewLearnings ?? []).filter(
          (l) => l.id !== event.payload.learningId,
        ),
      });
    case "thread.cad-context-ensured":
      return Effect.succeed({
        ...nextBase,
        cadSessions: [
          ...(model.cadSessions ?? []).filter(
            (session) => session.contextId !== event.payload.session.contextId,
          ),
          event.payload.session,
        ],
      });
    case "thread.cad-view-set":
      return Effect.succeed({
        ...nextBase,
        cadSessions: (model.cadSessions ?? []).map((session) =>
          session.contextId === event.payload.contextId
            ? { ...session, revision: event.payload.view.revision }
            : session,
        ),
      });
    case "thread.cad-user-view-set":
      return Effect.succeed({
        ...nextBase,
        cadUserViews: [
          ...(model.cadUserViews ?? []).filter((view) => view.threadId !== event.payload.threadId),
          { threadId: event.payload.threadId, revision: event.payload.view.revision },
        ],
      });
    case "thread.cad-capture-recorded":
    case "thread.cad-presentation-settled":
      return Effect.succeed(nextBase);
    case "project.cad-state-set":
      return decodeForEvent(ProjectCadStateSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? { ...project, cad: payload.cad, updatedAt: payload.updatedAt }
              : project,
          ),
        })),
      );
    case "thread.turn-start-requested":
    case "thread.turn-start-settled":
    case "thread.turn-lifecycle-settled":
      if (event.type === "thread.turn-start-requested" && !event.payload.admissionTracked)
        return Effect.succeed(nextBase);
      return (
        event.type === "thread.turn-start-requested"
          ? decodeForEvent(
              ThreadTurnStartRequestedPayload,
              event.payload,
              event.type,
              "payload",
            ).pipe(Effect.asVoid)
          : event.type === "thread.turn-start-settled"
            ? decodeForEvent(
                ThreadTurnStartSettledPayload,
                event.payload,
                event.type,
                "payload",
              ).pipe(Effect.asVoid)
            : decodeForEvent(
                ThreadTurnLifecycleSettledPayload,
                event.payload,
                event.type,
                "payload",
              ).pipe(Effect.asVoid)
      ).pipe(
        Effect.map(() => {
          const threadIndex = nextBase.threads.findIndex(
            (entry) => entry.id === event.payload.threadId,
          );
          const thread = nextBase.threads[threadIndex];
          if (!thread) {
            return nextBase;
          }
          return {
            ...nextBase,
            threads: patchThreadAt(nextBase.threads, threadIndex, {
              turnAdmission:
                event.type === "thread.turn-start-requested"
                  ? requestTurnAdmission(
                      thread.turnAdmission,
                      event.payload.messageId,
                      event.payload.createdAt,
                    )
                  : event.type === "thread.turn-start-settled"
                    ? settleTurnAdmission(
                        thread.turnAdmission,
                        event.payload.messageId,
                        event.payload.turnId,
                      )
                    : completeTurnAdmission(thread.turnAdmission, event.payload.turnId),
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );
    case "project.created":
      return decodeForEvent(ProjectCreatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => {
          const existing = nextBase.projects.find((entry) => entry.id === payload.projectId);
          const nextProject = {
            id: payload.projectId,
            title: payload.title,
            workspaceRoot: payload.workspaceRoot,
            defaultModelSelection: payload.defaultModelSelection,
            ...(payload.onshapeSource !== undefined
              ? { onshapeSource: payload.onshapeSource }
              : {}),
            ...(payload.localCadSource !== undefined
              ? { localCadSource: payload.localCadSource }
              : {}),
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            deletedAt: null,
          };

          return {
            ...nextBase,
            projects: existing
              ? nextBase.projects.map((entry) =>
                  entry.id === payload.projectId ? nextProject : entry,
                )
              : [...nextBase.projects, nextProject],
          };
        }),
      );

    case "project.meta-updated":
      return decodeForEvent(ProjectMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  ...(payload.title !== undefined ? { title: payload.title } : {}),
                  ...(payload.workspaceRoot !== undefined
                    ? { workspaceRoot: payload.workspaceRoot }
                    : {}),
                  ...(payload.defaultModelSelection !== undefined
                    ? { defaultModelSelection: payload.defaultModelSelection }
                    : {}),
                  ...((payload.onshapeConnectionId !== undefined ||
                    payload.onshapeAccessMode !== undefined ||
                    payload.onshapeSyncBeforeSend !== undefined ||
                    payload.onshapeManagedWorkspaceReady !== undefined) &&
                  project.onshapeSource !== undefined
                    ? {
                        onshapeSource: {
                          ...project.onshapeSource,
                          ...(payload.onshapeConnectionId !== undefined
                            ? { connectionId: payload.onshapeConnectionId }
                            : {}),
                          ...(payload.onshapeAccessMode !== undefined
                            ? { accessMode: payload.onshapeAccessMode }
                            : {}),
                          ...(payload.onshapeSyncBeforeSend !== undefined
                            ? { syncBeforeSend: payload.onshapeSyncBeforeSend }
                            : {}),
                          ...(payload.onshapeManagedWorkspaceReady !== undefined
                            ? {
                                managedWorkspaceReady: payload.onshapeManagedWorkspaceReady,
                              }
                            : {}),
                        },
                      }
                    : {}),
                  ...(payload.localCadSource !== undefined
                    ? { localCadSource: payload.localCadSource }
                    : {}),
                  updatedAt: payload.updatedAt,
                }
              : project,
          ),
        })),
      );

    case "project.deleted":
      return decodeForEvent(ProjectDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          projects: nextBase.projects.map((project) =>
            project.id === payload.projectId
              ? {
                  ...project,
                  deletedAt: payload.deletedAt,
                  updatedAt: payload.deletedAt,
                }
              : project,
          ),
        })),
      );

    case "thread.created":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadCreatedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const thread: OrchestrationThread = yield* decodeForEvent(
          OrchestrationThread,
          {
            id: payload.threadId,
            projectId: payload.projectId,
            title: payload.title,
            modelSelection: payload.modelSelection,
            runtimeMode: payload.runtimeMode,
            interactionMode: payload.interactionMode,
            latestTurn: null,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
            archivedAt: null,
            deletedAt: null,
            messages: [],
            activities: [],
            session: null,
          },
          event.type,
          "thread",
        );
        const existingIndex = nextBase.threads.findIndex((entry) => entry.id === thread.id);
        return {
          ...nextBase,
          cadComments: (nextBase.cadComments ?? []).filter((c) => c.threadId !== thread.id),
          cadCommentReceipts: (nextBase.cadCommentReceipts ?? []).filter(
            (c) => c.threadId !== thread.id,
          ),
          cadCommentReviews: (nextBase.cadCommentReviews ?? []).filter(
            (c) => c.threadId !== thread.id,
          ),
          // A re-created thread replaces the old one whole, so this is not a patch.
          threads:
            existingIndex === -1
              ? [...nextBase.threads, thread]
              : nextBase.threads.with(existingIndex, thread),
        };
      });

    case "thread.deleted":
      return decodeForEvent(ThreadDeletedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            deletedAt: payload.deletedAt,
            updatedAt: payload.deletedAt,
          }),
        })),
      );

    case "thread.archived":
      return decodeForEvent(ThreadArchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: payload.archivedAt,
            titleRegeneration: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unarchived":
      return decodeForEvent(ThreadUnarchivedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            archivedAt: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.pinned":
      return decodeForEvent(ThreadPinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinnedAt: payload.pinnedAt,
            ...(payload.pinOrderKey !== undefined ? { pinOrderKey: payload.pinOrderKey } : {}),
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.unpinned":
      return decodeForEvent(ThreadUnpinnedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinnedAt: null,
            // Unpin clears the slot: re-pinning is "pin again", not "restore
            // an ancient position".
            pinOrderKey: null,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.pin-reordered":
      return decodeForEvent(ThreadPinReorderedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            pinOrderKey: payload.orderKey,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.meta-updated":
      return decodeForEvent(ThreadMetaUpdatedPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            ...(payload.title !== undefined ? { title: payload.title } : {}),
            ...(payload.titleRegeneration !== undefined
              ? { titleRegeneration: payload.titleRegeneration }
              : {}),
            ...(payload.modelSelection !== undefined
              ? { modelSelection: payload.modelSelection }
              : {}),
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.runtime-mode-set":
      return decodeForEvent(ThreadRuntimeModeSetPayload, event.payload, event.type, "payload").pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            runtimeMode: payload.runtimeMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.interaction-mode-set":
      return decodeForEvent(
        ThreadInteractionModeSetPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => ({
          ...nextBase,
          threads: updateThread(nextBase.threads, payload.threadId, {
            interactionMode: payload.interactionMode,
            updatedAt: payload.updatedAt,
          }),
        })),
      );

    case "thread.message-sent":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          MessageSentPayloadSchema,
          event.payload,
          event.type,
          "payload",
        );
        const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
        const thread = nextBase.threads[threadIndex];
        if (!thread) {
          return nextBase;
        }

        const message: OrchestrationMessage = yield* decodeForEvent(
          OrchestrationMessage,
          {
            id: payload.messageId,
            role: payload.role,
            text: payload.text,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
            turnId: payload.turnId,
            streaming: payload.streaming,
            createdAt: payload.createdAt,
            updatedAt: payload.updatedAt,
          },
          event.type,
          "message",
        );

        const existingMessage = thread.messages.find((entry) => entry.id === message.id);
        const messages = existingMessage
          ? thread.messages.map((entry) =>
              entry.id === message.id
                ? {
                    ...entry,
                    text: message.streaming
                      ? `${entry.text}${message.text}`
                      : message.text.length > 0
                        ? message.text
                        : entry.text,
                    streaming: message.streaming,
                    updatedAt: message.updatedAt,
                    turnId: message.turnId,
                    ...(message.attachments !== undefined
                      ? { attachments: message.attachments }
                      : {}),
                  }
                : entry,
            )
          : [...thread.messages, message];
        const cappedMessages = messages.slice(-MAX_THREAD_MESSAGES);

        return {
          ...nextBase,
          threads: patchThreadAt(nextBase.threads, threadIndex, {
            messages: cappedMessages,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.message-rating-set": {
      // A rating is not thread activity, so it leaves both updatedAt stamps alone.
      const { threadId, messageId, rating } = event.payload;
      const threadIndex = nextBase.threads.findIndex((entry) => entry.id === threadId);
      const thread = nextBase.threads[threadIndex];
      if (!thread) {
        return Effect.succeed(nextBase);
      }
      return Effect.succeed({
        ...nextBase,
        threads: patchThreadAt(nextBase.threads, threadIndex, {
          messages: thread.messages.map((message) => {
            if (message.id !== messageId) return message;
            const { rating: _previous, ...unrated } = message;
            return rating === null ? unrated : { ...unrated, rating };
          }),
        }),
      });
    }

    case "thread.session-set":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadSessionSetPayload,
          event.payload,
          event.type,
          "payload",
        );
        const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
        const thread = nextBase.threads[threadIndex];
        if (!thread) {
          return nextBase;
        }

        const session: OrchestrationSession = yield* decodeForEvent(
          OrchestrationSession,
          payload.session,
          event.type,
          "session",
        );

        // Leaving the "running" session status is the turn-end signal: settle
        // a still-running latest turn so its duration reflects the whole turn.
        const settledTurnState = settledTurnStateForSessionStatus(session.status);
        return {
          ...nextBase,
          threads: patchThreadAt(nextBase.threads, threadIndex, {
            session,
            latestTurn:
              session.status === "running" && session.activeTurnId !== null
                ? {
                    turnId: session.activeTurnId,
                    state: "running",
                    requestedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.requestedAt
                        : session.updatedAt,
                    startedAt:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? (thread.latestTurn.startedAt ?? session.updatedAt)
                        : session.updatedAt,
                    completedAt: null,
                    assistantMessageId:
                      thread.latestTurn?.turnId === session.activeTurnId
                        ? thread.latestTurn.assistantMessageId
                        : null,
                  }
                : thread.latestTurn !== null &&
                    thread.latestTurn.state === "running" &&
                    settledTurnState !== null
                  ? {
                      ...thread.latestTurn,
                      state: settledTurnState,
                      // A running turn's completedAt can only hold a mid-turn
                      // placeholder terminal timestamp — the session leaving
                      // "running" is the authoritative turn end.
                      completedAt: session.updatedAt,
                    }
                  : thread.latestTurn,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.proposed-plan-upserted":
      return Effect.gen(function* () {
        const payload = yield* decodeForEvent(
          ThreadProposedPlanUpsertedPayload,
          event.payload,
          event.type,
          "payload",
        );
        const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
        const thread = nextBase.threads[threadIndex];
        if (!thread) {
          return nextBase;
        }

        const proposedPlans = [
          ...thread.proposedPlans.filter((entry) => entry.id !== payload.proposedPlan.id),
          payload.proposedPlan,
        ]
          .toSorted(
            (left, right) =>
              left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
          )
          .slice(-200);

        return {
          ...nextBase,
          threads: patchThreadAt(nextBase.threads, threadIndex, {
            proposedPlans,
            updatedAt: event.occurredAt,
          }),
        };
      });

    case "thread.activity-appended":
      return decodeForEvent(
        ThreadActivityAppendedPayload,
        event.payload,
        event.type,
        "payload",
      ).pipe(
        Effect.map((payload) => {
          const threadIndex = nextBase.threads.findIndex((entry) => entry.id === payload.threadId);
          const thread = nextBase.threads[threadIndex];
          if (!thread) {
            return nextBase;
          }

          const activities = [
            ...thread.activities.filter((entry) => entry.id !== payload.activity.id),
            payload.activity,
          ]
            .toSorted(compareThreadActivities)
            .slice(-500);

          return {
            ...nextBase,
            threads: patchThreadAt(nextBase.threads, threadIndex, {
              activities,
              updatedAt: event.occurredAt,
            }),
          };
        }),
      );

    default:
      return Effect.succeed(nextBase);
  }
}
