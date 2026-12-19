/**
 * Live progress carries the route a running operation chose, so the sync toast can tell a key's
 * metered calls from the browser's, which Onshape does not count. Ways it could go wrong:
 *
 * - The route never reaches the live entry, so a browser sync looks like one that spends API calls.
 * - A route shows before the operation chose one, from an access it only passed over (`chosen`
 *   false), which names no route because nothing ran on it.
 * - A later report of an access passed over wipes the route of the one chosen.
 * - A report after `end` brings the finished operation back into the live list.
 */
import { CadOperationId, ProjectId } from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as CadOperationProgress from "./CadOperationProgress.ts";

const operationId = CadOperationId.make("6f1d2c3b-1a2b-4c3d-8e9f-0a1b2c3d4e5f");
const projectId = ProjectId.make("7a2e3d4c-2b3c-4d5e-9f0a-1b2c3d4e5f60");

/** The live entries as they are now. */
const current = Effect.gen(function* () {
  const progress = yield* CadOperationProgress.CadOperationProgress;
  return yield* progress.watch.pipe(Stream.take(1), Stream.runHead);
});

const passedOver = {
  chosen: false,
  connectionId: null,
  fallback: { from: "browser-session", reason: "no-tab" },
} as const;

it.effect("shows the route an operation chose, and none before it chose one", () =>
  Effect.gen(function* () {
    const progress = yield* CadOperationProgress.CadOperationProgress;
    const tracking = yield* progress.begin(operationId, projectId);
    const routeOf = current.pipe(
      Effect.map((entries) =>
        entries._tag === "Some"
          ? entries.value.find((entry) => entry.operationId === operationId)
          : undefined,
      ),
      Effect.map((entry) => entry?.route),
    );

    assert.isUndefined(yield* routeOf);
    yield* tracking.reporter.route(passedOver);
    assert.isUndefined(yield* routeOf);

    yield* tracking.reporter.route({
      chosen: true,
      connectionId: null,
      route: "api-key",
      connectionName: "Team CAD key",
    });
    assert.strictEqual(yield* routeOf, "api-key");

    // An access reported as passed over after that does not take the chosen route away.
    yield* tracking.reporter.route(passedOver);
    assert.strictEqual(yield* routeOf, "api-key");

    yield* tracking.end;
    yield* tracking.reporter.route({ chosen: true, connectionId: null, route: "browser-session" });
    const after = yield* current;
    assert.deepStrictEqual(after._tag === "Some" ? after.value : null, []);
  }).pipe(Effect.provide(CadOperationProgress.layer)),
);
