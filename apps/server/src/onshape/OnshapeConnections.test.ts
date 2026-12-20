import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { BROWSER_SESSION_ONSHAPE_CONNECTION_ID, OnshapeConnectionId } from "@cadsense/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import * as OnshapeConnections from "./OnshapeConnections.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const OLD_ACCESS_KEY = "old-access-key";
const OLD_SECRET_KEY = "old-secret-key";
const NEW_ACCESS_KEY = "new-access-key";
const NEW_SECRET_KEY = "new-secret-key";
class ReserveFailure extends Schema.TaggedErrorClass<ReserveFailure>()("ReserveFailure", {}) {}

interface HarnessState {
  readonly requests: Array<Omit<OnshapeTransport.OnshapeTransportRequest, "beforeChunk">>;
  readonly responses: Array<OnshapeTransport.OnshapeTransportResponse>;
  /** Requests sent through the browser session relay, which answers `relayStatus`. */
  readonly relayRequests: Array<Omit<OnshapeTransport.OnshapeTransportRequest, "beforeChunk">>;
  relayStatus: number;
  readonly secrets: Map<string, Uint8Array>;
  status: number;
  retryAfter: string | null;
  failTransport: boolean;
  failTransportReason?: "too-large" | "timeout";
  failRead: boolean;
  verificationStarted: Deferred.Deferred<void> | null;
  verificationRelease: Deferred.Deferred<void> | null;
  failCreateAfterWrite: boolean;
  blockCreateAfterWrite: boolean;
  createWritten: Deferred.Deferred<void> | null;
  failRemove: boolean;
  blockRemove: boolean;
  removeStarted: Deferred.Deferred<void> | null;
}

const makeHarness = <E, R>(
  persistence: Layer.Layer<SqlClient.SqlClient, E, R>,
  sharedState?: HarnessState,
  /** Whether the server has a browser session relay, as the browser extension's server does. */
  relay = false,
) => {
  const state: HarnessState = sharedState ?? {
    requests: [],
    responses: [],
    relayRequests: [],
    relayStatus: 200,
    secrets: new Map(),
    status: 200,
    retryAfter: null,
    failTransport: false,
    failRead: false,
    verificationStarted: null,
    verificationRelease: null,
    failCreateAfterWrite: false,
    blockCreateAfterWrite: false,
    createWritten: null,
    failRemove: false,
    blockRemove: false,
    removeStarted: null,
  };
  const secretFailure = (operation: "persist" | "remove") =>
    operation === "persist"
      ? new ServerSecretStore.SecretStorePersistError({
          resource: "Onshape credential",
          cause: new Error("test persistence failure"),
        })
      : new ServerSecretStore.SecretStoreRemoveError({
          resource: "Onshape credential",
          cause: new Error("test removal failure"),
        });
  const secretStoreLayer = Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: (name) =>
        state.failRead
          ? Effect.fail(
              new ServerSecretStore.SecretStoreReadError({
                resource: "secret",
                cause: new Error(OLD_SECRET_KEY),
              }),
            )
          : Effect.sync(() => {
              const value = state.secrets.get(name);
              return value === undefined ? Option.none() : Option.some(Uint8Array.from(value));
            }),
      set: (name, value) =>
        Effect.sync(() => {
          state.secrets.set(name, Uint8Array.from(value));
        }),
      create: (name, value) =>
        state.secrets.has(name)
          ? Effect.fail(secretFailure("persist"))
          : Effect.sync(() => state.secrets.set(name, Uint8Array.from(value))).pipe(
              Effect.andThen(
                state.createWritten === null
                  ? Effect.void
                  : Deferred.succeed(state.createWritten, undefined),
              ),
              Effect.andThen(
                state.blockCreateAfterWrite
                  ? Effect.never
                  : state.failCreateAfterWrite
                    ? Effect.fail(secretFailure("persist"))
                    : Effect.void,
              ),
            ),
      getOrCreateRandom: () => Effect.die("not used by Onshape connections"),
      remove: (name) => {
        if (state.blockRemove) {
          return (
            state.removeStarted === null
              ? Effect.void
              : Deferred.succeed(state.removeStarted, undefined)
          ).pipe(Effect.andThen(Effect.never));
        }
        return state.failRemove
          ? Effect.fail(secretFailure("remove"))
          : Effect.sync(() => {
              state.secrets.delete(name);
            });
      },
    }),
  );
  const transportLayer = Layer.succeed(
    OnshapeTransport.OnshapeTransport,
    OnshapeTransport.OnshapeTransport.of({
      execute: (request) =>
        Effect.sync(() => {
          const { beforeChunk: _guard, ...recorded } = request;
          state.requests.push(recorded);
        }).pipe(
          Effect.andThen(
            state.verificationStarted === null
              ? Effect.void
              : Deferred.succeed(state.verificationStarted, undefined),
          ),
          Effect.andThen(
            state.verificationRelease === null
              ? Effect.void
              : Deferred.await(state.verificationRelease),
          ),
          Effect.andThen(
            state.failTransport
              ? Effect.fail(
                  new OnshapeTransport.OnshapeTransportFailure({
                    ...(state.failTransportReason ? { reason: state.failTransportReason } : {}),
                  }),
                )
              : Effect.succeed(
                  state.responses.shift() ?? {
                    status: state.status,
                    retryAfter: state.retryAfter,
                    ...(request.responseType === "json" ? { body: { elements: [] } } : {}),
                    ...(request.responseType === "binary"
                      ? { bytes: new Uint8Array([1, 2, 3]), contentType: "model/gltf-binary" }
                      : {}),
                  },
                ),
          ),
          Effect.tap((response) => request.onResponse?.(response.status) ?? Effect.void),
          Effect.tap((response) =>
            response.bytes && request.beforeChunk
              ? request.beforeChunk(response.bytes.length)
              : Effect.void,
          ),
        ),
    }),
  );
  // A browser session that holds one relay for the whole test, or none. Relays that come and go
  // are in `OnshapeRoute.test.ts`, on real sockets.
  const relayLayer = Layer.succeed(
    OnshapeTransport.OnshapeBrowserSession,
    OnshapeTransport.OnshapeBrowserSession.of({
      available: Effect.succeed(relay),
      changes: Effect.succeed(0),
      register: () => Effect.void,
      remove: () => Effect.void,
      // `OnshapeConnections` binds no operation to a browser yet, so these two are never run.
      relays: Effect.succeed([]),
      executeOn: ({ relayId }) => Effect.fail(new OnshapeTransport.OnshapeRelayGone({ relayId })),
      execute: (request) =>
        Effect.sync(() => {
          const { beforeChunk: _guard, ...recorded } = request;
          state.relayRequests.push(recorded);
        }).pipe(
          Effect.andThen(request.onResponse?.(state.relayStatus) ?? Effect.void),
          Effect.as({
            status: state.relayStatus,
            retryAfter: null,
            ...(request.responseType === "json" ? { body: { via: "relay" } } : {}),
            ...(request.responseType === "binary"
              ? { bytes: new Uint8Array([9]), contentType: "model/gltf-binary" }
              : {}),
          }),
        ),
    }),
  );
  const dependencies = Layer.mergeAll(
    persistence,
    secretStoreLayer,
    transportLayer,
    relayLayer,
    OnshapeRequestSigner.layer,
  );
  return {
    state,
    layer: Layer.mergeAll(dependencies, OnshapeConnections.layer.pipe(Layer.provide(dependencies))),
  };
};

