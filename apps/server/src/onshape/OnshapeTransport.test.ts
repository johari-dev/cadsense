import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";
import { fakeRelay } from "./testFixtures/fakeRelay.ts";

const request: OnshapeTransport.OnshapeTransportRequest = {
  method: "GET",
  url: "https://cad.onshape.com/api/v17/documents/a?configuration=Size%3DLarge%3BWidth%3D20%20mm&literal=a+b&token=%2f%2F",
  headers: { Accept: "application/json" },
  responseType: "json",
};
type FetchHandler = (
  ...args: Parameters<typeof globalThis.fetch>
) => ReturnType<typeof globalThis.fetch>;
const layer = (fetch: FetchHandler) =>
  OnshapeTransport.layer.pipe(
    Layer.provide(
      FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, Object.assign(fetch, { preconnect: () => {} })),
        ),
      ),
    ),
  );

describe("bounded Onshape JSON transport", () => {
  it.effect("counts successful and redirect credits separately from failed requests", () => {
    const statuses = [200, 307, 429, 500];
    const metrics: OnshapeTransport.OnshapeApiMetrics = { requests: 0 };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const { responseType: _responseType, ...headRequest } = request;
      for (const _ of statuses.slice()) yield* transport.execute(headRequest);
      assert.equal(metrics.requests, 4);
      assert.equal(metrics.quotaCountedRequests, 2);
      assert.lengthOf(metrics.quotaObservations!, 4);
      assert.equal(metrics.quotaObservations![0]!.header, "x-rate-limit-remaining");
    }).pipe(
      Effect.provideService(OnshapeTransport.OnshapeRequestMetrics, metrics),
      Effect.provide(
        layer(
          async () =>
            new Response(null, {
              status: statuses.shift()!,
              headers: { "x-rate-limit-remaining": "400", authorization: "not-recorded" },
            }),
        ),
      ),
    );
  });
  it.effect(
    "accepts an assembly export above the per-part limit without changing the default limit",
    () => {
      const chunk = new Uint8Array(1024 * 1024);
      const fetch: FetchHandler = async () => {
        let remaining = 129;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (remaining-- > 0) controller.enqueue(chunk);
              else controller.close();
            },
          }),
        );
      };
      return Effect.gen(function* () {
        const transport = yield* OnshapeTransport.OnshapeTransport;
        const failure = yield* transport
          .execute({ ...request, responseType: "binary" })
          .pipe(Effect.flip);
        assert.equal(failure.reason, "too-large");
        const result = yield* transport.execute({
          ...request,
          responseType: "binary",
          bulkExport: true,
        });
        assert.equal(result.bytes?.length, 129 * 1024 * 1024);
      }).pipe(Effect.provide(layer(fetch)));
    },
  );
  it.effect("allows export submission two minutes before aborting without retry", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let aborted = false;
      let calls = 0;
      const fetch: FetchHandler = (_input, init) => {
        calls++;
        Deferred.doneUnsafe(started, Effect.void);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      };
      yield* Effect.gen(function* () {
        const transport = yield* OnshapeTransport.OnshapeTransport;
        const pending = yield* transport
          .execute({ ...request, method: "POST", body: "{}" })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("119 seconds");
        assert.isFalse(aborted);
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(pending))._tag, "OnshapeTransportFailure");
        assert.isTrue(aborted);
        assert.equal(calls, 1);
      }).pipe(Effect.provide(layer(fetch)));
    }),
  );
  it.effect("sends the JSON export body and counts actual HTTP attempts", () => {
    const metrics = { requests: 0 };
    const body = '{"storeInDocument":false,"notifyUser":false}';
    const fetch: FetchHandler = async (_input, init) => {
      assert.equal(init?.method, "POST");
      assert.equal(await new Response(init?.body).text(), body);
      assert.equal(init?.redirect, "manual");
      return new Response('{"id":"export-job"}', { status: 200 });
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      yield* transport.execute({ ...request, method: "POST", body });
      assert.equal(metrics.requests, 1);
    }).pipe(
      Effect.provide(layer(fetch)),
      Effect.provideService(OnshapeTransport.OnshapeRequestMetrics, metrics),
    );
  });
  it.effect(
    "allows binary downloads past the JSON deadline but still cancels at three minutes",
    () => {
      let cancelled = false;
      return Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const fetch: FetchHandler = async () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull() {
                  Deferred.doneUnsafe(started, Effect.void);
                },
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
          );
        yield* Effect.gen(function* () {
          const transport = yield* OnshapeTransport.OnshapeTransport;
          const fiber = yield* transport
            .execute({ ...request, responseType: "binary" })
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(started);
          yield* TestClock.adjust("16 seconds");
          assert.isFalse(cancelled);
          yield* TestClock.adjust("164 seconds");
          assert.equal((yield* Fiber.join(fiber))._tag, "OnshapeTransportFailure");
          assert.isTrue(cancelled);
        }).pipe(Effect.provide(layer(fetch)));
      });
    },
  );
  it.effect("checks cumulative bytes and cancels immediately on a typed reserve failure", () => {
    let reads = 0;
    let cancelled = false;
    let calls = 0;
    const totals: number[] = [];
    const failure = { reason: "disk-space" };
    const fetch: FetchHandler = async () => {
      calls++;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              reads++;
              controller.enqueue(new Uint8Array([1, 2]));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      assert.strictEqual(
        yield* transport
          .execute({
            ...request,
            responseType: "binary",
            beforeChunk: (received) =>
              Effect.suspend(() => {
                totals.push(received);
                return received >= 4 ? Effect.fail(failure) : Effect.void;
              }),
          })
          .pipe(Effect.flip),
        failure,
      );
      assert.deepEqual(totals, [2, 4]);
      assert.equal(reads, 2);
      assert.equal(calls, 1);
      assert.isTrue(cancelled);
    }).pipe(Effect.provide(layer(fetch)));
  });
  it.effect("reports a billed status even when reading its body then fails", () => {
    const statuses: number[] = [];
    const failure = { reason: "disk-space" };
    const fetch: FetchHandler = async () => new Response(new Uint8Array([1, 2]));
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      yield* transport
        .execute({
          ...request,
          responseType: "binary",
          beforeChunk: () => Effect.fail(failure),
          onResponse: (status) => Effect.sync(() => statuses.push(status)),
        })
        .pipe(Effect.flip);
      // Onshape bills the call once it answers 200; the failed download does not undo that.
      assert.deepEqual(statuses, [200]);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("returns bounded binary bytes and a normalized media type without assuming GLB", () => {
    const fetch: FetchHandler = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "Model/GLTF+JSON; charset=utf-8" },
      });
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const response = yield* transport.execute({ ...request, responseType: "binary" });
      assert.deepEqual(response.bytes, new Uint8Array([1, 2, 3]));
      assert.equal(response.contentType, "model/gltf+json");
      assert.isUndefined(response.body);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("exposes redirect location without following it or consuming its body", () => {
    let calls = 0;
    let reads = 0;
    const location = "https://download.onshape.com/asset?token=%2f%2F";
    const fetch: FetchHandler = async (_input, init) => {
      calls++;
      assert.equal(init?.redirect, "manual");
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull() {
              reads++;
            },
          },
          { highWaterMark: 0 },
        ),
        {
          status: 307,
          headers: { location, "content-type": "untrusted response text" },
        },
      );
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const response = yield* transport.execute({ ...request, responseType: "binary" });
      assert.equal(response.status, 307);
      assert.equal(response.location, location);
      assert.isNull(response.contentType);
      assert.isUndefined(response.bytes);
      assert.equal(calls, 1);
      assert.equal(reads, 0);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("cancels a binary body when streamed bytes exceed the transport cap", () => {
    let cancelled = false;
    let chunks = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const fetch: FetchHandler = async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              chunks++;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-length": "1" } },
      );
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      assert.equal(
        (yield* transport.execute({ ...request, responseType: "binary" }).pipe(Effect.flip))._tag,
        "OnshapeTransportFailure",
      );
      assert.equal(chunks, OnshapeTransport.MAX_BINARY_BODY_BYTES / chunk.byteLength + 1);
      assert.isTrue(cancelled);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("cancels a binary stream when the caller interrupts the download", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      let cancelled = false;
      const fetch: FetchHandler = async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.void);
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
        );
      yield* Effect.gen(function* () {
        const transport = yield* OnshapeTransport.OnshapeTransport;
        const pending = yield* transport
          .execute({ ...request, responseType: "binary" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        yield* Fiber.interrupt(pending);
        assert.isTrue(cancelled);
      }).pipe(Effect.provide(layer(fetch)));
    }),
  );

  it.effect("decodes streamed JSON and preserves the encoded query with redirects disabled", () => {
    let calls = 0;
    const fetch: FetchHandler = async (input, init) => {
      calls++;
      assert.equal(String(input), request.url);
      assert.equal(init?.redirect, "manual");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"elements":'));
            controller.enqueue(new TextEncoder().encode("[]}"));
            controller.close();
          },
        }),
      );
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      assert.deepEqual((yield* transport.execute(request)).body, { elements: [] });
      assert.equal(calls, 1);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("rejects malformed JSON and invalid UTF-8 without exposing body contents", () => {
    const bodies = [new TextEncoder().encode("private-secret-not-json"), new Uint8Array([0xff])];
    let calls = 0;
    const fetch: FetchHandler = async () => new Response(bodies[calls++]);
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      for (let index = 0; index < bodies.length; index++) {
        const error = yield* transport.execute(request).pipe(Effect.flip);
        assert.equal(error._tag, "OnshapeTransportFailure");
        assert.notProperty(error, "cause");
        assert.deepEqual(Object.keys(error), ["_tag"]);
      }
      assert.equal(calls, 2);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("caps actual streamed bytes even when content length understates the body", () => {
    let cancelled = false;
    let calls = 0;
    const fetch: FetchHandler = async () => {
      calls++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(OnshapeTransport.MAX_JSON_BODY_BYTES + 1));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-length": "1" } },
      );
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      assert.equal(
        (yield* transport.execute(request).pipe(Effect.flip))._tag,
        "OnshapeTransportFailure",
      );
      assert.isTrue(cancelled);
      assert.equal(calls, 1);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("preserves status-only verification and non-2xx responses without reading JSON", () => {
    let reads = 0;
    let calls = 0;
    const fetch: FetchHandler = async () => {
      calls++;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            pull() {
              reads++;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: calls === 1 ? 200 : 429, headers: { "retry-after": "60" } },
      );
    };
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const verification = yield* transport.execute({
        method: "GET",
        url: request.url,
        headers: request.headers,
      });
      assert.equal(verification.status, 200);
      assert.isUndefined(verification.body);
      const throttled = yield* transport.execute(request);
      assert.equal(throttled.status, 429);
      assert.equal(throttled.retryAfter, "60");
      assert.equal(reads, 0);
    }).pipe(Effect.provide(layer(fetch)));
  });

  it.effect("times out a hanging body and cancels it without retrying", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      let cancelled = false;
      let calls = 0;
      const fetch: FetchHandler = async () => {
        calls++;
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.void);
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
        );
      };
      yield* Effect.gen(function* () {
        const transport = yield* OnshapeTransport.OnshapeTransport;
        const pending = yield* transport.execute(request).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(reading);
        yield* TestClock.adjust("15 seconds");
        assert.equal((yield* Fiber.join(pending))._tag, "OnshapeTransportFailure");
        assert.isTrue(cancelled);
        assert.equal(calls, 1);
      }).pipe(Effect.provide(layer(fetch)));
    }),
  );
});

