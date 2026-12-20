import type {
  CadOperationApiCalls,
  CadOperationId,
  CadOperationProgress as CadOperationProgressEntry,
  CadSyncStep,
  OnshapeConnectionId,
  ProjectId,
} from "@cadsense/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * The access one operation reaches Onshape by, which `OnshapeConnections.begin` chooses once, as
 * the operation's outcome records it (`CadOperationApiCalls`: the route, the account, the
 * connection's name, the fallback), and the connection whose yearly count its calls go on, if
 * any. `begin` reports it before the access's first request, so a failure is told by the access
 * that made it. An operation that passed an access over and then chose another reports twice; the
 * last report is the access it ran on.
 *
 * `chosen` is false for an access that failed before it was chosen (its budget spent, Onshape's
 * wait not over, its connection gone): the report then names its connection and the fallback,
 * and no route, because nothing ran on it.
 */
export interface OnshapeOperationRoute extends Omit<CadOperationApiCalls, "calls" | "usage"> {
  readonly chosen: boolean;
  readonly connectionId: OnshapeConnectionId | null;
}

/**
 * What Onshape code reports while a CAD operation runs. `step` names the current sync step, with
 * the units it has finished when it counts them; `apiCall` records one call the operation made on
 * its route; `route` records that route, once it is decided, and the live entry shows a chosen
 * one. Outside a tracked operation all three do nothing, so the same code serves scripts and tests.
 */
export interface CadProgressReporterShape {
  readonly step: (
    step: CadSyncStep,
    progress?: { readonly done: number; readonly total?: number },
  ) => Effect.Effect<void>;
  readonly apiCall: Effect.Effect<void>;
  readonly route: (route: OnshapeOperationRoute) => Effect.Effect<void>;
}
export const CadProgressReporter = Context.Reference<CadProgressReporterShape>(
  "@cadsense/server/cad/CadProgressReporter",
  {
    defaultValue: () => ({
      step: () => Effect.void,
      apiCall: Effect.void,
      route: () => Effect.void,
    }),
  },
);

/**
 * One tracked operation: provide `reporter` to its work, read `apiCalls` and `route`, then `end`
 * it. `route` is none until the operation's first Onshape read decided it.
 */
export interface CadProgressTracking {
  readonly reporter: CadProgressReporterShape;
  readonly apiCalls: Effect.Effect<number>;
  readonly route: Effect.Effect<Option.Option<OnshapeOperationRoute>>;
  readonly end: Effect.Effect<void>;
}

/**
 * Live progress of running Onshape CAD operations, in server memory only. The CAD panel's sync
 * toast watches it; the outcome the operation records is what lasts.
 */
export class CadOperationProgress extends Context.Service<
  CadOperationProgress,
  {
    readonly begin: (
      operationId: CadOperationId,
      projectId: ProjectId,
    ) => Effect.Effect<CadProgressTracking>;
    readonly watch: Stream.Stream<ReadonlyArray<CadOperationProgressEntry>>;
  }
>()("@cadsense/server/cad/CadOperationProgress") {}

export const make = Effect.gen(function* () {
  const state = yield* SubscriptionRef.make<ReadonlyMap<string, CadOperationProgressEntry>>(
    new Map(),
  );
  const begin = Effect.fn("CadOperationProgress.begin")(function* (
    operationId: CadOperationId,
    projectId: ProjectId,
  ) {
    let apiCalls = 0;
    let route = Option.none<OnshapeOperationRoute>();
    // Updates only a tracked entry, so a report after `end` cannot bring it back.
    const update = (next: (entry: CadOperationProgressEntry) => CadOperationProgressEntry) =>
      SubscriptionRef.update(state, (current) => {
        const entry = current.get(operationId);
        return entry ? new Map(current).set(operationId, next(entry)) : current;
      });
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(state, (current) =>
      new Map(current).set(operationId, {
        operationId,
        projectId,
        step: "checking",
        stepStartedAt: startedAt,
        apiCalls: 0,
      }),
    );
    const reporter: CadProgressReporterShape = {
      step: (step, progress) =>
        DateTime.now.pipe(
          Effect.flatMap((now) =>
            update(({ done: _done, total: _total, ...entry }) => ({
              ...entry,
              step,
              // Elapsed time counts from when the step began, not from its latest report.
              stepStartedAt: entry.step === step ? entry.stepStartedAt : DateTime.formatIso(now),
              ...(progress ? { done: progress.done } : {}),
              ...(progress?.total === undefined ? {} : { total: progress.total }),
            })),
          ),
        ),
      apiCall: Effect.suspend(() => {
        apiCalls++;
        return update((entry) => ({ ...entry, apiCalls }));
      }),
      route: (decided) =>
        Effect.suspend(() => {
          route = Option.some(decided);
          // An access passed over names no route: the live entry keeps the one chosen, if any.
          const chosen = decided.chosen ? decided.route : undefined;
          return chosen === undefined
            ? Effect.void
            : update((entry) => ({ ...entry, route: chosen }));
        }),
    };
    return {
      reporter,
      apiCalls: Effect.sync(() => apiCalls),
      route: Effect.sync(() => route),
      end: SubscriptionRef.update(state, (current) => {
        if (!current.has(operationId)) return current;
        const next = new Map(current);
        next.delete(operationId);
        return next;
      }),
    };
  });
  const watch = SubscriptionRef.changes(state).pipe(Stream.map((current) => [...current.values()]));
  return CadOperationProgress.of({ begin, watch });
});

export const layer = Layer.effect(CadOperationProgress, make);