const makeMemoryHarness = () => makeHarness(SqlitePersistenceMemory);

const createInput = {
  name: "Team CAD",
  host: "cad.onshape.com",
  accessKeyId: OLD_ACCESS_KEY,
  secretKey: OLD_SECRET_KEY,
} as const;

describe("Onshape request signing", () => {
  it("matches a fixed HMAC-SHA256 vector", () => {
    const headers = OnshapeRequestSigner.signOnshapeRequest({
      accessKeyId: "access-key",
      secretKey: "secret-key",
      method: "GET",
      nonce: "0123456789abcdef0123456789abcdef",
      date: "Thu, 03 Sep 2026 17:00:00 GMT",
      contentType: "application/json",
      path: "/api/v10/documents",
      query: "limit=1",
    });

    assert.equal(
      headers.Authorization,
      "On access-key:HmacSHA256:0rGek66mB4mNL7OiGxORDh+iWidOnhHYc2mCKam3jBE=",
    );
    assert.equal(headers["On-Nonce"], "0123456789abcdef0123456789abcdef");
    assert.equal(headers.Date, "Thu, 03 Sep 2026 17:00:00 GMT");
    assert.equal(headers["Content-Type"], "application/json");
  });

  it.effect("sends once with redirects disabled and no retry", () => {
    let calls = 0;
    let redirect: string | undefined;
    const fetch = ((_input, init) => {
      calls += 1;
      redirect = init?.redirect;
      return Promise.resolve(new Response(undefined, { status: 302 }));
    }) as typeof globalThis.fetch;
    const fetchLayer = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const response = yield* transport.execute({
        method: "GET",
        url: "https://cad.onshape.com/api/v17/documents?limit=1",
        headers: { Accept: "application/json" },
      });

      assert.equal(response.status, 302);
      assert.equal(calls, 1);
      assert.equal(redirect, "manual");
    }).pipe(Effect.provide(OnshapeTransport.layer.pipe(Layer.provide(fetchLayer))));
  });

  it.effect("times out and aborts one hanging fetch without retrying", () => {
    let calls = 0;
    let aborted = false;
    const fetch = ((_input, init) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) {
          reject(new Error("fetch did not receive an abort signal"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    }) as typeof globalThis.fetch;
    const fetchLayer = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return Effect.gen(function* () {
      const transport = yield* OnshapeTransport.OnshapeTransport;
      const failure = yield* transport
        .execute({
          method: "GET",
          url: "https://cad.onshape.com/api/v17/documents?limit=1",
          headers: { Accept: "application/json" },
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(failure);

      assert.equal(error._tag, "OnshapeTransportFailure");
      assert.equal(calls, 1);
      assert.isTrue(aborted);
    }).pipe(Effect.provide(OnshapeTransport.layer.pipe(Layer.provide(fetchLayer))));
  });
});

it.layer(NodeServices.layer)("OnshapeConnections", (it) => {
  it.effect("normalizes a bare Onshape host and verifies with exactly one request", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);

      assert.equal(saved.host, "https://cad.onshape.com");
      assert.equal(harness.state.requests.length, 1);
      assert.equal(
        harness.state.requests[0]?.url,
        "https://cad.onshape.com/api/v17/documents?limit=1",
      );
      assert.equal(harness.state.requests[0]?.method, "GET");
      assert.equal(harness.state.requests[0]?.headers.Accept, "application/json");
      assert.equal(harness.state.requests[0]?.headers["Content-Type"], "application/json");
      assert.match(harness.state.requests[0]?.headers.Authorization ?? "", /^On /);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("publishes a strictly newer revision for every saved connection change", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const renamed = yield* connections.rename({
        connectionId: saved.connectionId,
        name: "Renamed CAD",
      });
      const replaced = yield* connections.replaceCredentials({
        connectionId: saved.connectionId,
        host: "cad.onshape.com",
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
      });
      const listed = yield* connections.list();

      assert.isTrue(saved.updatedAt < renamed.updatedAt);
      assert.isTrue(renamed.updatedAt < replaced.updatedAt);
      assert.equal(listed.connections[0]?.updatedAt, replaced.updatedAt);
      assert.equal(listed.catalogUpdatedAt, replaced.updatedAt);
      assert.equal(harness.state.requests.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lists a consistent snapshot while connection verification is still pending", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const verificationStarted = yield* Deferred.make<void>();
      const verificationRelease = yield* Deferred.make<void>();
      harness.state.verificationStarted = verificationStarted;
      harness.state.verificationRelease = verificationRelease;
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const before = yield* connections.list();
      const creating = yield* connections.create(createInput).pipe(Effect.forkChild);
      yield* Deferred.await(verificationStarted);

      const whileVerifying = yield* connections.list();
      assert.deepEqual(whileVerifying, before);

      yield* Deferred.succeed(verificationRelease, undefined);
      const saved = yield* Fiber.join(creating);
      const after = yield* connections.list();
      assert.equal(after.connections[0]?.connectionId, saved.connectionId);
      assert.equal(after.catalogUpdatedAt, saved.updatedAt);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rejects arbitrary, local, and port-qualified hosts without a request", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      for (const host of [
        "https://example.com",
        "https://localhost",
        "https://127.0.0.1",
        "https://cad.onshape.com:8443",
        "https://cad.onshape.com/api",
        "https://user:pass@cad.onshape.com",
      ]) {
        const error = yield* Effect.flip(connections.create({ ...createInput, host }));
        assert.equal(error._tag, "OnshapeInvalidHostError");
      }
      assert.equal(harness.state.requests.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("maps quota responses without exposing either credential", () => {
    const harness = makeMemoryHarness();
    harness.state.status = 429;
    harness.state.retryAfter = "17";
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const error = yield* Effect.flip(connections.create(createInput));
      const serialized = String(error);

      assert.equal(error._tag, "OnshapeRateLimitError");
      if (error._tag === "OnshapeRateLimitError") assert.equal(error.retryAfterSeconds, 17);
      assert.notInclude(serialized, OLD_ACCESS_KEY);
      assert.notInclude(serialized, OLD_SECRET_KEY);
      assert.equal(harness.state.requests.length, 1);
      assert.equal(harness.state.secrets.size, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("honors an upstream Retry-After without sending another request", () => {
    const harness = makeMemoryHarness();
    harness.state.status = 429;
    harness.state.retryAfter = "450";
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const first = yield* Effect.flip(connections.create(createInput));
      harness.state.status = 200;
      const second = yield* Effect.flip(connections.create({ ...createInput, name: "Second CAD" }));

      assert.equal(first._tag, "OnshapeRateLimitError");
      assert.equal(second._tag, "OnshapeRateLimitError");
      if (second._tag === "OnshapeRateLimitError") {
        assert.equal(second.retryAfterSeconds, 450);
      }
      assert.equal(harness.state.requests.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("maps authentication, annual-quota, server, and network failures safely", () =>
    Effect.gen(function* () {
      for (const [status, tag] of [
        [401, "OnshapeInvalidCredentialsError"],
        [403, "OnshapeInsufficientPermissionsError"],
        [402, "OnshapeAnnualQuotaExceededError"],
        [307, "OnshapeRedirectError"],
        [500, "OnshapeNetworkError"],
      ] as const) {
        const harness = makeMemoryHarness();
        harness.state.status = status;
        const error = yield* Effect.gen(function* () {
          const connections = yield* OnshapeConnections.OnshapeConnections;
          return yield* Effect.flip(connections.create(createInput));
        }).pipe(Effect.provide(harness.layer));
        assert.equal(error._tag, tag);
        assert.equal(harness.state.requests.length, 1);
        assert.notInclude(String(error), OLD_ACCESS_KEY);
        assert.notInclude(String(error), OLD_SECRET_KEY);
      }

      const harness = makeMemoryHarness();
      harness.state.failTransport = true;
      const networkError = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        return yield* Effect.flip(connections.create(createInput));
      }).pipe(Effect.provide(harness.layer));
      assert.equal(networkError._tag, "OnshapeNetworkError");
      assert.equal(harness.state.requests.length, 1);
    }),
  );

  it.effect("preserves size and timeout failures instead of reporting a network outage", () =>
    Effect.gen(function* () {
      for (const reason of ["too-large", "timeout"] as const) {
        const harness = makeMemoryHarness();
        harness.state.failTransport = true;
        harness.state.failTransportReason = reason;
        const error = yield* Effect.gen(function* () {
          const connections = yield* OnshapeConnections.OnshapeConnections;
          return yield* connections.create(createInput).pipe(Effect.flip);
        }).pipe(Effect.provide(harness.layer));
        assert.equal(error._tag, "OnshapeResponseError");
        assert.equal("reason" in error ? error.reason : null, reason);
        assert.equal(harness.state.requests.length, 1);
      }
    }),
  );

  it.effect("does not verify a duplicate local name", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      yield* connections.create(createInput);
      const error = yield* Effect.flip(connections.create({ ...createInput, name: "team cad" }));

      assert.equal(error._tag, "OnshapeConnectionConflictError");
      assert.equal(harness.state.requests.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("verifies every admitted save, including identical credentials", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      yield* connections.create(createInput);
      yield* connections.create({ ...createInput, name: "Practice CAD" });

      assert.equal(harness.state.requests.length, 2);
      assert.equal(harness.state.secrets.size, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("throttles verification attempts on the server after five requests per minute", () => {
    const harness = makeMemoryHarness();
    harness.state.status = 401;
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const error = yield* Effect.flip(connections.create(createInput));
        assert.equal(error._tag, "OnshapeInvalidCredentialsError");
      }
      const throttled = yield* Effect.flip(connections.create(createInput));

      assert.equal(throttled._tag, "OnshapeVerificationThrottledError");
      if (throttled._tag === "OnshapeVerificationThrottledError") {
        assert.equal(throttled.retryAfterSeconds, 60);
      }
      assert.equal(harness.state.requests.length, 5);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps the previous credential when replacement verification fails", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const oldSecretEntry = Array.from(harness.state.secrets.entries())[0];
      assert.isDefined(oldSecretEntry);
      harness.state.status = 401;

      const error = yield* Effect.flip(
        connections.replaceCredentials({
          connectionId: saved.connectionId,
          host: "cad.onshape.com",
          accessKeyId: NEW_ACCESS_KEY,
          secretKey: NEW_SECRET_KEY,
        }),
      );
      const entries = Array.from(harness.state.secrets.entries());

      assert.equal(error._tag, "OnshapeInvalidCredentialsError");
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.[0], oldSecretEntry?.[0]);
      const stored = new TextDecoder().decode(entries[0]?.[1]);
      assert.include(stored, OLD_ACCESS_KEY);
      assert.include(stored, OLD_SECRET_KEY);
      assert.notInclude(stored, NEW_ACCESS_KEY);
      assert.notInclude(stored, NEW_SECRET_KEY);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("replaces corrupt credentials and removes missing credentials", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const oldSecretName = Array.from(harness.state.secrets.keys())[0];
      assert.isDefined(oldSecretName);
      harness.state.secrets.set(oldSecretName!, new TextEncoder().encode("not-json"));

      yield* connections.replaceCredentials({
        connectionId: saved.connectionId,
        host: "cad.onshape.com",
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
      });
      harness.state.secrets.clear();
      yield* connections.remove({ connectionId: saved.connectionId });
      const listed = yield* connections.list();

      assert.equal(listed.connections.length, 0);
      assert.equal(harness.state.requests.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removes a failed replacement candidate when the metadata swap fails", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const sql = yield* SqlClient.SqlClient;
      const saved = yield* connections.create(createInput);
      const oldSecretEntry = Array.from(harness.state.secrets.entries())[0];
      yield* sql`
        CREATE TRIGGER reject_onshape_connection_update
        BEFORE UPDATE ON onshape_connections
        BEGIN SELECT RAISE(FAIL, 'test failure'); END
      `;

      const error = yield* Effect.flip(
        connections.replaceCredentials({
          connectionId: saved.connectionId,
          host: "cad.onshape.com",
          accessKeyId: NEW_ACCESS_KEY,
          secretKey: NEW_SECRET_KEY,
        }),
      );
      const entries = Array.from(harness.state.secrets.entries());

      assert.equal(error._tag, "OnshapeConnectionPersistenceError");
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.[0], oldSecretEntry?.[0]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removes a newly written secret when metadata creation fails", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER reject_onshape_connection_insert
        BEFORE INSERT ON onshape_connections
        BEGIN SELECT RAISE(FAIL, 'test failure'); END
      `;

      const error = yield* Effect.flip(connections.create(createInput));

      assert.equal(error._tag, "OnshapeConnectionPersistenceError");
      assert.equal(harness.state.requests.length, 1);
      assert.equal(harness.state.secrets.size, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cleans up a credential immediately when creation is interrupted", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const written = yield* Deferred.make<void>();
      harness.state.blockCreateAfterWrite = true;
      harness.state.createWritten = written;
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const fiber = yield* connections.create(createInput).pipe(Effect.forkChild);
      yield* Deferred.await(written);
      yield* Fiber.interrupt(fiber);
      const sql = yield* SqlClient.SqlClient;
      const tracked = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM onshape_credential_blobs
      `;

      assert.equal(harness.state.secrets.size, 0);
      assert.equal(tracked[0]?.count, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removes metadata and tracks cleanup when secret removal fails", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      harness.state.failRemove = true;

      yield* connections.remove({ connectionId: saved.connectionId });
      const listed = yield* connections.list();
      const sql = yield* SqlClient.SqlClient;
      const tracked = yield* sql<{ readonly state: string }>`
        SELECT state FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;

      assert.equal(listed.connections.length, 0);
      assert.equal(harness.state.secrets.size, 1);
      assert.deepEqual(
        tracked.map((row) => row.state),
        ["cleanup_pending"],
      );

      harness.state.failRemove = false;
      yield* TestClock.adjust("30 seconds");
      yield* Effect.yieldNow;
      const afterRetry = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;
      assert.equal(harness.state.secrets.size, 0);
      assert.equal(afterRetry[0]?.count, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps metadata and credentials when the removal transaction fails", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const sql = yield* SqlClient.SqlClient;
      const saved = yield* connections.create(createInput);
      yield* sql`
        CREATE TRIGGER reject_onshape_connection_delete
        BEFORE DELETE ON onshape_connections
        BEGIN SELECT RAISE(FAIL, 'test failure'); END
      `;

      const error = yield* Effect.flip(connections.remove({ connectionId: saved.connectionId }));
      const listed = yield* connections.list();

      assert.equal(error._tag, "OnshapeConnectionPersistenceError");
      assert.equal(listed.connections.length, 1);
      assert.equal(listed.connections[0]?.connectionId, saved.connectionId);
      assert.equal(harness.state.secrets.size, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("retains cleanup work when removal is interrupted after metadata commits", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const removeStarted = yield* Deferred.make<void>();
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const sql = yield* SqlClient.SqlClient;
      const saved = yield* connections.create(createInput);
      harness.state.blockRemove = true;
      harness.state.removeStarted = removeStarted;

      const fiber = yield* connections
        .remove({ connectionId: saved.connectionId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(removeStarted);
      yield* Fiber.interrupt(fiber);
      const listed = yield* connections.list();
      const tracked = yield* sql<{ readonly state: string }>`
        SELECT state FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;

      assert.equal(listed.connections.length, 0);
      assert.equal(harness.state.secrets.size, 1);
      assert.deepEqual(
        tracked.map((row) => row.state),
        ["cleanup_pending"],
      );

      harness.state.blockRemove = false;
      yield* TestClock.adjust("30 seconds");
      yield* Effect.yieldNow;
      const afterRetry = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;
      assert.equal(harness.state.secrets.size, 0);
      assert.equal(afterRetry[0]?.count, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("tracks failed superseded cleanup and removal deletes every revision", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const sql = yield* SqlClient.SqlClient;
      const saved = yield* connections.create(createInput);
      harness.state.failRemove = true;

      yield* connections.replaceCredentials({
        connectionId: saved.connectionId,
        host: "cad.onshape.com",
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
      });
      const trackedBefore = yield* sql<{ readonly state: string }>`
        SELECT state FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;
      assert.equal(harness.state.secrets.size, 2);
      assert.deepEqual(trackedBefore.map((row) => row.state).toSorted(), [
        "active",
        "cleanup_pending",
      ]);

      harness.state.failRemove = false;
      yield* connections.remove({ connectionId: saved.connectionId });
      const trackedAfter = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM onshape_credential_blobs
        WHERE connection_id = ${saved.connectionId}
      `;
      assert.equal(harness.state.secrets.size, 0);
      assert.equal(trackedAfter[0]?.count, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("sweeps a tracked partial secret creation after restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      const persistence = makeSqlitePersistenceLive(dbPath);
      const first = makeHarness(persistence);
      first.state.failCreateAfterWrite = true;
      first.state.failRemove = true;

      yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const error = yield* Effect.flip(connections.create(createInput));
        const sql = yield* SqlClient.SqlClient;
        const tracked = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM onshape_credential_blobs
          WHERE state = 'cleanup_pending'
        `;
        assert.equal(error._tag, "OnshapeConnectionPersistenceError");
        assert.equal(first.state.secrets.size, 1);
        assert.equal(tracked[0]?.count, 1);
      }).pipe(Effect.provide(first.layer));

      first.state.failCreateAfterWrite = false;
      first.state.failRemove = false;
      const restarted = makeHarness(persistence, first.state);
      yield* Effect.gen(function* () {
        yield* OnshapeConnections.OnshapeConnections;
        const sql = yield* SqlClient.SqlClient;
        const tracked = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM onshape_credential_blobs
        `;
        assert.equal(first.state.secrets.size, 0);
        assert.equal(tracked[0]?.count, 0);
      }).pipe(Effect.provide(restarted.layer));
    }),
  );

  it.effect("persists non-secret metadata across a database restart", () => {
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      const persistence = makeSqlitePersistenceLive(dbPath);
      const first = makeHarness(persistence);
      const saved = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        return yield* connections.create(createInput);
      }).pipe(Effect.provide(first.layer));

      const second = makeHarness(persistence);
      second.state.secrets.clear();
      for (const [name, bytes] of first.state.secrets) second.state.secrets.set(name, bytes);
      const listed = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        return yield* connections.list();
      }).pipe(Effect.provide(second.layer));

      assert.equal(listed.connections.length, 1);
      assert.equal(listed.connections[0]?.connectionId, saved.connectionId);
      assert.equal(listed.connections[0]?.name, createInput.name);
      assert.equal(listed.catalogUpdatedAt, saved.updatedAt);
      const rawDatabase = new TextDecoder().decode(yield* fileSystem.readFile(dbPath));
      assert.notInclude(rawDatabase, OLD_ACCESS_KEY);
      assert.notInclude(rawDatabase, OLD_SECRET_KEY);
    });
  });

  it.effect("persists an empty catalog's removal revision across restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      const persistence = makeSqlitePersistenceLive(dbPath);
      const first = makeHarness(persistence);
      const removed = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const saved = yield* connections.create(createInput);
        return yield* connections.remove({ connectionId: saved.connectionId });
      }).pipe(Effect.provide(first.layer));

      const restarted = makeHarness(persistence, first.state);
      const listed = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        return yield* connections.list();
      }).pipe(Effect.provide(restarted.layer));

      assert.deepEqual(listed.connections, []);
      assert.equal(listed.catalogUpdatedAt, removed.updatedAt);
    }),
  );

  it.effect("persists credentials through the real secret store across restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const dbPath = path.join(tempDir, "state.sqlite");
      const persistence = makeSqlitePersistenceLive(dbPath);
      const configLayer = ServerConfig.layerTest(process.cwd(), tempDir);
      const transportLayer = Layer.succeed(
        OnshapeTransport.OnshapeTransport,
        OnshapeTransport.OnshapeTransport.of({
          execute: () => Effect.succeed({ status: 200, retryAfter: null }),
        }),
      );
      const makeLayer = () => {
        const dependencies = Layer.mergeAll(
          persistence,
          ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
          transportLayer,
          OnshapeTransport.layerNoBrowserSession,
          OnshapeRequestSigner.layer,
        );
        return Layer.mergeAll(
          dependencies,
          OnshapeConnections.layer.pipe(Layer.provide(dependencies)),
        );
      };

      const saved = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        return yield* connections.create(createInput);
      }).pipe(Effect.provide(makeLayer()));
      const serverConfig = yield* Effect.service(ServerConfig.ServerConfig).pipe(
        Effect.provide(configLayer),
      );
      const secretFiles = yield* fileSystem.readDirectory(serverConfig.secretsDir);
      assert.equal(secretFiles.length, 1);
      const secretFile = secretFiles[0];
      assert.isDefined(secretFile);
      const stored = yield* fileSystem.readFileString(
        path.join(serverConfig.secretsDir, secretFile!),
      );
      assert.include(stored, OLD_ACCESS_KEY);
      assert.include(stored, OLD_SECRET_KEY);

      const listed = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const credential = yield* secretStore.get(secretFile!.replace(/\.bin$/, ""));
        assert.isTrue(Option.isSome(credential));
        return yield* connections.list();
      }).pipe(Effect.provide(makeLayer()));
      assert.equal(listed.connections[0]?.connectionId, saved.connectionId);

      for (const databaseFile of [dbPath, `${dbPath}-wal`]) {
        if (!(yield* fileSystem.exists(databaseFile))) continue;
        const raw = new TextDecoder().decode(yield* fileSystem.readFile(databaseFile));
        assert.notInclude(raw, OLD_ACCESS_KEY);
        assert.notInclude(raw, OLD_SECRET_KEY);
      }
    }),
  );
});

