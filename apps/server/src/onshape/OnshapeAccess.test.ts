/**
 * The seam where an operation chooses how it reaches Onshape (`OnshapeAccess.ts`), proved with a
 * third kind of access that lives only here: an official Onshape app, which sends each call
 * straight to Onshape with a bearer token, and whose calls Onshape does not meter. Everything
 * goes through the real `OnshapeConnections`, the real importer (`OnshapeBulkAcquisition`) and a
 * real snapshot store, with a `fetch` that stands in for Onshape.
 *
 * Ways this can fail, written before the code:
 *
 *  1. `begin` knows only the two kinds built in, and cannot choose a third without a change
 *     outside the seam.
 *  2. `begin` ignores the project's order: it picks the third kind when a key comes first, or a
 *     key when the third comes first.
 *  3. A kind the project allows after one that cannot serve (no browser) is not tried.
 *  4. A call of the third kind is signed with a key, sent to a relay, or counted on a key.
 *  5. The importer asks which kind it runs on instead of what the handle says, and reads with the
 *     metered profile (one 3MF export, one studio at a time) on an unmetered access.
 *  6. A later read of the operation goes another way than its first.
 *  7. The outcome names a route the record cannot (a kind it has no word for), or names one it
 *     did not take.
 * 13. The third kind is passed over, and the outcome does not say so, because the record has no
 *     word for it.
 *
 * And the decision itself (`decideAccess`), one row per reason an access cannot serve:
 *
 *  8. A reason that says nothing of the document (no browser, no tab, a tab that does not answer,
 *     a browser that went away or changed account, another failure) fails an operation that has
 *     an access after it, or sends one with none after it nowhere.
 *  9. A signed-out tab with nothing after it is not used, so a public document no longer reads.
 * 10. A refusal sends the operation on silently, or with nothing after it, is not reported.
 * 11. A refusal remembered from an earlier operation keeps the tab out with nothing after it, so
 *     the user never sees the refusal again.
 * 12. A rate limit or a spent budget sends the operation on to a key.
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  CadSnapshotId,
  type CadSnapshotRoot,
  OnshapeNetworkError,
  OnshapeWorkspaceId,
  ProjectId,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/unstable/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CadProgressReporter, type OnshapeOperationRoute } from "../cad/CadOperationProgress.ts";
import * as Store from "../cad/CadSnapshotStore.ts";
import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  decideAccess,
  type OnshapeAccessKind,
  type OnshapeAccessStep,
  type OnshapeAccessUnavailable,
} from "./OnshapeAccess.ts";
import { makeBulkAcquisition, onshapeBulkTessellationProfile } from "./OnshapeBulkAcquisition.ts";
import * as OnshapeConnections from "./OnshapeConnections.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import { snapshotRootId } from "./OnshapeSnapshotManifest.ts";
import { onshapeDefinitionQuery } from "./OnshapeSnapshotMetadata.ts";
import * as SyncState from "./OnshapeSyncState.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";
import { bulkFixture, bulkInput, bulkSource, encodeFixture } from "./testFixtures/bulkExport.ts";

const APP_KIND = "onshape-app";
const APP_TOKEN = "app-token-for-this-test";
const HOST = "https://cad.onshape.com";
const key = { name: "Team CAD", host: "cad.onshape.com", accessKeyId: "access", secretKey: "s" };
/** The root assembly's definition: a sync's first read. */
const DEFINITION_PATH = `/api/v17/assemblies/d/${bulkSource.documentId}/w/${bulkSource.workspaceId}/e/${bulkInput.root.elementId}`;
const firstRead = {
  host: HOST,
  path: DEFINITION_PATH,
  query: onshapeDefinitionQuery("assembly", "default").toString(),
};

/**
 * The third kind: one access for every operation, acting as the app's user, counted nowhere,
 * each call sent straight to Onshape with the app's token. This is all a new kind implements.
 */
