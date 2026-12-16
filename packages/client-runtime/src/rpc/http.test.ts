import { EnvironmentAuthInvalidError } from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { executeEnvironmentHttpRequest } from "./http.ts";

const requestUrl = "http://127.0.0.1:3773/api/auth/session";
const decodeTicket = Schema.decodeUnknownEffect(Schema.Struct({ ticket: Schema.String }));

describe("executeEnvironmentHttpRequest", () => {
  it.effect("returns the response of a request that finishes in time", () =>
    Effect.gen(function* () {
      const result = yield* executeEnvironmentHttpRequest(requestUrl, 1_000, Effect.succeed("ok"));
      assert.equal(result, "ok");
    }),
  );

  it.effect("fails with a timeout error once the limit passes", () =>
    Effect.gen(function* () {
      const fiber = yield* executeEnvironmentHttpRequest(requestUrl, 1_000, Effect.never).pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("999 millis");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 millis");

      const error = yield* Fiber.join(fiber);
      assert.equal(error._tag, "EnvironmentRequestTimeoutError");
      assert.equal(error.message, `Environment endpoint ${requestUrl} timed out after 1000ms.`);
    }),
  );

  it.effect("passes declared environment errors through unchanged", () =>
    Effect.gen(function* () {
      const declared = new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      });
      const error = yield* executeEnvironmentHttpRequest(
        requestUrl,
        1_000,
        Effect.fail(declared),
      ).pipe(Effect.flip);
      assert.strictEqual(error, declared);
    }),
  );

  it.effect("reports a response that fails decoding as an invalid response", () =>
    Effect.gen(function* () {
      const error = yield* executeEnvironmentHttpRequest(requestUrl, 1_000, decodeTicket({})).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "EnvironmentResponseInvalidError");
      assert.include(error.message, requestUrl);
    }),
  );

  it.effect("reports any other failure as a fetch error that keeps the cause", () =>
    Effect.gen(function* () {
      const cause = new TypeError("fetch failed");
      const error = yield* executeEnvironmentHttpRequest(
        requestUrl,
        1_000,
        Effect.fail(cause),
      ).pipe(Effect.flip);
      assert.equal(error._tag, "EnvironmentRequestFetchError");
      if (error._tag === "EnvironmentRequestFetchError") {
        assert.strictEqual(error.cause, cause);
      }
      assert.include(error.message, "TypeError: fetch failed");
    }),
  );
});