it.layer(NodeServices.layer)("Onshape authenticated reads", (it) => {
  const target = {
    host: "https://cad.onshape.com",
    path: "/api/v17/documents/example",
    query: "configuration=Size%3DLarge%3BWidth%3D20+mm",
  };

  // A stale usage check can let concurrent reads spend the same last call. A redirect can
  // cross the limit mid-download. Refunding on transport failure alone loses billed bodies,
  // while never refunding charges rejected or interrupted requests. A previous year's count
  // or refund must not affect the next year's calls. Raising the limit must take effect at once.
  it.effect(
    "holds the last call while a request is in flight and releases it on cancellation",
    () => {
      const { state, layer } = makeMemoryHarness();
      return Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const { connectionId } = yield* connections.create(createInput);
        yield* connections.setApiLimit({ connectionId, limit: 2 });
        const read = connections.readJson({ ...target, connectionId }).pipe(Effect.asVoid);
        state.verificationStarted = yield* Deferred.make<void>();
        state.verificationRelease = yield* Deferred.make<void>();
        const pending = yield* read.pipe(Effect.forkChild);
        yield* Deferred.await(state.verificationStarted);
        // The second request must fail before reaching the blocked transport.
        state.verificationRelease = null;
        const error = yield* connections.readBinary({ ...target, connectionId }).pipe(Effect.flip);
        assert.equal(error._tag, "OnshapeApiBudgetError");
        assert.deepInclude(error, {
          connectionId,
          connectionName: createInput.name,
          used: 2,
          limit: 2,
        });
        assert.lengthOf(state.requests, 2);
        yield* Fiber.interrupt(pending);
        assert.equal((yield* connections.apiUsage(connectionId)).used, 1);
        yield* read;
        assert.equal((yield* connections.apiUsage(connectionId)).used, 2);
        assert.lengthOf(state.requests, 3);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("counts the redirect, stops before the next hop, and honors a raised limit", () => {
    const { state, layer } = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const { connectionId } = yield* connections.create(createInput);
      yield* connections.setApiLimit({ connectionId, limit: 2 });
      state.responses.push({ status: 307, retryAfter: null, location: "/asset/final" });
      const request = { ...target, connectionId };
      const error = yield* connections.readBinary(request).pipe(Effect.flip);
      assert.equal(error._tag, "OnshapeApiBudgetError");
      assert.match(error.message, /Settings/);
      assert.lengthOf(state.requests, 2);
      yield* connections.setApiLimit({ connectionId, limit: 3 });
      const failure = new ReserveFailure();
      assert.strictEqual(
        yield* connections
          .readBinary({
            ...request,
            beforeChunk: () => Effect.fail(failure),
          })
          .pipe(Effect.flip),
        failure,
      );
      assert.equal((yield* connections.apiUsage(connectionId)).used, 3);
      assert.equal(
        (yield* connections.readJson(request).pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeApiBudgetError",
      );
      assert.lengthOf(state.requests, 3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refunds unbilled requests without subtracting from the next year", () => {
    const { state, layer } = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const { connectionId } = yield* connections.create(createInput);
      yield* connections.setApiLimit({ connectionId, limit: 2 });
      const read = connections.readJson({ ...target, connectionId }).pipe(Effect.asVoid);
      state.status = 402;
      assert.equal((yield* Effect.flip(read))._tag, "OnshapeAnnualQuotaExceededError");
      state.failTransport = true;
      assert.equal((yield* Effect.flip(read))._tag, "OnshapeNetworkError");
      assert.equal((yield* connections.apiUsage(connectionId)).used, 1);
      state.failTransport = false;
      state.verificationStarted = yield* Deferred.make<void>();
      state.verificationRelease = yield* Deferred.make<void>();
      const previous = yield* read.pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(state.verificationStarted);
      yield* TestClock.adjust("366 days");
      state.status = 200;
      const release = state.verificationRelease;
      state.verificationRelease = null;
      yield* read;
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(previous))._tag, "OnshapeAnnualQuotaExceededError");
      assert.equal((yield* connections.apiUsage(connectionId)).used, 1);
      assert.lengthOf(state.requests, 5);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "signs an external 3MF translation as POST and rejects other exports and document-writing options",
    () => {
      const harness = makeMemoryHarness();
      return Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const signer = yield* OnshapeRequestSigner.OnshapeRequestSigner;
        const saved = yield* connections.create(createInput);
        const exportRequest = {
          connectionId: saved.connectionId,
          host: target.host,
          path: `/api/v17/assemblies/d/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}/translations`,
          query: "",
          method: "POST" as const,
          body: {
            storeInDocument: false,
            notifyUser: false,
            formatName: "3MF",
            advancedParams: { configuration: "Length=10 mm;Color=Red+Blue" },
          },
        };
        yield* connections.readJson(exportRequest);
        const request = harness.state.requests.at(-1)!;
        assert.equal(request.method, "POST");
        assert.deepEqual(yield* decodeJson(request.body), exportRequest.body);
        const expected = yield* signer.sign({
          accessKeyId: OLD_ACCESS_KEY,
          secretKey: OLD_SECRET_KEY,
          method: "POST",
          nonce: request.headers["On-Nonce"]!,
          date: request.headers.Date!,
          contentType: "application/json",
          path: exportRequest.path,
          query: "",
        });
        assert.equal(request.headers.Authorization, expected.Authorization);
        const threeMfRequest = exportRequest;
        // The server never starts a glTF export, so the rule refuses one before anything is sent.
        const beforeGltf = harness.state.requests.length;
        const gltfExport = yield* connections
          .readJson({
            ...exportRequest,
            path: exportRequest.path.replace("/translations", "/export/gltf"),
            body: { storeInDocument: false, notifyUser: false },
          })
          .pipe(Effect.exit);
        assert.equal(gltfExport._tag, "Failure");
        assert.equal(harness.state.requests.length, beforeGltf);
        const beforeRejectedFormat = harness.state.requests.length;
        const rejectedFormat = yield* connections
          .readJson({ ...threeMfRequest, body: { ...threeMfRequest.body, formatName: "STEP" } })
          .pipe(Effect.exit);
        assert.equal(rejectedFormat._tag, "Failure");
        assert.equal(harness.state.requests.length, beforeRejectedFormat);
        const count = harness.state.requests.length;
        const rejected = yield* connections
          .readJson({ ...exportRequest, body: { ...exportRequest.body, storeInDocument: true } })
          .pipe(Effect.exit);
        assert.equal(rejected._tag, "Failure");
        assert.equal(harness.state.requests.length, count);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "signs every trusted binary redirect independently and checks reserve on each hop",
    () => {
      const harness = makeMemoryHarness();
      return Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const signer = yield* OnshapeRequestSigner.OnshapeRequestSigner;
        const saved = yield* connections.create(createInput);
        harness.state.responses.push(
          {
            status: 307,
            retryAfter: null,
            location: "https://download.onshape.com/blob/a?token=%2f%2F&name=a+b",
          },
          { status: 307, retryAfter: null, location: "../asset/final?size=20%20mm" },
          {
            status: 200,
            retryAfter: null,
            bytes: new Uint8Array([1, 2, 3]),
            contentType: "model/gltf+json",
          },
        );
        let checks = 0;
        const result = yield* connections.readBinary({
          ...target,
          connectionId: saved.connectionId,
          beforeRequest: Effect.sync(() => {
            checks++;
          }),
        });
        assert.deepEqual(result, {
          bytes: new Uint8Array([1, 2, 3]),
          contentType: "model/gltf+json",
        });
        assert.equal(checks, 3);
        const requests = harness.state.requests.slice(1);
        assert.deepEqual(
          requests.map((item) => item.url),
          [
            `${target.host}${target.path}?${target.query}`,
            "https://download.onshape.com/blob/a?token=%2f%2F&name=a+b",
            "https://download.onshape.com/asset/final?size=20%20mm",
          ],
        );
        assert.equal(new Set(requests.map((item) => item.headers["On-Nonce"])).size, 3);
        for (const item of requests) {
          const url = new URL(item.url);
          const expected = yield* signer.sign({
            accessKeyId: OLD_ACCESS_KEY,
            secretKey: OLD_SECRET_KEY,
            method: "GET",
            nonce: item.headers["On-Nonce"]!,
            date: item.headers.Date!,
            contentType: "application/json",
            path: url.pathname,
            query: url.search.slice(1),
          });
          assert.equal(item.headers.Authorization, expected.Authorization);
          assert.include(item.headers.Accept, "model/gltf-binary");
        }
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "rejects untrusted, credentialed, fragment and looping redirects without following",
    () => {
      const harness = makeMemoryHarness();
      return Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const saved = yield* connections.create(createInput);
        for (const location of [
          "https://example.com/asset",
          "https://cad.onshape.com.example.com/asset",
          "http://cad.onshape.com/asset",
          "https://user:secret@cad.onshape.com/asset",
          "https://cad.onshape.com:8443/asset",
          "/asset#fragment",
          "/asset#",
          " /asset",
          `${target.host}${target.path}?${target.query}`,
        ]) {
          const calls = harness.state.requests.length;
          harness.state.responses.push({ status: 307, retryAfter: null, location });
          assert.equal(
            (yield* connections
              .readBinary({ ...target, connectionId: saved.connectionId })
              .pipe(Effect.flip))._tag,
            "OnshapeRedirectError",
          );
          assert.equal(harness.state.requests.length, calls + 1);
        }
        harness.state.responses.push({ status: 307, retryAfter: null });
        assert.equal(
          (yield* connections
            .readBinary({ ...target, connectionId: saved.connectionId })
            .pipe(Effect.flip))._tag,
          "OnshapeRedirectError",
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("bounds redirect chains to three follow-ups and does not follow JSON redirects", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      for (let index = 0; index < 4; index++)
        harness.state.responses.push({
          status: 307,
          retryAfter: null,
          location: `/asset/${index}`,
        });
      assert.equal(
        (yield* connections
          .readBinary({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.flip))._tag,
        "OnshapeRedirectError",
      );
      assert.equal(harness.state.requests.length, 5);
      harness.state.responses.push({ status: 307, retryAfter: null, location: "/asset/json" });
      assert.equal(
        (yield* connections
          .readJson({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeRedirectError",
      );
      assert.equal(harness.state.requests.length, 6);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("preserves a streamed reserve failure without retrying the request", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const failure = new ReserveFailure();
      const totals: number[] = [];
      assert.strictEqual(
        yield* connections
          .readBinary({
            ...target,
            connectionId: saved.connectionId,
            beforeChunk: (received) => {
              totals.push(received);
              return Effect.fail(failure);
            },
          })
          .pipe(Effect.flip),
        failure,
      );
      assert.deepEqual(totals, [3]);
      assert.equal(harness.state.requests.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("preserves reserve errors and stops before initial or redirected GETs", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const failure = new ReserveFailure();
      assert.equal(
        yield* connections
          .readBinary({
            ...target,
            connectionId: saved.connectionId,
            beforeRequest: Effect.fail(failure),
          })
          .pipe(Effect.flip),
        failure,
      );
      assert.equal(harness.state.requests.length, 1);
      harness.state.responses.push({ status: 307, retryAfter: null, location: "/asset/final" });
      let checks = 0;
      assert.equal(
        yield* connections
          .readBinary({
            ...target,
            connectionId: saved.connectionId,
            beforeRequest: Effect.suspend(() =>
              ++checks === 1 ? Effect.void : Effect.fail(failure),
            ),
          })
          .pipe(Effect.flip),
        failure,
      );
      assert.equal(checks, 2);
      assert.equal(harness.state.requests.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("shares quota errors and cooldown for binary downloads", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      for (const [status, tag] of [
        [401, "OnshapeInvalidCredentialsError"],
        [402, "OnshapeAnnualQuotaExceededError"],
        [403, "OnshapeInsufficientPermissionsError"],
        [302, "OnshapeRedirectError"],
        [500, "OnshapeNetworkError"],
      ] as const) {
        harness.state.status = status;
        assert.equal(
          (yield* connections
            .readBinary({ ...target, connectionId: saved.connectionId })
            .pipe(Effect.flip))._tag,
          tag,
        );
      }
      harness.state.responses.push(
        { status: 307, retryAfter: null, location: "/asset/final" },
        { status: 429, retryAfter: "60" },
      );
      assert.equal(
        (yield* connections
          .readBinary({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.flip))._tag,
        "OnshapeRateLimitError",
      );
      const calls = harness.state.requests.length;
      assert.equal(
        (yield* connections
          .readBinary({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.flip))._tag,
        "OnshapeRateLimitError",
      );
      assert.equal(harness.state.requests.length, calls);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("signs the exact encoded query using the current saved credential revision", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const signer = yield* OnshapeRequestSigner.OnshapeRequestSigner;
      const saved = yield* connections.create(createInput);
      yield* connections.replaceCredentials({
        connectionId: saved.connectionId,
        host: saved.host,
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
      });
      const body = yield* connections.readJson({
        ...target,
        connectionId: saved.connectionId,
      });
      assert.deepEqual(body, { elements: [] });
      const request = harness.state.requests[2]!;
      assert.equal(request.url, `${target.host}${target.path}?${target.query}`);
      const expected = yield* signer.sign({
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
        method: "GET",
        nonce: request.headers["On-Nonce"]!,
        date: request.headers.Date!,
        contentType: "application/json",
        path: target.path,
        query: target.query,
      });
      assert.equal(request.headers.Authorization, expected.Authorization);
      assert.equal(harness.state.requests.length, 3);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "rejects missing, mismatched, corrupt and unreadable credentials without requests",
    () => {
      const harness = makeMemoryHarness();
      return Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const saved = yield* connections.create(createInput);
        const read = { ...target, connectionId: saved.connectionId };
        assert.equal(
          (yield* connections
            .readJson({
              ...read,
              connectionId: OnshapeConnectionId.make("00000000-0000-4000-8000-000000000000"),
            })
            .pipe(Effect.asVoid, Effect.flip))._tag,
          "OnshapeConnectionNotFoundError",
        );
        assert.equal(
          (yield* connections
            .readJson({ ...read, host: "https://enterprise.onshape.com" })
            .pipe(Effect.asVoid, Effect.flip))._tag,
          "OnshapeInvalidHostError",
        );
        harness.state.failRead = true;
        const failure = yield* connections.readJson(read).pipe(Effect.asVoid, Effect.flip);
        assert.equal(failure._tag, "OnshapeInvalidCredentialsError");
        assert.notInclude(failure.message, OLD_SECRET_KEY);
        assert.notProperty(failure, "cause");
        harness.state.failRead = false;
        const secret = [...harness.state.secrets.keys()][0]!;
        for (const text of [
          "invalid json",
          '{"version":2}',
          '{"version":1,"accessKeyId":"","secretKey":""}',
        ]) {
          harness.state.secrets.set(secret, new TextEncoder().encode(text));
          assert.equal(
            (yield* connections.readJson(read).pipe(Effect.asVoid, Effect.flip))._tag,
            "OnshapeInvalidCredentialsError",
          );
        }
        harness.state.secrets.clear();
        assert.equal(
          (yield* connections.readJson(read).pipe(Effect.asVoid, Effect.flip))._tag,
          "OnshapeInvalidCredentialsError",
        );
        yield* connections.remove({ connectionId: saved.connectionId });
        assert.equal(
          (yield* connections.readJson(read).pipe(Effect.asVoid, Effect.flip))._tag,
          "OnshapeConnectionNotFoundError",
        );
        assert.equal(harness.state.requests.length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("rejects nonrelative paths, normalization and fragments before network", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      for (const path of [
        "https://example.com/api/v17/a",
        "/api/v17/../secret",
        "/api/v17/%2e%2e/secret",
        "/api/v17/a#secret",
        "/api/v17/a?query=1",
        "/api/v9/a",
      ]) {
        assert.equal(
          (yield* connections
            .readJson({ ...target, path, connectionId: saved.connectionId })
            .pipe(Effect.asVoid, Effect.flip))._tag,
          "OnshapeNetworkError",
        );
      }
      assert.equal(
        (yield* connections
          .readJson({ ...target, query: "x=1#fragment", connectionId: saved.connectionId })
          .pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeNetworkError",
      );
      assert.equal(harness.state.requests.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("shares sanitized status handling and server cooldown with verification", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      for (const [status, tag] of [
        [401, "OnshapeInvalidCredentialsError"],
        [402, "OnshapeAnnualQuotaExceededError"],
        [403, "OnshapeInsufficientPermissionsError"],
        [302, "OnshapeRedirectError"],
        [500, "OnshapeNetworkError"],
      ] as const) {
        harness.state.status = status;
        assert.equal(
          (yield* connections
            .readJson({ ...target, connectionId: saved.connectionId })
            .pipe(Effect.asVoid, Effect.flip))._tag,
          tag,
        );
      }
      harness.state.status = 429;
      harness.state.retryAfter = "60";
      yield* connections
        .readJson({ ...target, connectionId: saved.connectionId })
        .pipe(Effect.asVoid, Effect.flip);
      const count = harness.state.requests.length;
      harness.state.status = 200;
      assert.equal(
        (yield* connections
          .readJson({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeRateLimitError",
      );
      assert.equal(
        (yield* connections
          .create({ ...createInput, name: "Other" })
          .pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeRateLimitError",
      );
      assert.equal(harness.state.requests.length, count);
      yield* TestClock.adjust("60 seconds");
      yield* connections.readJson({ ...target, connectionId: saved.connectionId });
      assert.equal(harness.state.requests.length, count + 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("releases the mutation semaphore before waiting on a JSON response", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      harness.state.verificationStarted = yield* Deferred.make<void>();
      harness.state.verificationRelease = yield* Deferred.make<void>();
      const read = yield* connections
        .readJson({ ...target, connectionId: saved.connectionId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(harness.state.verificationStarted);
      yield* connections.remove({ connectionId: saved.connectionId });
      yield* Deferred.succeed(harness.state.verificationRelease, undefined);
      assert.deepEqual(yield* Fiber.join(read), { elements: [] });
      assert.equal(
        (yield* connections
          .readJson({ ...target, connectionId: saved.connectionId })
          .pipe(Effect.asVoid, Effect.flip))._tag,
        "OnshapeConnectionNotFoundError",
      );
      assert.equal(harness.state.requests.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("the connection decides how its calls reach Onshape", (it) => {
  const target = {
    host: "https://cad.onshape.com",
    path: "/api/v17/documents/example",
    query: "",
  };
  const browserSession = { ...target, connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID };

  it.effect("relays the browser session connection's reads unsigned and counts them", () => {
    const harness = makeHarness(SqlitePersistenceMemory, undefined, true);
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;

      assert.deepEqual(yield* connections.readJson(browserSession), { via: "relay" });
      assert.deepEqual((yield* connections.readBinary(browserSession)).bytes, new Uint8Array([9]));

      assert.equal(harness.state.requests.length, 0);
      assert.equal(harness.state.relayRequests.length, 2);
      assert.equal(
        harness.state.relayRequests[0]?.url,
        "https://cad.onshape.com/api/v17/documents/example",
      );
      for (const request of harness.state.relayRequests) {
        assert.isUndefined(request.headers.Authorization);
        assert.isUndefined(request.headers["On-Nonce"]);
      }
      assert.equal(harness.state.secrets.size, 0);
      assert.equal((yield* connections.apiUsage(BROWSER_SESSION_ONSHAPE_CONNECTION_ID)).used, 2);
      assert.deepEqual(
        (yield* connections.list()).connections.map((connection) => connection.connectionId),
        [BROWSER_SESSION_ONSHAPE_CONNECTION_ID],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("sends an API-key connection straight to Onshape, signed, beside a relay", () => {
    const harness = makeHarness(SqlitePersistenceMemory, undefined, true);
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      yield* connections.readJson({ ...target, connectionId: saved.connectionId });
      yield* connections.replaceCredentials({
        connectionId: saved.connectionId,
        host: "cad.onshape.com",
        accessKeyId: NEW_ACCESS_KEY,
        secretKey: NEW_SECRET_KEY,
      });

      assert.equal(harness.state.relayRequests.length, 0);
      assert.equal(harness.state.requests.length, 3);
      for (const request of harness.state.requests)
        assert.match(request.headers.Authorization ?? "", /^On /);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("rejects a key Onshape rejects even while the tab is signed in", () => {
    const harness = makeHarness(SqlitePersistenceMemory, undefined, true);
    harness.state.status = 401;
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const error = yield* Effect.flip(
        connections.create({ ...createInput, accessKeyId: "garbage", secretKey: "garbage" }),
      );

      assert.equal(error._tag, "OnshapeInvalidCredentialsError");
      assert.equal(harness.state.relayRequests.length, 0);
      assert.equal(harness.state.requests.length, 1);
      assert.equal(harness.state.secrets.size, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports a signed-out tab as invalid credentials of the browser session", () => {
    const harness = makeHarness(SqlitePersistenceMemory, undefined, true);
    harness.state.relayStatus = 401;
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const error = yield* connections.readJson(browserSession).pipe(Effect.asVoid, Effect.flip);
      assert.equal(error._tag, "OnshapeInvalidCredentialsError");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never treats the browser session connection as a saved connection", () => {
    const harness = makeHarness(SqlitePersistenceMemory, undefined, true);
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const connectionId = BROWSER_SESSION_ONSHAPE_CONNECTION_ID;
      const errors = [
        yield* Effect.flip(connections.remove({ connectionId })),
        yield* Effect.flip(connections.rename({ connectionId, name: "Mine" })),
        yield* Effect.flip(connections.setApiLimit({ connectionId, limit: 10 })),
        yield* Effect.flip(
          connections.replaceCredentials({
            connectionId,
            host: "cad.onshape.com",
            accessKeyId: "garbage",
            secretKey: "garbage",
          }),
        ),
      ];

      for (const error of errors) assert.equal(error._tag, "OnshapeBuiltInConnectionError");
      assert.equal(harness.state.requests.length, 0);
      assert.equal(harness.state.relayRequests.length, 0);
      assert.deepEqual(yield* connections.readJson(browserSession), { via: "relay" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("has no browser session connection in a server that never had a relay", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const error = yield* connections.readJson(browserSession).pipe(Effect.asVoid, Effect.flip);

      assert.equal(error._tag, "OnshapeConnectionNotFoundError");
      assert.deepEqual((yield* connections.list()).connections, []);
      assert.equal(harness.state.requests.length, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hides and refuses a persisted browser session connection without a relay", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const persistence = makeSqlitePersistenceLive(path.join(tempDir, "state.sqlite"));
      const withRelay = makeHarness(persistence, undefined, true);
      const saved = yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        yield* connections.readJson(browserSession);
        return yield* connections.create(createInput);
      }).pipe(Effect.provide(withRelay.layer));

      // The same base directory, opened by a server that has no relay.
      const withoutRelay = makeHarness(persistence, withRelay.state);
      yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const error = yield* connections.readJson(browserSession).pipe(Effect.asVoid, Effect.flip);
        const binaryError = yield* connections
          .readBinary(browserSession)
          .pipe(Effect.asVoid, Effect.flip);

        assert.equal(error._tag, "OnshapeConnectionNotFoundError");
        assert.equal(binaryError._tag, "OnshapeConnectionNotFoundError");
        assert.deepEqual(
          (yield* connections.list()).connections.map((connection) => connection.connectionId),
          [saved.connectionId],
        );
        // Nothing was signed with a placeholder key or sent anywhere.
        assert.equal(withRelay.state.requests.length, 1);
        assert.equal(withRelay.state.relayRequests.length, 1);
      }).pipe(Effect.provide(withoutRelay.layer));

      // A later server with a relay finds the same connection, through every startup sweep.
      const again = makeHarness(persistence, withRelay.state, true);
      yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        assert.deepEqual(yield* connections.readJson(browserSession), { via: "relay" });
        assert.equal((yield* connections.apiUsage(BROWSER_SESSION_ONSHAPE_CONNECTION_ID)).used, 2);
        assert.equal((yield* connections.list()).connections.length, 2);
      }).pipe(Effect.provide(again.layer));
    }),
  );

  it.effect("reserves the browser session connection's name, with or without a relay", () => {
    const harness = makeMemoryHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(createInput);
      const errors = [
        yield* Effect.flip(connections.create({ ...createInput, name: "browser SESSION" })),
        yield* Effect.flip(
          connections.rename({ connectionId: saved.connectionId, name: "Browser session" }),
        ),
      ];

      for (const error of errors) assert.equal(error._tag, "OnshapeConnectionConflictError");
      // The reserved name is refused before any key is sent to Onshape.
      assert.equal(harness.state.requests.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("creates the browser session connection beside a saved one that holds its name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-onshape-" });
      const persistence = makeSqlitePersistenceLive(path.join(tempDir, "state.sqlite"));
      // A connection saved before the name was reserved.
      const before = makeHarness(persistence);
      yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        const saved = yield* connections.create(createInput);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE onshape_connections SET name = 'browser session'
          WHERE connection_id = ${saved.connectionId}
        `;
      }).pipe(Effect.provide(before.layer));

      const withRelay = makeHarness(persistence, before.state, true);
      yield* Effect.gen(function* () {
        const connections = yield* OnshapeConnections.OnshapeConnections;
        assert.deepEqual(
          (yield* connections.list()).connections.map((connection) => connection.name).sort(),
          ["Browser session 2", "browser session"],
        );
        assert.deepEqual(yield* connections.readJson(browserSession), { via: "relay" });
      }).pipe(Effect.provide(withRelay.layer));
    }),
  );

  it("reads the browser session connection through a tab and every other with its key", () => {
    assert.equal(
      OnshapeConnections.onshapeAccessKind(BROWSER_SESSION_ONSHAPE_CONNECTION_ID),
      "browser-session",
    );
    assert.equal(
      OnshapeConnections.onshapeAccessKind(
        OnshapeConnectionId.make("11111111-1111-4111-8111-111111111111"),
      ),
      "api-key",
    );
  });
});
