/**
 * Which way one operation on a project's Onshape document goes: through a browser's signed-in
 * tab, or with an API key. Everything here goes through the real `OnshapeConnections`, with real
 * relays on local sockets (`testFixtures/fakeRelay.ts`) as the browsers, a `fetch` that stands in
 * for Onshape itself, a real secret store and an in-memory database.
 *
 * Ways this can fail, written before the code:
 *
 *  1. A usable tab is ignored: an API-key project spends metered calls though the browser could
 *     have read the document for nothing.
 *  2. A call through the tab is signed with the key, or counted against the key.
 *  3. The operation's later reads do not follow its first: the every-studio fetch profile of the
 *     browser route runs on the key, and burns hundreds of metered calls.
 *  4. A tab that cannot read the document fails the operation, though a key could: no relay, a
 *     tab signed out of a private document (401), a tab signed out of a public document (which
 *     it can list, but whose geometry it is refused), another Onshape user's tab (403, 404), no
 *     tab, a host that is gone, a host that refuses this server's secret.
 *  5. The first read is made twice on the route that was chosen.
 *  6. The calls that tried the tab show in the count of an operation that then ran on the key, or
 *     the key's own calls are not counted.
 *  7. A project made in the sidebar (the built-in connection, "browser only") with no browser
 *     spends a key it does not name, such as the one saved key for its host, or fails without
 *     saying what to do.
 *  8. A sidebar project with a signed-out tab and no key loses the advice to sign in.
 *  9. Two browsers, and the most recent has no Onshape tab: the operation fails, or uses the key.
 * 10. The browser goes away mid-operation and the next read falls through to the key.
 * 11. A route sticks: the next operation does not decide again.
 * 12. The built-in connection is listed with no relay, hidden with one, or stays listed after the
 *     last relay went.
 * 13. A document on an enterprise Onshape host is sent to a relay, which only serves
 *     cad.onshape.com; or its operations record that they passed a browser over, which can
 *     never serve them; or a spent key there says to sync through the browser.
 * 14. The operation is not told its route, so its outcome cannot say which it was.
 * 15. A relay's secret reaches a log line or an error.
 * 16. A caller picks its own route: catalog discovery reads with the project's saved connection
 *     after the decision said otherwise.
 *
 * And a route that keeps failing (a tab that may list a document and not read its geometry):
 *
 * 17. Every sync picks the tab, is refused part way, and fails, for good, though a saved key can
 *     read the document.
 * 18. A failure that is no refusal sends the document to the key and spends metered calls: the
 *     tab's browser lost its Onshape tab, Onshape answered 500, or 404 for one part.
 * 19. With no key to use instead, a refused document is no longer tried through the tab, and the
 *     user loses the refusal that says what to do.
 * 20. The memory of a refusal never ends: not with time, and not when a browser registers again,
 *     perhaps signed in as someone else by then.
 * 21. A refusal for one document sends another document to the key.
 * 22. A part of a linked document is refused, and the document being synced is not remembered,
 *     so its next sync picks the tab again.
 * 23. A refusal of the first read, where the operation falls back to the key by itself, is
 *     remembered too. The tab is then left out for hours after the user signs in.
 *
 * And Onshape limiting one route (a 429 with Retry-After):
 *
 * 24. A 429 through the tab sends the operation on to the key, which spends metered calls on a
 *     wait that says nothing about the document; or the failure does not say how long to wait.
 *     The tab reads 16 studios at a time, so it is the route most likely to be limited.
 * 25. A 429 on the key stops the tab, whose calls Onshape does not count against that key.
 * 26. A limited route is asked again before its Retry-After has passed, or never again after.
 *
 * And a tab that takes a call and does not answer (a frozen background tab):
 *
 * 27. Every operation waits the relay's full minute on the sign-in check before it uses the key.
 * 28. A tab that answers the check slowly, but does answer, is given up on.
 *
 * And one browser, one account (`relays`, `executeOn`):
 *
 * 29. A second browser the server holds receives a call of an operation that started in the
 *     first, by itself or when the first has no tab any more.
 * 30. The browser an operation started in goes away, and the operation goes on in another browser
 *     or on the key.
 * 31. That browser signs in to Onshape as someone else, and the operation goes on as that user.
 * 32. The operation's outcome does not say which Onshape account it ran as.
 * 33. A browser that is signed out is chosen though another is signed in.
 * 46. The most recent browser does not answer, or answers with an error, and the operation stops
 *     there though an older browser is signed in.
 * 47. A tab that says it is signed in and not as whom is bound to no account, so a sign-in as
 *     someone else part way is never noticed.
 *
 * And an operation started from an extension page (`OnshapeInitiatingBrowser`), with two
 * browser profiles or two people: it runs in the most recent browser as that account, whichever
 * page started it; B's refusal sends it on to A's browser; a starting browser that is signed out,
 * has no tab or has gone sends it to another browser instead of where the mode says; a sync
 * forked from the request loses the starting browser. And a refusal remembered for A keeps B,
 * or B's browser, off the document, or is forgotten while A is still signed in.
 *
 * And the project's choice (`OnshapeProjectSource.accessMode`):
 *
 * 34. A "key only" project reads through a browser that could serve it.
 * 35. A "browser then key" project's fallback uses another key than the one it names.
 *
 * And what each reason the browser cannot serve does in each mode (`decideAccess`), through the
 * real choice:
 *
 * 36. "browser then key" does not go on to its key for a reason that says nothing of the
 *     document, or goes on to it for a rate limit.
 * 37. "browser only" spends a key, or fails without saying what to do.
 * 38. A key that fails after the browser was passed over is told as the browser's failure: the
 *     user is told to sign in when the key is what to check.
 *
 * And a key's yearly limit, a budget the server enforces:
 *
 * 39. The limit is accounting only: an operation starts on a key whose limit is spent, and its
 *     calls run past it (a reviewer set a limit of 1 and ended at 3 of 1).
 * 40. An operation that reaches the limit part way makes the call that goes past it.
 * 41. Operations running at once each see one call left and together spend two.
 * 42. A call Onshape does not bill (an error status, no answer) still uses up the budget.
 * 43. A spent key stops the browser route of a "browser then key" project, or fails it without
 *     naming the connection, the numbers and what to do.
 * 44. Across a fallback, the tab's calls count on the key, or the key's go uncounted.
 *
 * And a key that fails before it is chosen, after the browser was passed over:
 *
 * 45. The outcome keeps the browser as the route the operation ran on, with the browser's account
 *     and the built-in row's usage, beside the key's error; and loses why the browser was passed
 *     over. The key's budget is spent, it waits out Onshape's limit, or it was removed.
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  OnshapeConnectionHost,
  OnshapeDocumentId,
  OnshapeWorkspaceId,
  onshapeProjectAccess,
  type OnshapeAccessMode,
  type OnshapeFallbackReason,
  type OnshapeConnectionError,
  type OnshapeConnectionId,
  type OnshapeProjectSource,
} from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CadProgressReporter, type OnshapeOperationRoute } from "../cad/CadOperationProgress.ts";
import * as ServerConfig from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { OnshapeInitiatingBrowser } from "./OnshapeBrowserAccess.ts";
import { onshapeBulkTessellationProfile } from "./OnshapeBulkAcquisition.ts";
import * as OnshapeCadRoots from "./OnshapeCadRoots.ts";
import * as OnshapeConnections from "./OnshapeConnections.ts";
import * as OnshapeRequestSigner from "./OnshapeRequestSigner.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";
import {
  FAKE_RELAY_SECRET,
  fakeRelay as relayAt,
  type FakeRelayCall,
} from "./testFixtures/fakeRelay.ts";

const HOST = "https://cad.onshape.com";
const DOCUMENT_ID = "aaaaaaaaaaaaaaaaaaaaaaaa";
const WORKSPACE_ID = "bbbbbbbbbbbbbbbbbbbbbbbb";
const ELEMENTS_PATH = `/api/v17/documents/d/${DOCUMENT_ID}/w/${WORKSPACE_ID}/elements`;
const SESSIONINFO_URL = `${HOST}/api/v17/users/sessioninfo`;
/** A read of the document's element list. */
const documentRead = { path: ELEMENTS_PATH, query: "withThumbnails=false" };
/** An operation's first read, for a project saved on `connectionId`. */
const firstRead = (connectionId: OnshapeConnectionId) => ({
  host: HOST,
  order: OnshapeConnections.onshapeAccessOrder({ connectionId, host: HOST }),
  ...documentRead,
});
/** What an operation's handle says of the access it runs on: a tab's, or a key's. */
const THROUGH_TAB = "unmetered";
const ON_KEY = "metered";
const key = { name: "Team CAD", host: "cad.onshape.com", accessKeyId: "access", secretKey: "s" };
const BROWSER_PROFILE = onshapeBulkTessellationProfile(THROUGH_TAB);

