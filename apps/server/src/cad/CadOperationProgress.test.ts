import { CadOperationId, ProjectId } from "@cadsense/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { make } from "./CadOperationProgress.ts";

// Ways this can fail: a step's elapsed time restarts on every progress report; a count from one
// step shows under the next; one operation's reports change another's entry; a report that
// arrives after the operation ended brings its entry back, so the sync toast never leaves.
const first = CadOperationId.make("00000000-0000-4000-8000-000000000001");
const second = CadOperationId.make("00000000-0000-4000-8000-000000000002");
const project = ProjectId.make("cad-progress-project");

it.effect("times a step from its first report and drops its counts with the next step", () =>
  Effect.gen(function* () {
    const progress = yield* make;
    const read = progress.watch.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    const { reporter } = yield* progress.begin(first, project);
    assert.deepStrictEqual(yield* read, [
      {
        operationId: first,
        projectId: project,
        step: "checking",
        stepStartedAt: "1970-01-01T00:00:00.000Z",
        apiCalls: 0,
      },
    ]);

    yield* TestClock.adjust("5 seconds");
    yield* reporter.step("downloading", { done: 1, total: 4 });
    yield* TestClock.adjust("5 seconds");
    yield* reporter.step("downloading", { done: 3, total: 4 });
    const entry = { operationId: first, projectId: project, apiCalls: 0 };
    assert.deepStrictEqual(yield* read, [
      {
        ...entry,
        step: "downloading",
        stepStartedAt: "1970-01-01T00:00:05.000Z",
        done: 3,
        total: 4,
      },
    ]);

    yield* reporter.step("saving");
    assert.deepStrictEqual(yield* read, [
      { ...entry, step: "saving", stepStartedAt: "1970-01-01T00:00:10.000Z" },
    ]);
  }),
);

it.effect("counts each operation's API calls on its own entry", () =>
  Effect.gen(function* () {
    const progress = yield* make;
    const read = progress.watch.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    const one = yield* progress.begin(first, project);
    const two = yield* progress.begin(second, project);
    yield* one.reporter.apiCall;
    yield* one.reporter.apiCall;
    yield* two.reporter.apiCall;
    assert.deepStrictEqual(
      (yield* read).map((entry) => [entry.operationId, entry.apiCalls]),
      [
        [first, 2],
        [second, 1],
      ],
    );
    assert.strictEqual(yield* one.apiCalls, 2);
  }),
);

it.effect(
  "keeps an ended operation gone when a late report arrives, and still counts its calls",
  () =>
    Effect.gen(function* () {
      const progress = yield* make;
      const read = progress.watch.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      const one = yield* progress.begin(first, project);
      const two = yield* progress.begin(second, project);
      yield* one.end;
      yield* one.reporter.step("downloading", { done: 1 });
      yield* one.reporter.apiCall;
      assert.deepStrictEqual(
        (yield* read).map((entry) => entry.operationId),
        [second],
      );
      // The outcome records the calls an operation made, including one that finished late.
      assert.strictEqual(yield* one.apiCalls, 1);
      yield* one.end;
      yield* two.end;
      assert.deepStrictEqual(yield* read, []);
    }),
);