const appKind = (
  transport: OnshapeTransport.OnshapeTransport["Service"],
  /** While false, the app cannot serve: its call to Onshape failed. */
  app: { up: boolean },
): OnshapeAccessKind => ({
  kind: APP_KIND,
  open: () =>
    Effect.succeed(
      app.up
        ? {
            access: {
              kind: APP_KIND,
              account: { id: "app-user", name: "App User" },
              meter: null,
              fetchProfile: "unmetered",
              send: (request) =>
                transport.execute({
                  ...request,
                  headers: { ...request.headers, Authorization: `Bearer ${APP_TOKEN}` },
                }),
            },
            doubt: null,
          }
        : {
            access: null,
            doubt: { reason: "failed" as const, error: new OnshapeNetworkError() },
          },
    ),
});

const makeHarness = () => {
  const fixture = bulkFixture(1);
  /** Every call that went straight to Onshape, with its authorization. */
  const direct: Array<{ readonly url: URL; readonly authorization: string | null }> = [];
  const reported: Array<OnshapeOperationRoute> = [];
  const app = { up: true };
  /**
   * Onshape: the definition, the part's metadata from its studio, and its geometry. A key's
   * verification too.
   */
  const answer = (url: URL): unknown => {
    if (url.pathname.endsWith("/gltf"))
      return { ...fixture.gltf, nodes: fixture.gltf.nodes.slice(0, 1), scenes: [{ nodes: [0] }] };
    if (url.pathname.startsWith("/api/v17/assemblies/")) return fixture.definition;
    if (url.pathname.startsWith("/api/v17/parts/")) return fixture.metadata;
    return {};
  };
  const onshape = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      direct.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      return new Response(encodeFixture(answer(url)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    { preconnect: () => {} },
  );
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-access-test-" });
  const transport = OnshapeTransport.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, onshape)),
  );
  const dependencies = Layer.mergeAll(
    SqlitePersistenceMemory,
    ServerSecretStore.layer.pipe(Layer.provide(config)),
    transport,
    // A server no browser reaches: the browser access is never there.
    OnshapeTransport.layerNoBrowserSession,
    OnshapeRequestSigner.layer,
    // The third kind is registered here, and nowhere else.
    Layer.effect(
      OnshapeConnections.OnshapeExtraAccessKinds,
      Effect.map(OnshapeTransport.OnshapeTransport, (service) => [appKind(service, app)]),
    ).pipe(Layer.provide(transport)),
  );
  return {
    app,
    direct,
    reported,
    fixture,
    layer: Layer.mergeAll(
      dependencies,
      OnshapeConnections.layer.pipe(Layer.provide(dependencies)),
      config,
    ),
    tracked: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      operation.pipe(
        Effect.provideService(CadProgressReporter, {
          step: () => Effect.void,
          apiCall: Effect.void,
          route: (route) => Effect.sync(() => void reported.push(route)),
        }),
      ),
  };
};

describe("what an access that cannot serve means", () => {
  const table: ReadonlyArray<{
    readonly why: OnshapeAccessUnavailable;
    readonly withNext: OnshapeAccessStep;
    readonly last: OnshapeAccessStep;
  }> = [
    { why: "no-browser", withNext: "next", last: "fail" },
    { why: "no-tab", withNext: "next", last: "fail" },
    { why: "not-answering", withNext: "next", last: "fail" },
    { why: "gone", withNext: "next", last: "fail" },
    { why: "account-changed", withNext: "next", last: "fail" },
    { why: "failed", withNext: "next", last: "fail" },
    { why: "signed-out", withNext: "next", last: "use" },
    { why: "refused", withNext: "next", last: "fail" },
    { why: "refused-before", withNext: "next", last: "use" },
    { why: "rate-limited", withNext: "fail", last: "fail" },
    { why: "over-budget", withNext: "fail", last: "fail" },
  ];
  for (const { why, withNext, last } of table)
    it(`${why}: ${withNext} with an access after it, ${last} with none (8-12)`, () => {
      assert.equal(decideAccess(why, true), withNext);
      assert.equal(decideAccess(why, false), last);
    });
});