/** A tab's answer by what is asked: Onshape's sign-in check, or anything about the document. */
const tab =
  (answers: { readonly session: number; readonly document: number }) => (call: FakeRelayCall) =>
    call.url === SESSIONINFO_URL ? answers.session : answers.document;
const signedIn = tab({ session: 200, document: 200 });
/** Who a tab below is signed in as, as Onshape's `sessioninfo` names it, unless a test says. */
const TAB_USER = { id: "tab-user-id", name: "Tab User" };
/**
 * A browser (`fakeRelay` in `testFixtures`) whose tab, when `sessioninfo` answers 200, is signed
 * in as `TAB_USER`, as Onshape answers: with the user's id.
 */
const fakeRelay: typeof relayAt = (status, options) =>
  relayAt(status, {
    user: () => TAB_USER.id,
    ...options,
    body:
      options?.body ??
      ((call) => (call.url === SESSIONINFO_URL ? TAB_USER : { via: options?.name ?? "relay" })),
  });

const makeHarness = () => {
  /** Calls that went straight to Onshape, which answers `directStatus`. */
  const direct: Array<{ readonly url: string; readonly authorization: string | null }> = [];
  const state: { directStatus: number; directRetryAfter?: string } = { directStatus: 200 };
  const logs: string[] = [];
  /** What the operation was told: its route, and each call counted for it. */
  const reported = { routes: [] as OnshapeOperationRoute[], apiCalls: 0 };
  const onshape = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      direct.push({
        url: input instanceof Request ? input.url : String(input),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return new Response(JSON.stringify({ via: "api-key" }), {
        status: state.directStatus,
        headers: {
          "content-type": "application/json",
          ...(state.directRetryAfter ? { "retry-after": state.directRetryAfter } : {}),
        },
      });
    },
    { preconnect: () => {} },
  );
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, onshape)),
  );
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-route-test-" });
  const directTransport = OnshapeTransport.layer.pipe(Layer.provide(http));
  const dependencies = Layer.mergeAll(
    SqlitePersistenceMemory,
    ServerSecretStore.layer.pipe(Layer.provide(config)),
    directTransport,
    // No relay in the bootstrap: this server is one the desktop app started.
    OnshapeTransport.layerBrowserSession.pipe(
      Layer.provide(directTransport),
      Layer.provide(config),
    ),
    OnshapeRequestSigner.layer,
  );
  const connections = OnshapeConnections.layer.pipe(Layer.provide(dependencies));
  const capture = Logger.layer(
    [Logger.map(Logger.formatStructured, (entry) => void logs.push(JSON.stringify(entry)))],
    { mergeWithExisting: false },
  );
  return {
    direct,
    state,
    logs,
    reported,
    layer: Layer.mergeAll(
      dependencies,
      connections,
      OnshapeCadRoots.layer.pipe(Layer.provide(connections)),
      capture,
    ),
    /** Runs `operation` as a tracked CAD operation runs, so what it reports can be read. */
    tracked: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      operation.pipe(
        Effect.provideService(CadProgressReporter, {
          step: () => Effect.void,
          apiCall: Effect.sync(() => void reported.apiCalls++),
          route: (route) => Effect.sync(() => void reported.routes.push(route)),
        }),
      ),
  };
};

const services = Effect.all({
  connections: OnshapeConnections.OnshapeConnections,
  session: OnshapeTransport.OnshapeBrowserSession,
});
const offer = (relay: { readonly socketPath: string; readonly secret: string }) =>
  Effect.flatMap(OnshapeTransport.OnshapeBrowserSession, (session) =>
    session.register({ socket: relay.socketPath, secret: relay.secret }),
  );

