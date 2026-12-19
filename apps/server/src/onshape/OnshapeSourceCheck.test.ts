/**
 * The sidebar's check before a message: did the project's Onshape document change since a root's
 * current snapshot (`checkOnshapeSource`)? It goes through the real `OnshapeConnections`, with
 * real relays on local sockets (`testFixtures/fakeRelay.ts`) as the browsers, and a `fetch` that
 * stands in for Onshape and records every call that did not go through a browser.
 *
 * Ways this can fail, written before the code:
 *
 *  1. It spends a key: a project in any mode ("browser then key", "browser only", "key only")
 *     makes a call with its key, on every message the sidebar sends.
 *  2. A "key only" project, or one on another Onshape host (which reads with its key only), asks
 *     a browser or the key anyway, instead of answering unknown with no call.
 *  3. With no browser, or a browser with no Onshape tab, it fails or waits, instead of answering
 *     unknown, so the sidebar cannot send.
 *  4. It answers "changed" for a revision equal to the snapshot's, or "unchanged" for another, or
 *     leaves out the revision, so the sidebar cannot remember a No.
 *  5. It reads more than the sync's own first reads: more calls, more time, on every message.
 *     Or it reads another revision than the sync would record, so a sync that follows it finds
 *     nothing new, or it asks again after one.
 *  6. A signed-out tab, which can read a public document's revision, is passed over.
 *  7. A root with no snapshot yet, or a pinned microversion (which never changes), makes calls.
 *  8. A failed or refused read, or a browser too slow to answer, fails the check or holds the
 *     message past a few seconds, instead of answering unknown.
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  CadSyncRoot,
  OnshapeWorkspaceId,
  type OnshapeAccessMode,
  type OnshapeConnectionId,
  type OnshapeProjectSource,
  OnshapeProjectSource as OnshapeProjectSourceSchema,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as OnshapeConnections from "./OnshapeConnections.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import { checkOnshapeSource, onshapeRevisionRead } from "./OnshapeSourceCheck.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";
import { fakeRelay, type FakeRelayCall } from "./testFixtures/fakeRelay.ts";

const HOST = "https://cad.onshape.com";
const DOCUMENT_ID = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WORKSPACE_ID = "bbbbbbbbbbbbbbbbbbbbbbbb";
const SNAPSHOT_REVISION = OnshapeWorkspaceId.make("cccccccccccccccccccccccc");
const NEWER_REVISION = OnshapeWorkspaceId.make("dddddddddddddddddddddddd");
const SESSIONINFO_PATH = "/api/v17/users/sessioninfo";
const REVISION_PATH = `/api/v17/documents/d/${DOCUMENT_ID}/w/${WORKSPACE_ID}/currentmicroversion`;
const key = { name: "Team CAD", host: "cad.onshape.com", accessKeyId: "access", secretKey: "s" };
const root = Schema.decodeUnknownSync(CadSyncRoot)({
  elementId: "eeeeeeeeeeeeeeeeeeeeeeee",
  kind: "assembly",
  configuration: "",
});
const decodeSource = Schema.decodeUnknownSync(OnshapeProjectSourceSchema);

const sourceFor = (
  connectionId: OnshapeConnectionId,
  accessMode?: OnshapeAccessMode,
  fields: Partial<OnshapeProjectSource> = {},
): OnshapeProjectSource =>
  decodeSource({
    connectionId,
    host: HOST,
    documentId: DOCUMENT_ID,
    workspaceType: "w",
    workspaceId: WORKSPACE_ID,
    elementId: root.elementId,
    configuration: "",
    ...(accessMode === undefined ? {} : { accessMode }),
    ...fields,
  });

/** A tab that answers Onshape's sign-in check with `session` and the revision read with `read`. */
const tabAnswering = (session: number, read: number) =>
  fakeRelay((call) => (call.url.endsWith(SESSIONINFO_PATH) ? session : read), {
    user: () => (session === 200 ? "tab-user" : null),
    body: (call) =>
      call.url.endsWith(SESSIONINFO_PATH)
        ? { id: "tab-user", name: "Tab User" }
        : { microversion: NEWER_REVISION },
  });

const makeHarness = () => {
  /** Calls that reached Onshape without a browser: only a key makes those. */
  const direct: string[] = [];
  const onshape = Object.assign(
    async (input: string | URL | Request) => {
      direct.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ microversion: NEWER_REVISION }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: () => {} },
  );
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, onshape)),
  );
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-source-check-" });
  const directTransport = OnshapeTransport.layer.pipe(Layer.provide(http));
  const dependencies = Layer.mergeAll(
    SqlitePersistenceMemory,
    ServerSecretStore.layer.pipe(Layer.provide(config)),
    directTransport,
    OnshapeTransport.layerBrowserSession.pipe(
      Layer.provide(directTransport),
      Layer.provide(config),
    ),
    OnshapeRequestSigner.layer,
  );
  return {
    direct,
    layer: Layer.mergeAll(dependencies, OnshapeConnections.layer.pipe(Layer.provide(dependencies))),
  };
};

const offer = (relay: { readonly socketPath: string; readonly secret: string }) =>
  Effect.flatMap(OnshapeTransport.OnshapeBrowserSession, (session) =>
    session.register({ socket: relay.socketPath, secret: relay.secret }),
  );