/**
 * The browser session transport against fake extension hosts (`testFixtures/fakeRelay.ts`): relays
 * on real local sockets that, like `apps/extension-poc/host/relay.ts`, answer only requests that
 * carry their secret.
 *
 * Ways this can fail:
 * - The transport sends a call without the secret, or with another relay's, and the host refuses
 *   every call, so the browser session never works.
 * - The secret travels on the first call only, or only on GETs.
 * - The transport falls back to a direct fetch, which leaves the browser session.
 * - A server started without a relay in its bootstrap claims a browser session.
 * - "No Onshape tab" comes back as a plain failure, so the user is told to check their network.
 * - One call's missing tab fails the next call, which a tab did answer.
 *
 * And with relays that register while the server runs:
 * - A relay registered after startup is never used, or the bootstrap's relay is not simply the
 *   first one.
 * - The older browser is tried first, so a call waits on a browser the user has left.
 * - A host that registers again (a new secret on the same socket) is listed twice, or keeps its
 *   old secret.
 * - The first relay has no tab and the call fails, though a second browser has one.
 * - No relay could hand the call to a tab, and the answer is a network failure, so the user is
 *   told to check their network instead of their browser.
 * - A relay whose host is gone stays listed: every later call tries it first, and the server
 *   still claims a browser session.
 * - A removed relay still gets calls. Removing one that was never there fails.
 * - A relay that refuses the secret is asked again and again.
 * - A tab's own refusal (401, 403) is treated as the relay's, and the call goes to another
 *   browser, signed in as someone else.
 * - The count of changes stands still when a browser registers again, leaves, or is dropped, so
 *   what a caller learned about the old browsers is held against the new ones. Or it moves with
 *   a plain call, and what was learned is forgotten at once.
 *
 * And a call that may have been delivered. A call may move to another relay only when it never
 * left (no connection could be made) or the relay said it handed it to nobody:
 * - A relay takes a call and its reply is lost, on a connection kept from an earlier call. The
 *   transport takes "no new connection was made" for "the call never left", and sends the same
 *   call to the next browser. A POST then runs in two browsers, and the caller sees success.
 * - The same on a new connection: the reply is lost after the relay took the call.
 * - The HTTP client keeps connections and sends a call again by itself when a kept one fails.
 * - A relay whose reply was lost is dropped as if its host had gone, though it still listens.
 *
 * And a call the server stops waiting for. The host tells the tab to stop a call when the
 * call's connection closes (`apps/extension-poc/host/relay.ts`), so the connection must close:
 * - The deadline passes, or the operation is interrupted, and the connection to the relay stays
 *   open. The host never learns, and the tab's fetch runs on.
 * - The same once the answer's status has arrived and its body is on its way: a caller that
 *   stops a download, or whose guard refuses the next piece, leaves the tab downloading.
 *
 * And an operation bound to one browser and one Onshape account (`relays`, `executeOn`):
 * - The list misses a browser the server holds, names one that has gone, or gives two the same
 *   id. Or it shows a user the browser did not report, or an old one after it reported another.
 * - A bound call goes to another relay than the one named: the most recent one, or the next one
 *   when the named browser has no tab for it. An operation then goes on in another browser,
 *   which may be signed in as someone else.
 * - The named relay has gone (its host exited, or took its relay back) and the call fails as
 *   "no browser tab" or as a network failure. The caller cannot tell that the browser it
 *   started in is gone, and tries again elsewhere.
 * - The socket of the named relay now belongs to a host with another id, and the call runs in it.
 * - A relay that is too slow to say who it is gets called gone. The operation ends as if its
 *   browser had closed, though a later call could find it.
 * - A call that must run as one user runs in a browser signed in as another, or as none. Or
 *   that refusal looks like Onshape's own 401 or 403, or like "no tab", and the caller acts on
 *   the wrong thing.
 * - A call that names no user is refused because of who is signed in.
 * - A bound call whose reply was lost is sent again.
 * - Today's `execute` changes: it sends the binding's headers, or no longer goes on to the next
 *   browser when the first has no tab.
 */