it.layer(NodeServices.layer)("an API-key project", (it) => {
  it.effect("runs through a tab that can read the document: unsigned and unmetered", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);
      yield* offer(relay);

      const started = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));

      assert.equal(started.fetchProfile, THROUGH_TAB);
      assert.deepEqual(started.body, { via: "relay" });
      // The operation's later reads name the connection it was given.
      yield* harness.tracked(started.readBinary(documentRead));
      // Onshape itself heard only the key's verification, when it was saved.
      assert.lengthOf(harness.direct, 1);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
      // The sign-in check, then the first read once (5), then the later read.
      assert.deepEqual(
        relay.calls.map((call) => new URL(call.url).pathname),
        ["/api/v17/users/sessioninfo", ELEMENTS_PATH, ELEMENTS_PATH],
      );
      for (const call of relay.calls) {
        assert.isUndefined(call.headers.authorization);
        assert.isUndefined(call.headers["on-nonce"]);
      }
      assert.deepEqual(harness.reported.routes, [
        {
          chosen: true,
          route: "browser-session",
          connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
          account: TAB_USER,
        },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fetches with the browser's profile on the tab, and the key's on the key", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections, session } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);
      yield* offer(relay);
      const throughTab = yield* connections.begin(firstRead(saved.connectionId));
      yield* session.remove(relay.socketPath);
      const withKey = yield* connections.begin(firstRead(saved.connectionId));

      // The importer picks its tolerances, concurrency and geometry key from this alone.
      assert.equal(onshapeBulkTessellationProfile(throughTab.fetchProfile), BROWSER_PROFILE);
      assert.notEqual(onshapeBulkTessellationProfile(withKey.fetchProfile), BROWSER_PROFILE);
      assert.equal(throughTab.fetchProfile, THROUGH_TAB);
      assert.equal(withKey.fetchProfile, ON_KEY);
    }).pipe(Effect.provide(harness.layer));
  });

  const cannot: ReadonlyArray<{
    readonly name: string;
    /** What the browser side is, if anything. `tabCalls` is how many calls reach a tab. */
    readonly browser: null | {
      readonly status: Parameters<typeof fakeRelay>[0];
      readonly noTab?: boolean;
      readonly gone?: boolean;
      readonly secret?: string;
    };
    /** Why the operation's outcome says it passed over the browser. */
    readonly reason: OnshapeFallbackReason;
  }> = [
    { name: "no relay", browser: null, reason: "no-browser" },
    {
      name: "a tab signed out of a private document",
      browser: { status: tab({ session: 204, document: 401 }) },
      reason: "signed-out",
    },
    {
      name: "a tab signed out of a public document, which it can list",
      browser: { status: tab({ session: 204, document: 200 }) },
      reason: "signed-out",
    },
    {
      name: "a tab whose session Onshape refuses for this document",
      browser: { status: tab({ session: 200, document: 401 }) },
      reason: "refused",
    },
    {
      name: "another Onshape user's tab, forbidden this document",
      browser: { status: tab({ session: 200, document: 403 }) },
      reason: "refused",
    },
    {
      name: "another Onshape user's tab, shown no such document",
      browser: { status: tab({ session: 200, document: 404 }) },
      reason: "failed",
    },
    {
      name: "a browser with no Onshape tab",
      browser: { status: 200, noTab: true },
      reason: "no-tab",
    },
    { name: "a host that is gone", browser: { status: 200, gone: true }, reason: "no-browser" },
    {
      name: "a host that refuses the secret",
      browser: { status: 200, secret: "another" },
      reason: "no-browser",
    },
  ];
  for (const { name, browser, reason } of cannot)
    it.effect(`runs on its key, signed and counted, with ${name}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections, session } = yield* services;
        const saved = yield* connections.create(key);
        if (browser) {
          const relay = yield* fakeRelay(browser.status, { noTab: () => browser.noTab === true });
          yield* session.register({
            socket: relay.socketPath,
            secret: browser.secret ?? relay.secret,
          });
          if (browser.gone) yield* relay.close;
        }

        const started = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));

        assert.equal(started.fetchProfile, ON_KEY);
        assert.deepEqual(started.body, { via: "api-key" });
        // The verification when the key was saved, then the first read, once (5).
        assert.lengthOf(harness.direct, 2);
        assert.equal(harness.direct[1]!.url, `${HOST}${ELEMENTS_PATH}?withThumbnails=false`);
        assert.match(harness.direct[1]!.authorization ?? "", /^On access:HmacSHA256:/);
        assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
        // Only the key's call is the operation's: what the tab was asked is not.
        assert.equal(harness.reported.apiCalls, 1);
        // The access it ran on, and why it passed over the browser: never silent.
        assert.deepEqual(harness.reported.routes.at(-1), {
          chosen: true,
          route: "api-key",
          connectionId: saved.connectionId,
          connectionName: key.name,
          // Onshape refused the tab's account, which the outcome names.
          fallback: {
            from: "browser-session",
            reason,
            ...(reason === "refused" ? { account: TAB_USER } : {}),
          },
        });
      }).pipe(Effect.provide(harness.layer));
    });

  it.effect("fails when its browser goes mid-operation, and decides again next time", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);
      yield* offer(relay);
      const started = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));
      assert.equal(started.fetchProfile, THROUGH_TAB);

      yield* relay.close;
      const json = yield* started.readJson(documentRead).pipe(Effect.asVoid, Effect.flip);
      const binary = yield* started.readBinary(documentRead).pipe(Effect.flip);

      // The failure says the browser went away. Nothing went to Onshape with the key.
      for (const failure of [json, binary])
        assert.deepEqual(
          failure._tag === "OnshapeBrowserUnavailableError" && failure.reason,
          "gone",
        );
      assert.lengthOf(harness.direct, 1);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);

      const next = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));
      assert.equal(next.fetchProfile, ON_KEY);
      assert.deepEqual(
        harness.reported.routes.map(({ route }) => route),
        ["browser-session", "api-key"],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("on an enterprise Onshape host never goes to a relay", () => {
    const harness = makeHarness();
    const enterprise = "https://acme.onshape.com";
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create({ ...key, host: enterprise });
      yield* offer(relay);

      const started = yield* connections.begin({
        ...firstRead(saved.connectionId),
        host: enterprise,
      });

      assert.equal(started.fetchProfile, ON_KEY);
      assert.lengthOf(relay.calls, 0);
      assert.isTrue(harness.direct[1]!.url.startsWith(`${enterprise}/api/v17/documents/`));
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("on an enterprise Onshape host is key only, with no browser to pass over", () => {
    const harness = makeHarness();
    const enterprise = OnshapeConnectionHost.make("https://acme.onshape.com");
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create({ ...key, host: enterprise });
      // Saved with a key before modes existed: no mode of its own.
      const source = { connectionId: saved.connectionId, host: enterprise };
      assert.deepEqual(onshapeProjectAccess(source), {
        mode: "key-only",
        connectionId: saved.connectionId,
      });

      yield* harness.tracked(
        connections.begin({
          ...documentRead,
          host: enterprise,
          order: OnshapeConnections.onshapeAccessOrder(source),
        }),
      );
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: true,
        route: "api-key",
        connectionId: saved.connectionId,
        connectionName: key.name,
      });

      // Its spent key says what can be done there: raise the limit, and not the browser.
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 2 });
      const failure = yield* connections
        .begin({
          ...documentRead,
          host: enterprise,
          order: OnshapeConnections.onshapeAccessOrder(source),
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag === "OnshapeApiBudgetError" && failure.host, enterprise);
      assert.notInclude(failure.message, "browser");
      assert.match(failure.message, /Raise its limit in Settings\.$/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("has its catalog read by the route that was decided", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const roots = yield* OnshapeCadRoots.OnshapeCadRoots;
      // A tab that lists the document's elements without their revisions, so discovery goes on
      // to read the document's revision.
      const relay = yield* fakeRelay(signedIn, {
        body: (call) =>
          call.url === SESSIONINFO_URL
            ? TAB_USER
            : call.url.includes("/elements")
              ? [{ id: "c".repeat(24), name: "Arm", elementType: "ASSEMBLY" }]
              : { microversion: "d".repeat(24) },
      });
      const saved = yield* connections.create(key);
      yield* offer(relay);
      const source: OnshapeProjectSource = {
        connectionId: saved.connectionId,
        host: OnshapeConnectionHost.make(HOST),
        documentId: OnshapeDocumentId.make(DOCUMENT_ID),
        workspaceType: "w",
        workspaceId: OnshapeWorkspaceId.make(WORKSPACE_ID),
        configuration: "",
      };

      const catalog = yield* roots.discover(source);

      assert.deepEqual(
        catalog.roots.map((root) => root.name),
        ["Arm"],
      );
      assert.deepEqual(
        relay.calls.map((call) => new URL(call.url).pathname.split("/").at(-1)),
        ["sessioninfo", "elements", "currentmicroversion"],
      );
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a project made in the sidebar", (it) => {
  const builtIn = firstRead(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);

  it.effect("with no browser, spends nothing on the one saved key and says what to do", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);

      const error = yield* harness.tracked(connections.begin(builtIn)).pipe(Effect.flip);

      assert.equal(error._tag, "OnshapeBrowserUnavailableError");
      assert.match(
        error.message,
        /Open the document in Onshape in a browser that has the extension/,
      );
      // Only the key's own verification, when it was saved.
      assert.lengthOf(harness.direct, 1);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
      assert.deepEqual(harness.reported.routes, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reads through a signed-out tab that can list the document, as before", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(tab({ session: 204, document: 200 }));
      yield* offer(relay);

      const started = yield* connections.begin(builtIn);

      assert.equal(started.fetchProfile, THROUGH_TAB);
      // With no key to choose instead, a signed-out tab is still used.
      assert.deepEqual(
        relay.calls.map((call) => new URL(call.url).pathname),
        ["/api/v17/users/sessioninfo", ELEMENTS_PATH],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("with a signed-out tab and no saved key, keeps the advice to sign in", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      yield* offer(yield* fakeRelay(tab({ session: 204, document: 401 })));
      const error = yield* connections.begin(builtIn).pipe(Effect.flip);
      assert.equal(error._tag, "OnshapeBrowserRefusedError");
      assert.match(error.message, /^Sign in to Onshape in this browser tab/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("with a browser that has no Onshape tab and no saved key, says to open one", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      yield* offer(yield* fakeRelay(200, { noTab: () => true }));
      const error = yield* connections.begin(builtIn).pipe(Effect.flip);
      assert.equal(error._tag, "OnshapeResponseError");
      assert.match(error.message, /Open the document in Onshape/);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("with a signed-out tab and one saved key, reads through the tab", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      yield* connections.create(key);
      yield* offer(yield* fakeRelay(tab({ session: 204, document: 200 })));
      assert.equal((yield* connections.begin(builtIn)).fetchProfile, THROUGH_TAB);
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("each reason the browser cannot serve, in each mode", (it) => {
  type Browser = {
    readonly status: Parameters<typeof fakeRelay>[0];
    readonly noTab?: boolean;
    readonly gone?: boolean;
  } | null;
  const rows: ReadonlyArray<{
    readonly name: string;
    readonly browser: Browser;
    /** "browser then key": the key, passed over for this reason, or the failure. */
    readonly thenKey:
      | { readonly reason: OnshapeFallbackReason }
      | { readonly fails: OnshapeConnectionError["_tag"] };
    /** "browser only": the failure, or that the tab is used. */
    readonly browserOnly: OnshapeConnectionError["_tag"];
  }> = [
    {
      name: "no browser registered",
      browser: null,
      thenKey: { reason: "no-browser" },
      browserOnly: "OnshapeBrowserUnavailableError",
    },
    {
      name: "no tab for it",
      browser: { status: 200, noTab: true },
      thenKey: { reason: "no-tab" },
      browserOnly: "OnshapeResponseError",
    },
    {
      // Used with nothing after it: its refusal is what tells the user to sign in.
      name: "a signed-out tab",
      browser: { status: tab({ session: 204, document: 401 }) },
      thenKey: { reason: "signed-out" },
      browserOnly: "OnshapeBrowserRefusedError",
    },
    {
      name: "the browser's socket is gone",
      browser: { status: 200, gone: true },
      thenKey: { reason: "no-browser" },
      browserOnly: "OnshapeBrowserUnavailableError",
    },
    {
      name: "Onshape refused the signed-in tab this document",
      browser: { status: tab({ session: 200, document: 403 }) },
      thenKey: { reason: "refused" },
      browserOnly: "OnshapeBrowserRefusedError",
    },
    {
      name: "Onshape limited the tab",
      browser: { status: tab({ session: 200, document: 429 }) },
      thenKey: { fails: "OnshapeRateLimitError" },
      browserOnly: "OnshapeRateLimitError",
    },
  ];
  const withBrowser = (browser: Browser) =>
    Effect.gen(function* () {
      if (browser === null) return;
      const { session } = yield* services;
      const relay = yield* fakeRelay(browser.status, { noTab: () => browser.noTab === true });
      yield* session.register({ socket: relay.socketPath, secret: relay.secret });
      if (browser.gone) yield* relay.close;
    });
  const inMode = (accessMode: OnshapeAccessMode, connectionId: OnshapeConnectionId) => ({
    ...firstRead(connectionId),
    order: OnshapeConnections.onshapeAccessOrder({ connectionId, accessMode, host: HOST }),
  });

  for (const { name, browser, thenKey, browserOnly } of rows) {
    it.effect(`browser then key, ${name}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        const saved = yield* connections.create(key);
        yield* withBrowser(browser);

        const result = yield* harness
          .tracked(connections.begin(inMode("browser-then-key", saved.connectionId)))
          .pipe(Effect.result);

        if ("reason" in thenKey) {
          assert.isTrue(Result.isSuccess(result));
          assert.equal(Result.isSuccess(result) && result.success.fetchProfile, ON_KEY);
          assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
          assert.deepEqual(harness.reported.routes.at(-1)?.fallback, {
            from: "browser-session",
            reason: thenKey.reason,
            ...(thenKey.reason === "refused" ? { account: TAB_USER } : {}),
          });
        } else {
          assert.equal(Result.isFailure(result) && result.failure._tag, thenKey.fails);
          // Nothing was spent on the key.
          assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
        }
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect(`browser only, ${name}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        const saved = yield* connections.create(key);
        yield* withBrowser(browser);

        const failure = yield* connections
          .begin(inMode("browser-only", saved.connectionId))
          .pipe(Effect.flip);

        assert.equal(failure._tag, browserOnly);
        assert.isNotEmpty(failure.message);
        assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
        assert.lengthOf(harness.direct, 1);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("browser only, the sign-in check timed out", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      yield* offer(yield* fakeRelay(signedIn, { slow: { asked, answer: answer.promise } }));
      const saved = yield* connections.create(key);

      const pending = yield* connections
        .begin(inMode("browser-only", saved.connectionId))
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("5 seconds");
      const failure = yield* Fiber.join(pending);

      assert.equal(
        failure._tag === "OnshapeBrowserUnavailableError" && failure.reason,
        "not-answering",
      );
      assert.lengthOf(harness.direct, 1);
      answer.resolve();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a key that fails after the browser was passed over is the key's failure", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(tab({ session: 204, document: 200 })));
      harness.state.directStatus = 401;

      const failure = yield* harness
        .tracked(connections.begin(inMode("browser-then-key", saved.connectionId)))
        .pipe(Effect.flip);

      // The key's refusal, recorded on the key: chosen before its first request.
      assert.equal(failure._tag, "OnshapeInvalidCredentialsError");
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: true,
        route: "api-key",
        connectionId: saved.connectionId,
        connectionName: key.name,
        fallback: { from: "browser-session", reason: "signed-out" },
      });
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a key's yearly limit", (it) => {
  const keyOnly = (connectionId: OnshapeConnectionId) => ({
    ...firstRead(connectionId),
    order: OnshapeConnections.onshapeAccessOrder({
      connectionId,
      accessMode: "key-only",
      host: HOST,
    }),
  });

  it.effect("does not start an operation on a key whose limit is spent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      // The reviewer's case: the key's verification is its first call, and its limit is 1.
      const saved = yield* connections.create(key);
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 1 });

      const failure = yield* harness
        .tracked(connections.begin(keyOnly(saved.connectionId)))
        .pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeApiBudgetError");
      if (failure._tag !== "OnshapeApiBudgetError") return;
      const year = (yield* connections.apiUsage(saved.connectionId)).year;
      assert.deepInclude(failure, {
        connectionId: saved.connectionId,
        connectionName: key.name,
        year,
        used: 1,
        limit: 1,
      });
      assert.equal(
        failure.message,
        `Team CAD has used 1 of its 1 Onshape API calls for ${year}. Raise its limit in Settings, or sync through your browser.`,
      );
      // Nothing was sent, and the count stays at the limit. The outcome names the key, not
      // chosen: nothing ran on it.
      assert.lengthOf(harness.direct, 1);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
      assert.deepEqual(harness.reported.routes, [
        { chosen: false, connectionId: saved.connectionId, connectionName: key.name },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("stops an operation at the limit, before the call past it", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 2 });

      const operation = yield* connections.begin(keyOnly(saved.connectionId));
      const failure = yield* operation.readJson(documentRead).pipe(Effect.asVoid, Effect.flip);

      assert.equal(failure._tag, "OnshapeApiBudgetError");
      assert.lengthOf(harness.direct, 2);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("lets operations at once spend no more than the limit together", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      // Room for two more calls: one operation's first read, and one read after it.
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 3 });
      const operation = yield* connections.begin(keyOnly(saved.connectionId));

      // Two reads of that operation at once, and another operation starting, for one call.
      const results = yield* Effect.all(
        [
          operation.readJson(documentRead).pipe(Effect.result),
          operation.readJson(documentRead).pipe(Effect.result),
          connections.begin(keyOnly(saved.connectionId)).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(results.filter(Result.isSuccess).length, 1);
      for (const result of results.filter(Result.isFailure))
        assert.equal(result.failure._tag, "OnshapeApiBudgetError");
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 3);
      // The verification, the first read, and the one read that fit.
      assert.lengthOf(harness.direct, 3);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("gives back a call Onshape does not bill", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 2 });

      harness.state.directStatus = 500;
      const failed = yield* connections.begin(keyOnly(saved.connectionId)).pipe(Effect.flip);
      assert.equal(failed._tag, "OnshapeNetworkError");
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);

      // The call is still there to spend.
      harness.state.directStatus = 200;
      yield* connections.begin(keyOnly(saved.connectionId));
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves the browser route open, and without a browser says what to do", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections, session } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 1 });
      yield* offer(relay);

      const throughTab = yield* connections.begin(firstRead(saved.connectionId));
      assert.equal(throughTab.fetchProfile, THROUGH_TAB);

      yield* session.remove(relay.socketPath);
      const failure = yield* harness
        .tracked(connections.begin(firstRead(saved.connectionId)))
        .pipe(Effect.flip);
      assert.equal(failure._tag, "OnshapeApiBudgetError");
      assert.match(failure.message, /Raise its limit in Settings, or sync through your browser\./);
      assert.lengthOf(harness.direct, 1);
      // Why the browser was passed over, and the key named, not chosen (45).
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: false,
        connectionId: saved.connectionId,
        connectionName: key.name,
        fallback: { from: "browser-session", reason: "no-browser" },
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("counts the key's calls on the key, and the tab's never, across a fallback", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      // Signed in, and refused this document: the operation goes on to the key.
      const relay = yield* fakeRelay(tab({ session: 200, document: 403 }));
      const saved = yield* connections.create(key);
      yield* offer(relay);

      const operation = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));
      yield* harness.tracked(operation.readJson(documentRead));

      assert.equal(operation.fetchProfile, ON_KEY);
      // The verification, the first read and one more, all on the key.
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 3);
      // The tab's sign-in check counts on the browser's own row, and not for the operation.
      assert.equal((yield* connections.apiUsage(BROWSER_SESSION_ONSHAPE_CONNECTION_ID)).used, 1);
      assert.equal(harness.reported.apiCalls, 2);
      assert.lengthOf(relay.calls, 2);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a key that fails before it is chosen", (it) => {
  const ADA = { id: "ada-onshape-id", name: "Ada Lovelace" };
  /** A tab signed in as Ada, which Onshape refuses this document. */
  const refusing = () =>
    fakeRelay((call) => (call.url === SESSIONINFO_URL ? 200 : 403), {
      user: () => ADA.id,
      body: (call) => (call.url === SESSIONINFO_URL ? ADA : { via: "relay" }),
    });

  it.effect("its budget spent: the outcome names the key, and why the browser was passed", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* connections.setApiLimit({ connectionId: saved.connectionId, limit: 1 });
      yield* offer(yield* refusing());

      const failure = yield* harness
        .tracked(connections.begin(firstRead(saved.connectionId)))
        .pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeApiBudgetError");
      // Not the browser: the key, not chosen, and the browser passed over with its account.
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: false,
        connectionId: saved.connectionId,
        connectionName: key.name,
        fallback: { from: "browser-session", reason: "refused", account: ADA },
      });
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("in its wait, with no browser: the outcome names the key, not chosen", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      harness.state.directStatus = 429;
      harness.state.directRetryAfter = "30";
      yield* connections.begin(firstRead(saved.connectionId)).pipe(Effect.flip);
      const calls = harness.direct.length;

      const failure = yield* harness
        .tracked(connections.begin(firstRead(saved.connectionId)))
        .pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeRateLimitError");
      assert.lengthOf(harness.direct, calls);
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: false,
        connectionId: saved.connectionId,
        connectionName: key.name,
        fallback: { from: "browser-session", reason: "no-browser" },
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("removed: the outcome still says why the browser was passed over", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* connections.remove({ connectionId: saved.connectionId });
      yield* offer(yield* refusing());

      const failure = yield* harness
        .tracked(connections.begin(firstRead(saved.connectionId)))
        .pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeConnectionNotFoundError");
      assert.deepEqual(harness.reported.routes.at(-1), {
        chosen: false,
        connectionId: saved.connectionId,
        fallback: { from: "browser-session", reason: "refused", account: ADA },
      });
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("the project's choice of access", (it) => {
  const project = (accessMode: OnshapeAccessMode, connectionId: OnshapeConnectionId) => ({
    ...firstRead(connectionId),
    order: OnshapeConnections.onshapeAccessOrder({ connectionId, accessMode, host: HOST }),
  });

  it.effect("key only: never asks a browser that could serve it", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);
      yield* offer(relay);

      const started = yield* connections.begin(project("key-only", saved.connectionId));

      assert.equal(started.fetchProfile, ON_KEY);
      assert.lengthOf(relay.calls, 0);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("browser then key: falls back to the key it names, and no other", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const other = yield* connections.create(key);
      const named = yield* connections.create({ ...key, name: "Named", accessKeyId: "named" });

      const started = yield* connections.begin(project("browser-then-key", named.connectionId));

      assert.equal(started.fetchProfile, ON_KEY);
      assert.match(harness.direct.at(-1)!.authorization ?? "", /^On named:HmacSHA256:/);
      assert.equal((yield* connections.apiUsage(other.connectionId)).used, 1);
      assert.equal((yield* connections.apiUsage(named.connectionId)).used, 2);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a document the tab is refused part way through", (it) => {
  /** A read an operation makes after its first: the geometry of a Part Studio. */
  const geometry = (documentId = DOCUMENT_ID, query = "") => ({
    path: `/api/v17/partstudios/d/${documentId}/m/${"e".repeat(24)}/e/${"f".repeat(24)}/gltf`,
    query,
  });
  /** A signed-in tab that reads everything but geometry, which it answers `status`. */
  const noGeometry =
    (status: () => number) =>
    (call: FakeRelayCall): number =>
      call.url.includes("/gltf") ? status() : 200;
  /** The operation's first read on the route `begin` picks, and where it went. */
  const route = (connectionId: OnshapeConnectionId) =>
    Effect.flatMap(OnshapeConnections.OnshapeConnections, (connections) =>
      Effect.map(connections.begin(firstRead(connectionId)), (started) =>
        started.fetchProfile === THROUGH_TAB ? "browser-session" : "api-key",
      ),
    );
  /** One operation through the tab that fails at its geometry read. Gives the failure's tag. */
  const failPartWay = (connectionId: OnshapeConnectionId, read = geometry) =>
    Effect.gen(function* () {
      const connections = yield* OnshapeConnections.OnshapeConnections;
      const started = yield* connections.begin(firstRead(connectionId));
      assert.equal(started.fetchProfile, THROUGH_TAB);
      const failure = yield* started.readBinary(read()).pipe(Effect.flip);
      return failure._tag;
    });

  it.effect("fails once through the tab, then runs on the key, counted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(noGeometry(() => 403));
      const saved = yield* connections.create(key);
      yield* offer(relay);

      assert.equal(yield* failPartWay(saved.connectionId), "OnshapeBrowserRefusedError");
      const tabCalls = relay.calls.length;
      const started = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));

      assert.equal(started.fetchProfile, ON_KEY);
      assert.deepEqual(started.body, { via: "api-key" });
      // The tab is asked who it is, as the refusal is for that account, and nothing about the
      // document. The key's read is signed and counted.
      assert.deepEqual(
        relay.calls.slice(tabCalls).map((call) => call.url),
        [SESSIONINFO_URL],
      );
      assert.match(harness.direct.at(-1)!.authorization ?? "", /^On access:HmacSHA256:/);
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 2);
      // The fallback is recorded, never silent.
      assert.deepEqual(harness.reported.routes, [
        {
          chosen: true,
          route: "api-key",
          connectionId: saved.connectionId,
          connectionName: key.name,
          fallback: { from: "browser-session", reason: "refused-before", account: TAB_USER },
        },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("remembers a 401 as it does a 403", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(noGeometry(() => 401)));

      assert.equal(yield* failPartWay(saved.connectionId), "OnshapeBrowserRefusedError");
      assert.equal(yield* route(saved.connectionId), "api-key");
    }).pipe(Effect.provide(harness.layer));
  });

  for (const [name, status, tag] of [
    ["Onshape answers 500", 500, "OnshapeNetworkError"],
    ["one part answers 404", 404, "OnshapeNetworkError"],
  ] as const)
    it.effect(`stays on the tab when ${name}, which is no refusal`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        const saved = yield* connections.create(key);
        yield* offer(yield* fakeRelay(noGeometry(() => status)));

        assert.equal(yield* failPartWay(saved.connectionId), tag);
        assert.equal(yield* route(saved.connectionId), "browser-session");
        assert.lengthOf(harness.direct, 1);
      }).pipe(Effect.provide(harness.layer));
    });

  it.effect("stays on the tab when the browser lost its Onshape tab part way", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      let noTab = false;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(signedIn, { noTab: () => noTab }));
      const started = yield* connections.begin(firstRead(saved.connectionId));
      noTab = true;
      const failure = yield* started.readBinary(geometry()).pipe(Effect.flip);
      assert.equal(failure._tag, "OnshapeResponseError");

      // The user opens the document again.
      noTab = false;
      assert.equal(yield* route(saved.connectionId), "browser-session");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is still tried through the tab when there is no key to use instead", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const relay = yield* fakeRelay(noGeometry(() => 403));
      yield* offer(relay);

      const failure = yield* failPartWay(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
      const tabCalls = relay.calls.length;

      assert.equal(failure, "OnshapeBrowserRefusedError");
      assert.equal(yield* route(BROWSER_SESSION_ONSHAPE_CONNECTION_ID), "browser-session");
      assert.isAbove(relay.calls.length, tabCalls);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is tried through the tab again once the time has passed", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(noGeometry(() => 403)));
      yield* failPartWay(saved.connectionId);

      yield* TestClock.adjust(
        Duration.millis(OnshapeConnections.BROWSER_REFUSAL_MEMORY_MS - 1_000),
      );
      assert.equal(yield* route(saved.connectionId), "api-key");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* route(saved.connectionId), "browser-session");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is tried through the tab again once a browser registers", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const relay = yield* fakeRelay(noGeometry(() => 403));
      const saved = yield* connections.create(key);
      yield* offer(relay);
      yield* failPartWay(saved.connectionId);
      assert.equal(yield* route(saved.connectionId), "api-key");

      // The host registers at each `open_backend`: the user opened the extension again.
      yield* offer(relay);
      assert.equal(yield* route(saved.connectionId), "browser-session");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("leaves another document on the tab", () => {
    const harness = makeHarness();
    const other = "9".repeat(24);
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(noGeometry(() => 403)));
      yield* failPartWay(saved.connectionId);

      const started = yield* connections.begin({
        ...firstRead(saved.connectionId),
        path: ELEMENTS_PATH.replace(DOCUMENT_ID, other),
      });
      assert.equal(started.fetchProfile, THROUGH_TAB);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is remembered when the part that was refused is a linked document's", () => {
    const harness = makeHarness();
    const linked = "8".repeat(24);
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay(noGeometry(() => 403)));

      // The importer reads a linked part at its own document, and names the one being synced.
      yield* failPartWay(saved.connectionId, () =>
        geometry(linked, `linkDocumentId=${DOCUMENT_ID}`),
      );
      assert.equal(yield* route(saved.connectionId), "api-key");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is not remembered for a refusal of its first read", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      let document = 403;
      const saved = yield* connections.create(key);
      yield* offer(yield* fakeRelay((call) => (call.url === SESSIONINFO_URL ? 200 : document)));

      // Another Onshape user's tab: the operation runs on the key by itself.
      assert.equal(yield* route(saved.connectionId), "api-key");
      // The user signs in as someone who may read it.
      document = 200;
      assert.equal(yield* route(saved.connectionId), "browser-session");
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a tab that does not answer the sign-in check", (it) => {
  it.effect("is given 5 seconds, and then the operation runs on the key", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const relay = yield* fakeRelay(signedIn, { slow: { asked, answer: answer.promise } });
      const saved = yield* connections.create(key);
      yield* offer(relay);

      const pending = yield* connections
        .begin(firstRead(saved.connectionId))
        .pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("4 seconds");
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const started = yield* Fiber.join(pending);

      assert.equal(started.fetchProfile, ON_KEY);
      assert.deepEqual(started.body, { via: "api-key" });
      // Only the check went to the tab. The first read did not wait on it too.
      assert.deepEqual(
        relay.calls.map((call) => call.url),
        [SESSIONINFO_URL],
      );
      // Lets the relay's server close.
      answer.resolve();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("is waited for while it is only slow", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const relay = yield* fakeRelay(signedIn, { slow: { asked, answer: answer.promise } });
      const saved = yield* connections.create(key);
      yield* offer(relay);

      const pending = yield* connections
        .begin(firstRead(saved.connectionId))
        .pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("4 seconds");
      answer.resolve();
      const started = yield* Fiber.join(pending);

      assert.equal(started.fetchProfile, THROUGH_TAB);
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a route Onshape limits", (it) => {
  // The fake relay answers every call with `Retry-After: 7`.

  it.effect("through the tab fails with the time to wait, spends no key, and waits it out", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      let document = 429;
      const relay = yield* fakeRelay((call) => (call.url === SESSIONINFO_URL ? 200 : document));
      const saved = yield* connections.create(key);
      yield* offer(relay);

      // The tab's first read is limited: the operation fails, and says how long to wait.
      const first = yield* harness
        .tracked(connections.begin(firstRead(saved.connectionId)))
        .pipe(Effect.flip);
      assert.deepEqual(
        first._tag === "OnshapeRateLimitError" && [first.retryAfterSeconds, first.route],
        [7, "browser-session"],
      );
      assert.equal((yield* connections.apiUsage(saved.connectionId)).used, 1);
      assert.lengthOf(relay.calls, 2);

      // Until the tab's Retry-After has passed it is not asked at all, and no key is spent.
      document = 200;
      yield* TestClock.adjust("2 seconds");
      const second = yield* connections.begin(firstRead(saved.connectionId)).pipe(Effect.flip);
      assert.equal(second._tag === "OnshapeRateLimitError" && second.retryAfterSeconds, 5);
      assert.lengthOf(relay.calls, 2);
      assert.lengthOf(harness.direct, 1);

      yield* TestClock.adjust("5 seconds");
      const third = yield* connections.begin(firstRead(saved.connectionId));
      assert.equal(third.fetchProfile, THROUGH_TAB);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("through the tab, with no key to use, says so with the time to wait", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      yield* offer(yield* fakeRelay(429));

      const error = yield* connections
        .begin(firstRead(BROWSER_SESSION_ONSHAPE_CONNECTION_ID))
        .pipe(Effect.flip);

      assert.equal(error._tag, "OnshapeRateLimitError");
      assert.equal(error._tag === "OnshapeRateLimitError" && error.retryAfterSeconds, 7);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("on the key leaves the tab free, and the key alone until its time is up", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections, session } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      const saved = yield* connections.create(key);

      // No browser yet: the operation runs on the key, which Onshape limits for 30 seconds.
      harness.state.directStatus = 429;
      harness.state.directRetryAfter = "30";
      const limited = yield* connections.begin(firstRead(saved.connectionId)).pipe(Effect.flip);
      assert.equal(limited._tag, "OnshapeRateLimitError");
      const keyCalls = harness.direct.length;

      // A browser arrives. Its tab is under no limit.
      harness.state.directStatus = 200;
      yield* offer(relay);
      const throughTab = yield* connections.begin(firstRead(saved.connectionId));
      assert.equal(throughTab.fetchProfile, THROUGH_TAB);
      assert.deepEqual(throughTab.body, { via: "relay" });

      // The key itself is still left alone: a read on it fails without a call.
      yield* session.remove(relay.socketPath);
      const still = yield* connections.begin(firstRead(saved.connectionId)).pipe(Effect.flip);
      assert.equal(still._tag, "OnshapeRateLimitError");
      assert.lengthOf(harness.direct, keyCalls);

      yield* TestClock.adjust("30 seconds");
      const after = yield* connections.begin(firstRead(saved.connectionId));
      assert.equal(after.fetchProfile, ON_KEY);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("an operation through the browser", (it) => {
  const ADA = { id: "ada-onshape-id", name: "Ada Lovelace", email: "ada@example.com" };
  const GRACE = { id: "grace-onshape-id", name: "Grace Hopper", email: "grace@example.com" };
  type Account = typeof ADA;
  /**
   * A browser's tab signed in as `user()`, which answers `sessioninfo` as Onshape does. Onshape
   * lets it read the document while `reads(user)`, and its geometry while `geometry(user)`, and
   * otherwise answers 401 signed out and 403 signed in.
   */
  const browser = (
    user: () => Account | null,
    options: Parameters<typeof relayAt>[1] & {
      readonly reads?: (user: Account | null) => boolean;
      readonly geometry?: (user: Account | null) => boolean;
    } = {},
  ) => {
    const { reads, geometry, ...relay } = options;
    const allowed = (call: FakeRelayCall) =>
      (reads?.(user()) ?? true) && (!call.url.includes("/gltf") || (geometry?.(user()) ?? true));
    const status = (call: FakeRelayCall) => {
      if (call.url === SESSIONINFO_URL) return user() === null ? 204 : 200;
      if (allowed(call)) return 200;
      return user() === null ? 401 : 403;
    };
    return relayAt(status, {
      ...relay,
      user: () => user()?.id ?? null,
      body: (call) =>
        call.url === SESSIONINFO_URL ? (user() ?? {}) : { via: options.name ?? "relay" },
    });
  };
  /** Runs `effect` as a request from the page whose host owns `relay`, or from the desktop. */
  const from =
    (relay: { readonly id: string } | null) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, OnshapeInitiatingBrowser, relay?.id ?? null);
  const inMode = (accessMode: OnshapeAccessMode, connectionId: OnshapeConnectionId) => ({
    ...firstRead(connectionId),
    order: OnshapeConnections.onshapeAccessOrder({ connectionId, accessMode, host: HOST }),
  });
  const builtIn = firstRead(BROWSER_SESSION_ONSHAPE_CONNECTION_ID);
  const onlyAda = (user: Account | null) => user?.id === ADA.id;
  const geometryRead = {
    path: `/api/v17/partstudios/d/${DOCUMENT_ID}/m/${"e".repeat(24)}/e/${"f".repeat(24)}/gltf`,
    query: "",
  };

  it.effect("runs in one browser only, and records the account it ran as", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      let tabOpen = true;
      const first = yield* browser(() => ADA, { name: "first", noTab: () => !tabOpen });
      const second = yield* browser(() => ADA, { name: "second" });
      const saved = yield* connections.create(key);
      // The most recent browser is asked first.
      yield* offer(second);
      yield* offer(first);

      const operation = yield* harness.tracked(connections.begin(firstRead(saved.connectionId)));
      yield* operation.readBinary(geometryRead);
      // The first browser loses its tab. The call fails there, and the second is not asked.
      tabOpen = false;
      const failure = yield* operation.readBinary(geometryRead).pipe(Effect.flip);

      assert.deepEqual(operation.body, { via: "first" });
      assert.lengthOf(second.calls, 0);
      assert.equal(failure._tag, "OnshapeResponseError");
      // Every call of the operation named the browser and the user.
      for (const call of first.calls.slice(1)) {
        assert.equal(call.headers["x-cadsense-relay-id"], first.id);
        assert.equal(call.headers["x-cadsense-onshape-user"], ADA.id);
      }
      assert.deepEqual(harness.reported.routes, [
        {
          chosen: true,
          route: "browser-session",
          connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
          account: ADA,
        },
      ]);
      // Nothing went to Onshape with the key but its verification.
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails when its browser goes, and never goes on in another or on the key", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const first = yield* browser(() => ADA, { name: "first" });
      const saved = yield* connections.create(key);
      yield* offer(first);
      const operation = yield* connections.begin(firstRead(saved.connectionId));

      // Another browser arrives, and the first goes away.
      const second = yield* browser(() => ADA, { name: "second" });
      yield* offer(second);
      yield* first.close;
      const failure = yield* operation.readBinary(geometryRead).pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeBrowserUnavailableError");
      assert.match(failure.message, /no longer connected/);
      assert.lengthOf(second.calls, 0);
      assert.lengthOf(harness.direct, 1);
      // The next operation chooses again.
      assert.deepEqual((yield* connections.begin(firstRead(saved.connectionId))).body, {
        via: "second",
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("fails when its browser signs in as someone else, and makes no call", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      let user: typeof ADA | null = ADA;
      const relay = yield* browser(() => user);
      const saved = yield* connections.create(key);
      yield* offer(relay);
      const operation = yield* connections.begin(firstRead(saved.connectionId));
      const calls = relay.calls.length;

      user = { id: "grace-onshape-id", name: "Grace Hopper", email: "grace@example.com" };
      const failure = yield* operation.readBinary(geometryRead).pipe(Effect.flip);

      assert.equal(
        failure._tag === "OnshapeBrowserUnavailableError" && failure.reason,
        "wrong-user",
      );
      assert.deepEqual(relay.wrongUser, [ADA.id]);
      assert.lengthOf(relay.calls, calls);
      assert.lengthOf(harness.direct, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const last of ["ada", "grace"] as const)
    it.effect(`started from a page, runs in that page's browser, ${last} registered last`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        const ada = yield* browser(() => ADA, { name: "ada" });
        const grace = yield* browser(() => GRACE, { name: "grace" });
        for (const relay of last === "ada" ? [grace, ada] : [ada, grace]) yield* offer(relay);

        const byAda = yield* harness.tracked(from(ada)(connections.begin(builtIn)));
        const byGrace = yield* harness.tracked(from(grace)(connections.begin(builtIn)));

        assert.deepEqual(byAda.body, { via: "ada" });
        assert.deepEqual(byGrace.body, { via: "grace" });
        assert.deepEqual(
          harness.reported.routes.map((route) => route.account),
          [ADA, GRACE],
        );
        // Each browser was asked who it is and the first read, for its own operation only.
        assert.lengthOf(ada.calls, 2);
        assert.lengthOf(grace.calls, 2);
      }).pipe(Effect.provide(harness.layer));
    });

  it.effect("started from a page, is refused what only another browser's account can read", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      const ada = yield* browser(() => ADA, { name: "ada", reads: onlyAda });
      const grace = yield* browser(() => GRACE, { name: "grace", reads: onlyAda });
      yield* offer(grace);
      yield* offer(ada);

      const browserOnly = yield* from(grace)(
        connections.begin(inMode("browser-only", saved.connectionId)),
      ).pipe(Effect.flip);
      const thenKey = yield* harness.tracked(
        from(grace)(connections.begin(inMode("browser-then-key", saved.connectionId))),
      );

      assert.equal(browserOnly._tag, "OnshapeBrowserRefusedError");
      assert.deepEqual(
        browserOnly._tag === "OnshapeBrowserRefusedError" && browserOnly.account,
        GRACE,
      );
      assert.equal(thenKey.fetchProfile, ON_KEY);
      assert.deepEqual(harness.reported.routes.at(-1)?.fallback, {
        from: "browser-session",
        reason: "refused",
        account: GRACE,
      });
      // Ada's browser was never asked, not even who it is.
      assert.lengthOf(ada.calls, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  const startingStates = [
    {
      name: "signed out",
      user: null,
      noTab: false,
      gone: false,
      reason: "signed-out",
      // Used with nothing after it: its refusal is what tells the user to sign in.
      browserOnly: "OnshapeBrowserRefusedError",
    },
    {
      name: "without a tab",
      user: GRACE,
      noTab: true,
      gone: false,
      reason: "no-tab",
      browserOnly: "OnshapeResponseError",
    },
    {
      name: "gone",
      user: GRACE,
      noTab: false,
      gone: true,
      reason: "gone",
      browserOnly: "OnshapeBrowserUnavailableError",
    },
  ] as const;
  for (const starting of startingStates)
    it.effect(`started from a page whose browser is ${starting.name}, follows the mode`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        const saved = yield* connections.create(key);
        const ada = yield* browser(() => ADA, { name: "ada", reads: onlyAda });
        const started = yield* browser(() => starting.user, {
          name: "started",
          reads: onlyAda,
          noTab: () => starting.noTab,
        });
        yield* offer(started);
        yield* offer(ada);
        if (starting.gone) yield* started.close;

        const browserOnly = yield* from(started)(
          connections.begin(inMode("browser-only", saved.connectionId)),
        ).pipe(Effect.flip);
        const thenKey = yield* harness.tracked(
          from(started)(connections.begin(inMode("browser-then-key", saved.connectionId))),
        );

        assert.equal(browserOnly._tag, starting.browserOnly);
        assert.equal(thenKey.fetchProfile, ON_KEY);
        assert.equal(harness.reported.routes.at(-1)?.fallback?.reason, starting.reason);
        assert.lengthOf(ada.calls, 0);
      }).pipe(Effect.provide(harness.layer));
    });

  it.effect("started from a page, keeps its browser in a job forked from the request", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const grace = yield* browser(() => GRACE, { name: "grace" });
      const ada = yield* browser(() => ADA, { name: "ada" });
      yield* offer(grace);
      yield* offer(ada);
      // As `CadUserOperations.start` runs a sync: in a scope that outlives the request.
      const jobs = yield* Scope.make();

      const job = yield* from(grace)(Effect.forkIn(connections.begin(builtIn), jobs));
      const operation = yield* Fiber.join(job);
      yield* Scope.close(jobs, Exit.void);

      assert.deepEqual(operation.body, { via: "grace" });
      assert.lengthOf(ada.calls, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("started from the desktop, takes the most recent browser that is signed in", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const asked = yield* Deferred.make<void>();
      const answer = Promise.withResolvers<void>();
      const older = yield* browser(() => ADA, { name: "older" });
      const signedOut = yield* browser(() => null, { name: "signed-out" });
      const failing = yield* fakeRelay(500, { name: "failing" });
      const noTab = yield* browser(() => ADA, { name: "no-tab", noTab: () => true });
      const slow = yield* browser(() => ADA, {
        name: "slow",
        slow: { asked, answer: answer.promise },
      });
      for (const relay of [older, signedOut, failing, noTab, slow]) yield* offer(relay);

      const pending = yield* harness
        .tracked(from(null)(connections.begin(builtIn)))
        .pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("5 seconds");
      const operation = yield* Fiber.join(pending);

      // Past one too slow, one with no tab, one that fails and one signed out.
      assert.deepEqual(operation.body, { via: "older" });
      assert.deepEqual(harness.reported.routes.at(-1)?.account, ADA);
      for (const passed of [signedOut, failing])
        assert.deepEqual(
          passed.calls.map((call) => call.url),
          [SESSIONINFO_URL],
        );
      answer.resolve();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "started from the desktop with no browser signed in, fails with the newest's doubt",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const { connections } = yield* services;
        yield* offer(yield* fakeRelay(200, { name: "no-tab", noTab: () => true }));
        yield* offer(yield* fakeRelay(500, { name: "failing" }));

        const failure = yield* from(null)(connections.begin(builtIn)).pipe(Effect.flip);

        // The newest browser's error, not the older one's missing tab.
        assert.equal(failure._tag, "OnshapeNetworkError");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("does not take a sign-in that names no account for one", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      // Onshape answers 200, signed in, with a body that has no user id.
      const nameless = yield* relayAt(signedIn, { name: "nameless" });
      yield* offer(nameless);

      const failure = yield* from(nameless)(connections.begin(builtIn)).pipe(Effect.flip);

      assert.equal(failure._tag, "OnshapeNetworkError");
      // Only the sign-in check reached the tab.
      assert.deepEqual(
        nameless.calls.map((call) => call.url),
        [SESSIONINFO_URL],
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("remembers a refusal for the account refused, not the next one", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      // Ada may read the geometry and Grace may not: Grace is refused part way.
      let user: Account = GRACE;
      const relay = yield* browser(() => user, { geometry: onlyAda });
      yield* offer(relay);
      const started = yield* from(relay)(connections.begin(firstRead(saved.connectionId)));
      assert.equal(started.fetchProfile, THROUGH_TAB);
      const failure = yield* started.readBinary(geometryRead).pipe(Effect.flip);
      assert.equal(failure._tag, "OnshapeBrowserRefusedError");

      // Still Grace: the key, and the tab is asked who it is and nothing about the document.
      const calls = relay.calls.length;
      const again = yield* harness.tracked(
        from(relay)(connections.begin(firstRead(saved.connectionId))),
      );
      assert.equal(again.fetchProfile, ON_KEY);
      assert.deepEqual(harness.reported.routes.at(-1)?.fallback, {
        from: "browser-session",
        reason: "refused-before",
        account: GRACE,
      });
      assert.deepEqual(
        relay.calls.slice(calls).map((call) => call.url),
        [SESSIONINFO_URL],
      );

      // The browser signs in as Ada, who may: through the tab at once.
      user = ADA;
      const asAda = yield* from(relay)(connections.begin(firstRead(saved.connectionId)));
      assert.equal(asAda.fetchProfile, THROUGH_TAB);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps another browser's account on the tab after one is refused", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections } = yield* services;
      const saved = yield* connections.create(key);
      const ada = yield* browser(() => ADA, { name: "ada", geometry: onlyAda });
      const grace = yield* browser(() => GRACE, { name: "grace", geometry: onlyAda });
      yield* offer(ada);
      yield* offer(grace);
      const refused = yield* from(grace)(connections.begin(firstRead(saved.connectionId)));
      yield* refused.readBinary(geometryRead).pipe(Effect.flip);

      const byAda = yield* from(ada)(connections.begin(firstRead(saved.connectionId)));
      const byGrace = yield* from(grace)(connections.begin(firstRead(saved.connectionId)));

      assert.deepEqual(byAda.body, { via: "ada" });
      assert.equal(byGrace.fetchProfile, ON_KEY);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("the built-in connection, as relays come and go", (it) => {
  const listed = Effect.flatMap(OnshapeConnections.OnshapeConnections, (connections) =>
    Effect.map(connections.list(), ({ connections: all }) =>
      all.some((entry) => entry.connectionId === BROWSER_SESSION_ONSHAPE_CONNECTION_ID),
    ),
  );

  it.effect("is listed exactly while the server holds a relay", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const { connections, session } = yield* services;
      const relay = yield* fakeRelay(signedIn);
      assert.isFalse(yield* listed);

      yield* offer(relay);
      assert.isTrue(yield* listed);

      yield* session.remove(relay.socketPath);
      assert.isFalse(yield* listed);

      // A host that went without saying so is found out by the next call through it.
      yield* offer(relay);
      yield* relay.close;
      assert.isTrue(yield* listed);
      yield* connections
        .begin(firstRead(BROWSER_SESSION_ONSHAPE_CONNECTION_ID))
        .pipe(Effect.asVoid, Effect.flip);
      assert.isFalse(yield* listed);
    }).pipe(Effect.provide(harness.layer));
  });
});

it.layer(NodeServices.layer)("a relay's secret", (it) => {
  it.effect("reaches no log line and no error", () => {
    const harness = makeHarness();
    const secret = "the-secret-of-a-second-relay";
    return Effect.gen(function* () {
      const { connections, session } = yield* services;
      const saved = yield* connections.create(key);
      const good = yield* fakeRelay(signedIn);
      const gone = yield* fakeRelay(signedIn, { secret });
      const refusing = yield* fakeRelay(signedIn);
      yield* offer(good);
      yield* connections.begin(firstRead(saved.connectionId));
      yield* session.remove(good.socketPath);

      // Each of these relays is dropped, which is logged, and the read fails.
      yield* offer(gone);
      yield* gone.close;
      yield* session.register({ socket: refusing.socketPath, secret });
      // Through the browser only: the saved key would serve the read.
      const failure = yield* connections
        .begin({ ...firstRead(saved.connectionId), order: [{ kind: "browser-session" }] })
        .pipe(Effect.asVoid, Effect.sandbox, Effect.flip);

      assert.deepEqual(refusing.refused, [secret]);
      assert.isAbove(harness.logs.length, 0);
      const written = [...harness.logs, Cause.pretty(failure), String(Cause.squash(failure))].join(
        "\n",
      );
      for (const hidden of [secret, FAKE_RELAY_SECRET]) assert.notInclude(written, hidden);
    }).pipe(Effect.provide(harness.layer));
  });
});
