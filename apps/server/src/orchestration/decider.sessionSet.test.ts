import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type ThreadTurnAdmission,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-01T00:05:00.000Z";
const threadId = ThreadId.make("thread-1");
const messageId = MessageId.make("message-1");
const turnOne = TurnId.make("turn-1");
const turnTwo = TurnId.make("turn-2");

const session = (
  status: OrchestrationSession["status"],
  activeTurnId: TurnId | null,
): OrchestrationSession => ({
  threadId,
  status,
  providerName: "codex",
  runtimeMode: "full-access",
  activeTurnId,
  lastError: null,
  updatedAt: LATER,
});

function makeReadModel(input: {
  readonly session: OrchestrationSession | null;
  readonly turnAdmission?: ThreadTurnAdmission;
}): OrchestrationReadModel {
  return {
    snapshotSequence: 0,
    projects: [],
    threads: [
      {
        id: threadId,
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
        activities: [],
        session: input.session,
        ...(input.turnAdmission ? { turnAdmission: input.turnAdmission } : {}),
      },
    ],
    updatedAt: NOW,
  };
}

const decideSessionSet = (readModel: OrchestrationReadModel, next: OrchestrationSession) =>
  decideOrchestrationCommand({
    command: {
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-set"),
      threadId,
      session: next,
      createdAt: LATER,
    },
    readModel,
  }).pipe(Effect.map((decided) => (Array.isArray(decided) ? decided : [decided])));

// Folds planned events into the read model the way the engine does.
const apply = Effect.fn(function* (
  readModel: OrchestrationReadModel,
  events: ReadonlyArray<Omit<OrchestrationEvent, "sequence">>,
) {
  let model = readModel;
  for (const event of events) {
    model = yield* projectEvent(model, {
      ...event,
      sequence: model.snapshotSequence + 1,
    } as OrchestrationEvent);
  }
  return model;
});

it.layer(NodeServices.layer)("thread.session.set decider", (it) => {
  it.effect("settles the admission of a turn the session stops running", () =>
    Effect.gen(function* () {
      const readModel = makeReadModel({
        session: session("running", turnOne),
        turnAdmission: {
          pending: [{ messageId, requestedAt: NOW, turnId: turnOne }],
          completedTurnIds: [],
        },
      });

      const events = yield* decideSessionSet(readModel, session("stopped", null));

      expect(events.map((event) => event.type)).toEqual([
        "thread.session-set",
        "thread.turn-lifecycle-settled",
      ]);
      const settled = events[1];
      if (settled?.type === "thread.turn-lifecycle-settled") {
        expect(settled.payload).toEqual({ threadId, turnId: turnOne, updatedAt: LATER });
        expect(settled.causationEventId).toBe(events[0]?.eventId);
      }
      const next = yield* apply(readModel, events);
      expect(next.threads[0]?.turnAdmission).toEqual({ pending: [], completedTurnIds: [] });
    }),
  );

  it.effect("settles a turn that ends before its start is settled", () =>
    Effect.gen(function* () {
      // The provider reported turn.started, and the session stopped, before
      // sendTurn returned the turn id to settle the start with.
      const readModel = makeReadModel({
        session: session("running", turnOne),
        turnAdmission: {
          pending: [{ messageId, requestedAt: NOW, turnId: null }],
          completedTurnIds: [],
        },
      });

      const stopped = yield* apply(
        readModel,
        yield* decideSessionSet(readModel, session("stopped", null)),
      );
      expect(stopped.threads[0]?.turnAdmission?.pending).toHaveLength(1);

      const startSettled = yield* decideOrchestrationCommand({
        command: {
          type: "thread.turn.start.settle",
          commandId: CommandId.make("cmd-start-settle"),
          threadId,
          messageId,
          turnId: turnOne,
        },
        readModel: stopped,
      });
      const settled = yield* apply(
        stopped,
        Array.isArray(startSettled) ? startSettled : [startSettled],
      );
      expect(settled.threads[0]?.turnAdmission).toEqual({ pending: [], completedTurnIds: [] });
    }),
  );

  it.effect("settles a turn a newer turn supersedes", () =>
    Effect.gen(function* () {
      const events = yield* decideSessionSet(
        makeReadModel({
          session: session("running", turnOne),
          turnAdmission: {
            pending: [
              { messageId, requestedAt: NOW, turnId: turnOne },
              { messageId: MessageId.make("message-2"), requestedAt: LATER, turnId: turnTwo },
            ],
            completedTurnIds: [],
          },
        }),
        session("running", turnTwo),
      );

      expect(events).toHaveLength(2);
      const settled = events[1];
      expect(settled?.type).toBe("thread.turn-lifecycle-settled");
      if (settled?.type === "thread.turn-lifecycle-settled") {
        expect(settled.payload.turnId).toBe(turnOne);
      }
    }),
  );

  it.effect("emits only the session event while the active turn keeps running", () =>
    Effect.gen(function* () {
      const events = yield* decideSessionSet(
        makeReadModel({
          session: session("running", turnOne),
          turnAdmission: {
            pending: [{ messageId, requestedAt: NOW, turnId: turnOne }],
            completedTurnIds: [],
          },
        }),
        session("running", turnOne),
      );

      expect(events.map((event) => event.type)).toEqual(["thread.session-set"]);
    }),
  );

  it.effect("emits only the session event when no admission is pending", () =>
    Effect.gen(function* () {
      const withoutAdmission = yield* decideSessionSet(
        makeReadModel({ session: session("running", turnOne) }),
        session("ready", null),
      );
      const withoutSession = yield* decideSessionSet(
        makeReadModel({
          session: null,
          turnAdmission: {
            pending: [{ messageId, requestedAt: NOW, turnId: null }],
            completedTurnIds: [],
          },
        }),
        session("starting", null),
      );

      expect(withoutAdmission.map((event) => event.type)).toEqual(["thread.session-set"]);
      expect(withoutSession.map((event) => event.type)).toEqual(["thread.session-set"]);
    }),
  );
});
