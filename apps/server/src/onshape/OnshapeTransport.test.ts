// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@cadsense/shared/hostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";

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
 * The browser session transport against a fake extension host: a relay on a real local socket that,
 * like `apps/extension-poc/host/relay.ts`, answers only requests that carry its secret.
 *
 * Ways this can fail:
 * - The transport sends a call without the secret, or with another relay's, and the host refuses
 *   every call, so the browser session never works.
 * - The secret travels on the first call only, or only on GETs.
 * - The transport falls back to a direct fetch, which leaves the browser session.
 * - A server started without a relay in its bootstrap still gets a browser session transport.
 * - "No Onshape tab" comes back as a plain failure, so the user is told to check their network.
 * - One call's missing tab fails the next call, which a tab did answer.
 */
describe("browser session relay transport", () => {
  const SECRET = "relay-secret-for-this-test";
  /**
   * A relay on a local socket that records each call it accepts and answers `status` with a JSON
   * body. A call without `SECRET` is refused as the host refuses it, and recorded in `refused`
   * instead. With `slow`, it answers only after `slow.answer` resolves, and completes `slow.asked`
   * when a call arrives, as a tab that takes its time does. While `noTab()` is true, it answers
   * as a host with no Onshape tab open.
   */
  const relay = (
    status: number,
    options?: {
      readonly slow?: { readonly asked: Deferred.Deferred<void>; readonly answer: Promise<void> };
      readonly noTab?: () => boolean;
    },
  ) =>
    Effect.acquireRelease(
      Effect.flatMap(HostProcessPlatform, (platform) =>
        Effect.promise(async () => {
          const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-relay-"));
          const socketPath =
            platform === "win32"
              ? `\\\\.\\pipe\\${NodePath.basename(directory)}`
              : NodePath.join(directory, "relay.sock");
          const calls: Array<{
            method: string;
            url: string;
            headers: NodeHttp.IncomingHttpHeaders;
          }> = [];
          const refused: Array<string | string[] | undefined> = [];
          const server = NodeHttp.createServer((incoming, outgoing) => {
            const secret = incoming.headers["x-cadsense-relay-secret"];
            if (secret !== SECRET) {
              refused.push(secret);
              return outgoing.writeHead(502, { "x-cadsense-relay": "unauthorized" }).end();
            }
            calls.push({
              method: incoming.method ?? "",
              url: new URL(incoming.url ?? "", "http://relay").searchParams.get("url") ?? "",
              headers: incoming.headers,
            });
            if (options?.noTab?.())
              return outgoing.writeHead(503, { "x-cadsense-relay": "no-tab" }).end();
            const slow = options?.slow;
            if (slow) Deferred.doneUnsafe(slow.asked, Effect.void);
            void (slow?.answer ?? Promise.resolve()).then(() => {
              outgoing.writeHead(status, {
                "content-type": "application/json",
                "retry-after": "7",
              });
              outgoing.end(JSON.stringify({ via: "relay" }));
            });
          });
          await new Promise<void>((resolve) => server.listen(socketPath, resolve));
          return { socketPath, calls, refused, server, directory };
        }),
      ),
      ({ server, directory }) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) =>
              server.close(() => {
                NodeFS.rmSync(directory, { recursive: true, force: true });
                resolve();
              }),
            ),
        ),
    );
  /** The transport of a server whose bootstrap envelope named `onshapeSessionRelay`, or none. */
  const browserSessionLayer = (onshapeSessionRelay?: { socket: string; secret: string }) =>
    OnshapeTransport.layerBrowserSessionFromConfig.pipe(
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
  const transport = Effect.map(OnshapeTransport.OnshapeBrowserSessionTransport, Option.getOrThrow);

  it.effect("sends each call to the relay socket with its secret and no signature headers", () =>
    Effect.gen(function* () {
      const { socketPath, calls, refused } = yield* relay(200);
      const { read, exported } = yield* Effect.gen(function* () {
        const relayed = yield* transport;
        return {
          read: yield* relayed.execute({
            ...request,
            headers: { ...request.headers, Authorization: "On key:HmacSHA256:signature" },
          }),
          exported: yield* relayed.execute({ ...request, method: "POST", body: "{}" }),
        };
      }).pipe(Effect.provide(browserSessionLayer({ socket: socketPath, secret: SECRET })));

      assert.deepEqual(read.body, { via: "relay" });
      assert.equal(read.status, 200);
      assert.equal(exported.status, 200);
      assert.deepEqual(refused, []);
      assert.lengthOf(calls, 2);
      assert.equal(calls[0]!.method, "GET");
      assert.equal(calls[0]!.url, request.url);
      assert.equal(calls[0]!.headers.accept, "application/json");
      assert.isUndefined(calls[0]!.headers.authorization);
      assert.equal(calls[1]!.method, "POST");
    }),
  );

  it.effect("gets no answer from a relay whose secret it does not have", () =>
    Effect.gen(function* () {
      const { socketPath, calls, refused } = yield* relay(200);
      const failure = yield* transport.pipe(
        Effect.flatMap((relayed) => relayed.execute(request)),
        Effect.provide(browserSessionLayer({ socket: socketPath, secret: "another" })),
      );

      // The fake host refused it before any tab: a 502 the caller turns into a failed read.
      assert.equal(failure.status, 502);
      assert.deepEqual(refused, ["another"]);
      assert.lengthOf(calls, 0);
    }),
  );

  it.effect("fails a call with no Onshape tab as no-browser-tab, and only that call", () =>
    Effect.gen(function* () {
      let noTab = true;
      const { socketPath } = yield* relay(200, { noTab: () => noTab });
      yield* Effect.gen(function* () {
        const relayed = yield* transport;
        const failure = yield* relayed.execute(request).pipe(Effect.flip);
        assert.equal(failure.reason, "no-browser-tab");
        // The user opened a tab.
        noTab = false;
        assert.equal((yield* relayed.execute(request)).status, 200);
      }).pipe(Effect.provide(browserSessionLayer({ socket: socketPath, secret: SECRET })));
    }),
  );

  it.effect("passes on the tab's status and Retry-After", () =>
    Effect.gen(function* () {
      const { socketPath } = yield* relay(429);
      const response = yield* transport.pipe(
        Effect.flatMap((relayed) => relayed.execute(request)),
        Effect.provide(browserSessionLayer({ socket: socketPath, secret: SECRET })),
      );

      assert.equal(response.status, 429);
      assert.equal(response.retryAfter, "7");
    }),
  );

  it.effect("waits past the direct deadline for a slow tab's sign-in refusal", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const { socketPath } = yield* relay(401, { slow: { asked, answer: answer.promise } });
      yield* Effect.gen(function* () {
        const pending = yield* (yield* transport)
          .execute(request)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(asked);
        // A host log showed a busy tab answering 401 after 17 seconds.
        yield* TestClock.adjust("17 seconds");
        answer.resolve();
        const result = yield* Fiber.join(pending);
        assert.isTrue(result._tag === "Success" && result.success.status === 401);
      }).pipe(Effect.provide(browserSessionLayer({ socket: socketPath, secret: SECRET })));
    }),
  );

  it.effect("times out a tab that has not answered after a minute", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const { socketPath } = yield* relay(200, { slow: { asked, answer: answer.promise } });
      yield* Effect.gen(function* () {
        const pending = yield* (yield* transport)
          .execute(request)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("59 seconds");
        assert.isUndefined(pending.pollUnsafe());
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(pending)).reason, "timeout");
      }).pipe(
        Effect.provide(browserSessionLayer({ socket: socketPath, secret: SECRET })),
        // Lets the relay's server close.
        Effect.ensuring(Effect.sync(() => answer.resolve())),
      );
    }),
  );

  it.effect("has no browser session transport when the bootstrap named no relay", () =>
    Effect.gen(function* () {
      assert.isTrue(Option.isNone(yield* OnshapeTransport.OnshapeBrowserSessionTransport));
    }).pipe(Effect.provide(browserSessionLayer())),
  );
});