const paths = (calls: ReadonlyArray<FakeRelayCall>) =>
  calls.map((call) => new URL(call.url).pathname);

it.layer(NodeServices.layer)("the sidebar's check before a message", (it) => {
  const modes = [
    { name: "browser then key", mode: "browser-then-key" },
    { name: "browser only", mode: "browser-only" },
    { name: "a sidebar project (built-in connection)", mode: undefined },
  ] as const;
  for (const { name, mode } of modes)
    it.effect(
      `${name}: reads the revision through the tab, and never with the key (1, 4, 5)`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const connections = yield* OnshapeConnections.OnshapeConnections;
          const saved = yield* connections.create(key);
          const relay = yield* tabAnswering(200, 200);
          yield* offer(relay);
          const source = sourceFor(
            mode === undefined ? BROWSER_SESSION_ONSHAPE_CONNECTION_ID : saved.connectionId,
            mode,
          );

          const changed = yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION });
          const same = yield* checkOnshapeSource({ source, root, current: NEWER_REVISION });

          assert.deepEqual(changed, { status: "changed", revision: NEWER_REVISION });
          assert.deepEqual(same, { status: "unchanged", revision: NEWER_REVISION });
          // Only the key's own verification, when it was saved.
          assert.lengthOf(harness.direct, 1);
          assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
          // The sync's first reads: Onshape's sign-in check, then the revision read, once each.
          assert.deepEqual(paths(relay.calls), [
            SESSIONINFO_PATH,
            REVISION_PATH,
            SESSIONINFO_PATH,
            REVISION_PATH,
          ]);
          for (const call of relay.calls) assert.isUndefined(call.headers.authorization);
        }).pipe(Effect.provide(harness.layer));
      },
    );

  it.effect("reads the same revision the sync's first read pins (5)", () =>
    Effect.sync(() => {
      const source = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      assert.deepEqual(onshapeRevisionRead(source), { path: REVISION_PATH, query: "" });
    }),
  );

  it.effect("key only, or another Onshape host: unknown, with no call at all (1, 2)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(key);
      const relay = yield* tabAnswering(200, 200);
      yield* offer(relay);
      const keyOnly = sourceFor(saved.connectionId, "key-only");
      const enterprise = sourceFor(saved.connectionId, "browser-then-key", {
        host: "https://acme.onshape.com",
      });
      for (const source of [keyOnly, enterprise])
        assert.deepEqual(yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }), {
          status: "unknown",
          reason: "no-browser",
        });
      assert.lengthOf(relay.calls, 0);
      assert.lengthOf(harness.direct, 1);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("no browser, or a browser with no Onshape tab: unknown, and no key call (1, 3)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(key);
      const source = sourceFor(saved.connectionId, "browser-then-key");
      assert.deepEqual(yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }), {
        status: "unknown",
        reason: "no-browser",
      });
      yield* offer(yield* fakeRelay(200, { noTab: () => true }));
      assert.deepEqual(yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }), {
        status: "unknown",
        reason: "no-browser",
      });
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reads through a signed-out tab, as a public document allows (6)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const relay = yield* tabAnswering(204, 200);
      yield* offer(relay);
      const source = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      assert.deepEqual(yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }), {
        status: "changed",
        revision: NEWER_REVISION,
      });
      assert.deepEqual(paths(relay.calls), [SESSIONINFO_PATH, REVISION_PATH]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("no snapshot, or a pinned microversion: no call (7)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const relay = yield* tabAnswering(200, 200);
      yield* offer(relay);
      const source = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      assert.deepEqual(yield* checkOnshapeSource({ source, root, current: null }), {
        status: "unknown",
        reason: "no-snapshot",
      });
      const pinned = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID, undefined, {
        workspaceType: "m",
        workspaceId: SNAPSHOT_REVISION,
      });
      assert.deepEqual(
        yield* checkOnshapeSource({ source: pinned, root, current: SNAPSHOT_REVISION }),
        {
          status: "unchanged",
          revision: SNAPSHOT_REVISION,
        },
      );
      assert.lengthOf(relay.calls, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a refused or failed read is unknown, never an error (8)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const source = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      for (const status of [401, 500]) {
        const relay = yield* tabAnswering(204, status);
        yield* offer(relay);
        assert.deepEqual(yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }), {
          status: "unknown",
          reason: "failed",
        });
        yield* relay.close;
      }
      assert.lengthOf(harness.direct, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a tab too slow to answer is unknown after a few seconds (8)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const relay = yield* fakeRelay(
        (call) => (call.url.endsWith(SESSIONINFO_PATH) ? 204 : 200),
        // The sign-in check answers at once, and the revision read never does.
        {
          body: () => ({ microversion: NEWER_REVISION }),
          slow: { asked, answer: new Promise<void>(() => {}) },
        },
      );
      yield* offer(relay);
      const source = sourceFor(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      const fiber = yield* checkOnshapeSource({ source, root, current: SNAPSHOT_REVISION }).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(asked);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Fiber.join(fiber), { status: "unknown", reason: "failed" });
    }).pipe(Effect.provide(harness.layer));
  });
});