describe("browser session relay transport", () => {
  /** The browser session of a server whose bootstrap envelope named `onshapeSessionRelay`, or none. */
  const browserSessionLayer = (onshapeSessionRelay?: { socket: string; secret: string }) =>
    OnshapeTransport.layerBrowserSession.pipe(
      Layer.provide(
        // A direct fetch here would mean the request escaped the relay.
        layer(() => Promise.reject(new Error("the browser session transport fetched directly"))),
      ),
      Layer.provide(
        Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) =>
            ServerConfig.make({ ...config, onshapeSessionRelay }),
          ),
        ).pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-relay-test-" })),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  const session = OnshapeTransport.OnshapeBrowserSession;
  const registration = (relay: { readonly socketPath: string; readonly secret: string }) => ({
    socket: relay.socketPath,
    secret: relay.secret,
  });

  it.effect("sends each call to the relay socket with its secret and no signature headers", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      const { read, exported } = yield* Effect.gen(function* () {
        const relayed = yield* session;
        return {
          read: yield* relayed.execute({
            ...request,
            headers: { ...request.headers, Authorization: "On key:HmacSHA256:signature" },
          }),
          exported: yield* relayed.execute({ ...request, method: "POST", body: "{}" }),
        };
      }).pipe(Effect.provide(browserSessionLayer(registration(relay))));

      assert.deepEqual(read.body, { via: "relay" });
      assert.equal(read.status, 200);
      assert.equal(exported.status, 200);
      assert.deepEqual(relay.refused, []);
      assert.lengthOf(relay.calls, 2);
      assert.equal(relay.calls[0]!.method, "GET");
      assert.equal(relay.calls[0]!.url, request.url);
      assert.equal(relay.calls[0]!.headers.accept, "application/json");
      assert.isUndefined(relay.calls[0]!.headers.authorization);
      assert.equal(relay.calls[1]!.method, "POST");
    }),
  );

  it.effect("drops a relay whose secret it does not have, and asks it once", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        const failure = yield* relayed.execute(request).pipe(Effect.flip);
        // The fake host refused it before any tab, so no relay could take the call.
        assert.equal(failure.reason, "no-browser-tab");
        assert.isFalse(yield* relayed.available);
        yield* relayed.execute(request).pipe(Effect.flip);
      }).pipe(Effect.provide(browserSessionLayer({ socket: relay.socketPath, secret: "another" })));

      assert.deepEqual(relay.refused, ["another"]);
      assert.lengthOf(relay.calls, 0);
    }),
  );

  it.effect("fails a call with no Onshape tab as no-browser-tab, and only that call", () =>
    Effect.gen(function* () {
      let noTab = true;
      const relay = yield* fakeRelay(200, { noTab: () => noTab });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        const failure = yield* relayed.execute(request).pipe(Effect.flip);
        assert.equal(failure.reason, "no-browser-tab");
        // A host with no tab is still a host: the user may open one.
        assert.isTrue(yield* relayed.available);
        noTab = false;
        assert.equal((yield* relayed.execute(request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer(registration(relay))));
    }),
  );

  it.effect("passes on the tab's status and Retry-After", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(429);
      const response = yield* session.pipe(
        Effect.flatMap((relayed) => relayed.execute(request)),
        Effect.provide(browserSessionLayer(registration(relay))),
      );

      assert.equal(response.status, 429);
      assert.equal(response.retryAfter, "7");
    }),
  );

  it.effect("waits past the direct deadline for a slow tab's sign-in refusal", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const relay = yield* fakeRelay(401, { slow: { asked, answer: answer.promise } });
      yield* Effect.gen(function* () {
        const pending = yield* (yield* session)
          .execute(request)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(asked);
        // A host log showed a busy tab answering 401 after 17 seconds.
        yield* TestClock.adjust("17 seconds");
        answer.resolve();
        const result = yield* Fiber.join(pending);
        assert.isTrue(result._tag === "Success" && result.success.status === 401);
      }).pipe(Effect.provide(browserSessionLayer(registration(relay))));
    }),
  );

  it.effect("times out a tab that has not answered after a minute", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const relay = yield* fakeRelay(200, { slow: { asked, answer: answer.promise } });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        const pending = yield* relayed.execute(request).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("59 seconds");
        assert.isUndefined(pending.pollUnsafe());
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(pending)).reason, "timeout");
        // A slow tab is not a missing host.
        assert.isTrue(yield* relayed.available);
      }).pipe(
        Effect.provide(browserSessionLayer(registration(relay))),
        // Lets the relay's server close.
        Effect.ensuring(Effect.sync(() => answer.resolve())),
      );
    }),
  );

  it.effect("has no browser session when the bootstrap named no relay", () =>
    Effect.gen(function* () {
      const relayed = yield* session;
      assert.isFalse(yield* relayed.available);
      assert.equal((yield* relayed.execute(request).pipe(Effect.flip)).reason, "no-browser-tab");
    }).pipe(Effect.provide(browserSessionLayer())),
  );

  it.effect("uses a relay registered while the server runs, the most recent first", () =>
    Effect.gen(function* () {
      const first = yield* fakeRelay(200, { name: "first" });
      const second = yield* fakeRelay(200, { name: "second", secret: "second-secret" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "first" });
        yield* relayed.register(registration(second));
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "second" });
        // The first browser asks again, as its host does on each `open_backend`.
        yield* relayed.register(registration(first));
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "first" });
      }).pipe(Effect.provide(browserSessionLayer(registration(first))));

      assert.lengthOf(first.calls, 2);
      assert.lengthOf(second.calls, 1);
      assert.deepEqual([...first.refused, ...second.refused], []);
    }),
  );

  it.effect("replaces the relay on a socket, with its new secret", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register({ socket: relay.socketPath, secret: "stale" });
        yield* relayed.register(registration(relay));
        assert.equal((yield* relayed.execute(request)).status, 200);
        // One entry, not two: removing it leaves none.
        yield* relayed.remove(relay.socketPath);
        assert.isFalse(yield* relayed.available);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.deepEqual(relay.refused, []);
      assert.lengthOf(relay.calls, 1);
    }),
  );

  it.effect("tries the next relay when the first has no Onshape tab", () =>
    Effect.gen(function* () {
      const withTab = yield* fakeRelay(200, { name: "with-tab" });
      const withoutTab = yield* fakeRelay(200, { name: "without-tab", noTab: () => true });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(withTab));
        yield* relayed.register(registration(withoutTab));
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "with-tab" });
        assert.lengthOf(withoutTab.calls, 1);
        // Both stay: the browser without a tab may open one.
        yield* relayed.remove(withTab.socketPath);
        assert.equal((yield* relayed.execute(request).pipe(Effect.flip)).reason, "no-browser-tab");
      }).pipe(Effect.provide(browserSessionLayer()));
    }),
  );

  it.effect("drops a relay whose socket is gone, and goes on to the next", () =>
    Effect.gen(function* () {
      const alive = yield* fakeRelay(200, { name: "alive" });
      const gone = yield* fakeRelay(200, { name: "gone" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(alive));
        yield* relayed.register(registration(gone));
        yield* gone.close;
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "alive" });
        yield* alive.close;
        assert.equal((yield* relayed.execute(request).pipe(Effect.flip)).reason, "no-browser-tab");
        assert.isFalse(yield* relayed.available);
      }).pipe(Effect.provide(browserSessionLayer()));
    }),
  );

  it.effect("fails a call whose reply was lost, and sends it to no other browser", () =>
    Effect.gen(function* () {
      let loseReply = false;
      const other = yield* fakeRelay(200, { name: "other" });
      const lossy = yield* fakeRelay(200, { name: "lossy", loseReply: () => loseReply });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(other));
        yield* relayed.register(registration(lossy));
        // An earlier call that worked: an HTTP client that keeps connections now holds one.
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "lossy" });
        const changes = yield* relayed.changes;
        loseReply = true;
        for (const method of ["POST", "GET"] as const) {
          const failure = yield* relayed
            .execute({ ...request, method, ...(method === "POST" ? { body: "{}" } : {}) })
            .pipe(Effect.flip);
          assert.equal(failure._tag, "OnshapeTransportFailure");
          assert.isUndefined(failure.reason);
        }
        // The relay took each call once, and still listens: it is not dropped.
        assert.deepEqual(
          lossy.calls.map((call) => call.method),
          ["GET", "POST", "GET"],
        );
        assert.equal(yield* relayed.changes, changes);
        loseReply = false;
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "lossy" });
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.lengthOf(other.calls, 0);
    }),
  );

  it.effect("makes a new connection for each call, so none is sent again on a kept one", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.execute(request);
        yield* relayed.execute({ ...request, method: "POST", body: "{}" });
      }).pipe(Effect.provide(browserSessionLayer(registration(relay))));

      assert.deepEqual(
        relay.calls.map((call) => call.headers.connection),
        ["close", "close"],
      );
    }),
  );

  it.effect("closes the relay connection of a call it stops waiting for, before any answer", () =>
    Effect.gen(function* () {
      const answer = Promise.withResolvers<void>();
      for (const how of ["deadline", "interrupt"] as const) {
        const asked = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const relay = yield* fakeRelay(200, { slow: { asked, answer: answer.promise }, stopped });
        yield* Effect.gen(function* () {
          const pending = yield* (yield* session)
            .execute(request)
            .pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(asked);
          assert.lengthOf(relay.abandoned, 0);
          if (how === "deadline") yield* TestClock.adjust("60 seconds");
          else yield* Fiber.interrupt(pending);
          // The relay saw the connection close, which is when the host stops the tab's call.
          yield* Deferred.await(stopped);
          assert.lengthOf(relay.abandoned, 1);
        }).pipe(Effect.provide(browserSessionLayer(registration(relay))));
      }
      answer.resolve();
    }),
  );

  it.effect("closes the relay connection of a call it stops while the body is on its way", () =>
    Effect.gen(function* () {
      for (const how of ["interrupt", "guard"] as const) {
        const sent = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const relay = yield* fakeRelay(200, {
          partial: { sent },
          stopped,
          body: () => ({ parts: "x".repeat(4096) }),
        });
        yield* Effect.gen(function* () {
          const pending = yield* (yield* session)
            .execute({
              ...request,
              responseType: "binary",
              // The first piece arrives, and the caller's guard is asked about it.
              beforeChunk: () =>
                Deferred.succeed(reading, undefined).pipe(
                  Effect.andThen(how === "guard" ? Effect.fail("no room") : Effect.void),
                ),
            })
            .pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(sent);
          yield* Deferred.await(reading);
          if (how === "interrupt") yield* Fiber.interrupt(pending);
          // The guard's refusal is the caller's own failure. Either way the download stops.
          else assert.isTrue((yield* Fiber.join(pending))._tag === "Failure");
          yield* Deferred.await(stopped);
          assert.lengthOf(relay.abandoned, 1);
        }).pipe(Effect.provide(browserSessionLayer(registration(relay))));
      }
    }),
  );

  it.effect("lists each relay it can reach, with its id and the user its browser reported", () =>
    Effect.gen(function* () {
      let user: string | null = null;
      const older = yield* fakeRelay(200, { name: "older" });
      const newer = yield* fakeRelay(200, { name: "newer", user: () => user });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        assert.deepEqual(yield* relayed.relays, []);
        yield* relayed.register(registration(older));
        yield* relayed.register(registration(newer));
        // The most recent first, as calls try them. Each has its own id.
        assert.deepEqual(yield* relayed.relays, [
          { id: newer.id, userId: null },
          { id: older.id, userId: null },
        ]);
        assert.notEqual(newer.id, older.id);
        // The browser's tab signs in, and then as someone else: asked each time.
        user = "user-a";
        assert.deepEqual((yield* relayed.relays)[0], { id: newer.id, userId: "user-a" });
        user = "user-b";
        assert.deepEqual((yield* relayed.relays)[0], { id: newer.id, userId: "user-b" });
        // A browser that has gone is not listed, and is dropped as a call would drop it.
        yield* newer.close;
        assert.deepEqual(yield* relayed.relays, [{ id: older.id, userId: null }]);
        yield* older.close;
        assert.deepEqual(yield* relayed.relays, []);
        assert.isFalse(yield* relayed.available);
      }).pipe(Effect.provide(browserSessionLayer()));
      // Asking who a relay is makes no call in its browser.
      assert.deepEqual([...older.calls, ...newer.calls], []);
    }),
  );

  it.effect("sends a bound call to the named relay only, also when it has no tab", () =>
    Effect.gen(function* () {
      let noTab = false;
      const bound = yield* fakeRelay(200, { name: "bound", noTab: () => noTab });
      const other = yield* fakeRelay(200, { name: "other" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(bound));
        // The other browser registered last, so an unbound call would go to it.
        yield* relayed.register(registration(other));
        const target = { relayId: bound.id };
        // Without a look at the list first: the session finds out who its relays are.
        assert.deepEqual((yield* relayed.executeOn(target, request)).body, { via: "bound" });
        assert.equal(bound.calls[0]!.headers["x-cadsense-relay-id"], bound.id);
        // The bound browser's tab closes. The call does not go on to the other browser.
        noTab = true;
        const failure = yield* relayed.executeOn(target, request).pipe(Effect.flip);
        assert.isTrue(failure._tag === "OnshapeTransportFailure");
        assert.equal(
          failure._tag === "OnshapeTransportFailure" && failure.reason,
          "no-browser-tab",
        );
        // A tab's own refusal is the answer, as for an unbound call.
        noTab = false;
        assert.equal((yield* relayed.executeOn(target, request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.lengthOf(other.calls, 0);
      assert.deepEqual([...bound.misdirected, ...other.misdirected], []);
    }),
  );

  it.effect("fails a bound call as 'the browser went away' when its relay has gone", () =>
    Effect.gen(function* () {
      const other = yield* fakeRelay(200, { name: "other" });
      const exited = yield* fakeRelay(200, { name: "exited" });
      const removed = yield* fakeRelay(200, { name: "removed" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        for (const relay of [other, exited, removed]) yield* relayed.register(registration(relay));
        for (const relay of [exited, removed])
          assert.equal((yield* relayed.executeOn({ relayId: relay.id }, request)).status, 200);

        // One host exits in the middle of the operation, and one takes its relay back.
        yield* exited.close;
        yield* relayed.remove(removed.socketPath);
        for (const relayId of [exited.id, removed.id, "a-relay-that-never-was"]) {
          const failure = yield* relayed.executeOn({ relayId }, request).pipe(Effect.flip);
          assert.equal(failure._tag, "OnshapeRelayGone");
          assert.equal(failure.message, "The browser that started this went away.");
          assert.equal(failure._tag === "OnshapeRelayGone" && failure.relayId, relayId);
        }
        // The same answer for each later call of the operation.
        assert.equal(
          (yield* relayed.executeOn({ relayId: exited.id }, request).pipe(Effect.flip))._tag,
          "OnshapeRelayGone",
        );
      }).pipe(Effect.provide(browserSessionLayer()));

      // The operation went on in no other browser.
      assert.lengthOf(other.calls, 0);
      assert.lengthOf(removed.calls, 1);
    }),
  );

  it.effect("does not call a relay gone when it was only too slow to say who it is", () =>
    Effect.gen(function* () {
      let unclear = true;
      const relay = yield* fakeRelay(200, { statusUnclear: () => unclear });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(relay));
        const failure = yield* relayed.executeOn({ relayId: relay.id }, request).pipe(Effect.flip);
        assert.equal(failure._tag, "OnshapeRelayUnanswered");
        assert.equal(failure.message, "The browser that started this did not answer in time.");
        // It is still held, so a later call finds it once it answers.
        unclear = false;
        assert.equal((yield* relayed.executeOn({ relayId: relay.id }, request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer()));
      assert.lengthOf(relay.calls, 1);
    }),
  );

  it.effect("refuses to run a bound call in a host that answers under another id", () =>
    Effect.gen(function* () {
      let answersAs: string | undefined;
      const relay = yield* fakeRelay(200, { id: () => answersAs });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(relay));
        assert.deepEqual(yield* relayed.relays, [{ id: relay.id, userId: null }]);
        // Another host process now answers on that socket.
        answersAs = "another-host";
        const failure = yield* relayed.executeOn({ relayId: relay.id }, request).pipe(Effect.flip);
        assert.equal(failure._tag, "OnshapeRelayGone");
        // The host that is there can be named, and takes its own calls.
        assert.equal((yield* relayed.executeOn({ relayId: "another-host" }, request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.deepEqual(relay.misdirected, [relay.id]);
      assert.lengthOf(relay.calls, 1);
    }),
  );

  it.effect("runs a call that names a user only in a browser signed in as that user", () =>
    Effect.gen(function* () {
      let user: string | null = "user-a";
      const relay = yield* fakeRelay((call) => (call.url.includes("refused") ? 403 : 200), {
        user: () => user,
      });
      const other = yield* fakeRelay(200, { name: "other", user: () => "user-b" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(other));
        yield* relayed.register(registration(relay));
        const asA = { relayId: relay.id, userId: "user-a" };
        assert.equal((yield* relayed.executeOn(asA, request)).status, 200);
        assert.equal(relay.calls[0]!.headers["x-cadsense-onshape-user"], "user-a");

        // The browser signs in as someone else, and then out.
        for (const now of ["user-b", null]) {
          user = now;
          const failure = yield* relayed.executeOn(asA, request).pipe(Effect.flip);
          assert.equal(failure._tag, "OnshapeRelayWrongUser");
          assert.deepEqual(
            failure._tag === "OnshapeRelayWrongUser" && [failure.relayId, failure.userId],
            [relay.id, "user-a"],
          );
        }
        // Onshape's own refusal is an answer with a status, not that failure.
        user = "user-a";
        const refused = yield* relayed.executeOn(asA, {
          ...request,
          url: `${request.url}&refused`,
        });
        assert.equal(refused.status, 403);
        // A call bound to the relay alone runs whoever is signed in.
        user = null;
        assert.equal((yield* relayed.executeOn({ relayId: relay.id }, request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.deepEqual(relay.wrongUser, ["user-a", "user-a"]);
      assert.lengthOf(relay.calls, 3);
      // The other browser is signed in as user-b all along, and never got a call.
      assert.lengthOf(other.calls, 0);
    }),
  );

  it.effect("fails a bound call whose reply was lost, and sends it once", () =>
    Effect.gen(function* () {
      let loseReply = false;
      const relay = yield* fakeRelay(200, { loseReply: () => loseReply });
      const other = yield* fakeRelay(200, { name: "other" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(other));
        yield* relayed.register(registration(relay));
        const target = { relayId: relay.id };
        yield* relayed.executeOn(target, request);
        loseReply = true;
        const failure = yield* relayed
          .executeOn(target, { ...request, method: "POST", body: "{}" })
          .pipe(Effect.flip);
        // The call may have run: not "gone", and the relay is still held for the next call.
        assert.equal(failure._tag, "OnshapeTransportFailure");
        loseReply = false;
        assert.equal((yield* relayed.executeOn(target, request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.deepEqual(
        relay.calls.map((call) => call.method),
        ["GET", "POST", "GET"],
      );
      assert.lengthOf(other.calls, 0);
    }),
  );

  it.effect("sends no binding with an unbound call, which still goes on past a missing tab", () =>
    Effect.gen(function* () {
      const withTab = yield* fakeRelay(200, { name: "with-tab", user: () => "user-a" });
      const withoutTab = yield* fakeRelay(200, { name: "without-tab", noTab: () => true });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(withTab));
        yield* relayed.register(registration(withoutTab));
        assert.deepEqual((yield* relayed.execute(request)).body, { via: "with-tab" });
      }).pipe(Effect.provide(browserSessionLayer()));

      for (const call of [...withTab.calls, ...withoutTab.calls]) {
        assert.isUndefined(call.headers["x-cadsense-relay-id"]);
        assert.isUndefined(call.headers["x-cadsense-onshape-user"]);
      }
    }),
  );

  it.effect("counts a change for each offer, removal and dropped relay, and none for a call", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      const gone = yield* fakeRelay(200);
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        const counts = [yield* relayed.changes];
        yield* relayed.register(registration(relay));
        counts.push(yield* relayed.changes);
        yield* relayed.execute(request);
        counts.push(yield* relayed.changes);
        // The same host offers its relay again, as it does at each `open_backend`.
        yield* relayed.register(registration(relay));
        counts.push(yield* relayed.changes);
        yield* relayed.register(registration(gone));
        yield* gone.close;
        yield* relayed.execute(request);
        counts.push(yield* relayed.changes);
        yield* relayed.remove(relay.socketPath);
        counts.push(yield* relayed.changes);

        assert.deepEqual(counts, [0, 1, 1, 2, 4, 5]);
      }).pipe(Effect.provide(browserSessionLayer()));
    }),
  );

  it.effect("sends nothing to a removed relay, and removes a missing one quietly", () =>
    Effect.gen(function* () {
      const relay = yield* fakeRelay(200);
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.remove("/no/such/socket");
        assert.isTrue(yield* relayed.available);
        yield* relayed.remove(relay.socketPath);
        assert.isFalse(yield* relayed.available);
        yield* relayed.execute(request).pipe(Effect.flip);
      }).pipe(Effect.provide(browserSessionLayer(registration(relay))));

      assert.lengthOf(relay.calls, 0);
    }),
  );

  it.effect("keeps a tab's own refusal as the answer, without asking another browser", () =>
    Effect.gen(function* () {
      const other = yield* fakeRelay(200, { name: "other" });
      const signedOut = yield* fakeRelay(401, { name: "signed-out" });
      yield* Effect.gen(function* () {
        const relayed = yield* session;
        yield* relayed.register(registration(other));
        yield* relayed.register(registration(signedOut));
        assert.equal((yield* relayed.execute(request)).status, 401);
      }).pipe(Effect.provide(browserSessionLayer()));

      assert.lengthOf(other.calls, 0);
    }),
  );
});