it.layer(NodeServices.layer)("a third kind of access, registered only here", (it) => {
  it.effect("is chosen by the project's order, over a key after it (1, 2, 4, 7)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(key);

      const operation = yield* harness.tracked(
        connections.begin({
          ...firstRead,
          order: [{ kind: APP_KIND }, { kind: "api-key", connectionId: saved.connectionId }],
        }),
      );

      assert.equal(operation.fetchProfile, "unmetered");
      // The key's verification, then the first read with the app's token, unsigned.
      assert.lengthOf(harness.direct, 2);
      assert.equal(harness.direct[1]!.url.pathname, DEFINITION_PATH);
      assert.equal(harness.direct[1]!.authorization, `Bearer ${APP_TOKEN}`);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
      // The record has no word for this kind, so it names no route, and counts on no connection.
      assert.deepEqual(harness.reported, [
        { chosen: true, connectionId: null, account: { id: "app-user", name: "App User" } },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is not chosen when the project puts a key before it (2)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(key);

      const operation = yield* connections.begin({
        ...firstRead,
        order: [{ kind: "api-key", connectionId: saved.connectionId }, { kind: APP_KIND }],
      });

      assert.equal(operation.fetchProfile, "metered");
      assert.match(harness.direct[1]!.authorization ?? "", /^On access:HmacSHA256:/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is recorded when it is passed over for a key (13)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const saved = yield* connections.create(key);
      harness.app.up = false;

      const operation = yield* harness.tracked(
        connections.begin({
          ...firstRead,
          order: [{ kind: APP_KIND }, { kind: "api-key", connectionId: saved.connectionId }],
        }),
      );

      assert.equal(operation.fetchProfile, "metered");
      assert.deepEqual(harness.reported.at(-1)?.fallback, { from: APP_KIND, reason: "failed" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is tried after a browser that is not there (3)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const operation = yield* connections.begin({
        ...firstRead,
        order: [{ kind: "browser-session" }, { kind: APP_KIND }],
      });

      assert.equal(operation.fetchProfile, "unmetered");
      assert.deepEqual(
        harness.direct.map((call) => call.authorization),
        [`Bearer ${APP_TOKEN}`],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("runs a sync through the importer, with the unmetered profile (5, 6)", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const store = yield* Store.make.pipe(
        Effect.provideService(Store.CadDiskSpace, {
          availableBytes: () => Effect.succeed(10 * 1024 ** 3),
        }),
      );
      const acquire = yield* makeBulkAcquisition.pipe(
        Effect.provideService(Store.CadSnapshotStore, store),
        Effect.provideService(
          SyncState.OnshapeSyncState,
          yield* SyncState.make.pipe(Effect.provideService(Store.CadSnapshotStore, store)),
        ),
      );

      const operation = yield* connections.begin({
        ...firstRead,
        order: [{ kind: "browser-session" }, { kind: APP_KIND }],
      });
      const root: CadSnapshotRoot = {
        host: HOST,
        documentId: bulkSource.documentId,
        elementId: bulkInput.root.elementId,
        kind: "assembly",
        configuration: "default",
        originalRevision: { kind: "w", id: bulkSource.workspaceId },
        microversionId: OnshapeWorkspaceId.make(
          harness.fixture.definition.rootAssembly.documentMicroversion,
        ),
        tessellationProfile: onshapeBulkTessellationProfile(operation.fetchProfile),
      };
      const manifest = yield* acquire(
        {
          root,
          rootId: snapshotRootId(root),
          projectId: ProjectId.make("access-test"),
          snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-0000000000aa"),
          createdAt: "2026-12-18T00:00:00.000Z",
        },
        operation,
        operation.body,
      );

      assert.lengthOf(manifest.parts, 1);
      assert.lengthOf(manifest.assets, 1);
      assert.equal(manifest.root.tessellationProfile, onshapeBulkTessellationProfile("unmetered"));
      // Every call went straight to Onshape with the app's token: the definition, the part's
      // metadata, and its geometry read from its studio with the unmetered tolerances. No 3MF
      // export.
      assert.deepEqual(
        harness.direct.map((call) => call.url.pathname.split("/").slice(3, 4)[0]),
        ["assemblies", "parts", "parts"],
      );
      assert.isFalse(harness.direct.some((call) => call.url.pathname.endsWith("/translations")));
      for (const call of harness.direct) assert.equal(call.authorization, `Bearer ${APP_TOKEN}`);
      assert.equal(harness.direct[2]!.url.searchParams.get("chordTolerance"), "0.001");
      // Nothing was counted on the browser's row, which a server with no relay never makes.
      assert.notInclude(
        (yield* connections.list()).connections.map((connection) => connection.connectionId),
        BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
      );
    }).pipe(Effect.provide(harness.layer));
  });
});
