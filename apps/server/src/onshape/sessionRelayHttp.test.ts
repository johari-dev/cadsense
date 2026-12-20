/**
 * The routes a browser extension's host uses to give a running server its relay, and to take it
 * back: real requests to the router, the server's real auth, the real browser session, and
 * relays on local sockets (`testFixtures/fakeRelay.ts`).
 *
 * Ways this can fail, written before the code:
 *
 * 1. A request with no token, or a wrong one, registers a relay. Any local program could then
 *    point this server's Onshape calls at a socket of its own, and read what the server asks.
 *    The same for taking a relay away.
 * 2. A body that is not the contract's shape is accepted (no secret, an empty socket path, not
 *    JSON, an array), or it brings the request down as a 500.
 * 3. PUT answers 204 and the server's next Onshape call does not go through that relay.
 * 4. PUT on a socket the server already holds keeps the old secret, so a host that made a new
 *    one is refused its own relay's calls.
 * 5. DELETE leaves the relay, removes another host's, or fails for a socket the server no longer
 *    holds, which a host that exits after the server dropped it would see as an error.
 * 6. A relay's secret is written to a log, or sent back in an answer.
 */
import { ONSHAPE_SESSION_RELAY_PATH } from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { FetchHttpClient, HttpRouter } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as OnshapeTransport from "./OnshapeTransport.ts";
import { routeLayer } from "./sessionRelayHttp.ts";
import { FAKE_RELAY_SECRET, fakeRelay } from "./testFixtures/fakeRelay.ts";

const TOKEN = "the-desktop-token";
const read: OnshapeTransport.OnshapeTransportRequest = {
  method: "GET",
  url: "https://cad.onshape.com/api/v17/documents/a",
  headers: { Accept: "application/json" },
  responseType: "json",
};

/**
 * The routes on a server whose token is `TOKEN` and which holds no relay yet. `call` sends one
 * request, with `TOKEN` unless told otherwise, and gives the status and body text of the answer.
 */
const makeServer = Effect.gen(function* () {
  const logs: string[] = [];
  const answers: string[] = [];
  const session = yield* OnshapeTransport.makeBrowserSession().pipe(
    Effect.provide(
      OnshapeTransport.layer.pipe(
        Layer.provide(
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(
                FetchHttpClient.Fetch,
                Object.assign(
                  // A direct fetch here would mean a call escaped the relays.
                  () => Promise.reject(new Error("the browser session fetched directly")),
                  { preconnect: () => {} },
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const config = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (base) =>
      ServerConfig.make({ ...base, desktopBootstrapToken: TOKEN }),
    ),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-relay-http-" })));
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        routeLayer.pipe(
          Layer.provideMerge(Layer.succeed(OnshapeTransport.OnshapeBrowserSession, session)),
          Layer.provideMerge(EnvironmentAuth.layer),
          Layer.provideMerge(config),
          Layer.provideMerge(
            Logger.layer(
              [
                Logger.map(
                  Logger.formatStructured,
                  (entry) => void logs.push(globalThis.JSON.stringify(entry)),
                ),
              ],
              { mergeWithExisting: false },
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
    (built) => Effect.promise(() => built.dispose()),
  );
  const call = (method: string, body: unknown, authorization: string | null = `Bearer ${TOKEN}`) =>
    Effect.promise(async () => {
      const response = await app.handler(
        new Request(`http://127.0.0.1${ONSHAPE_SESSION_RELAY_PATH}`, {
          method,
          headers: {
            "content-type": "application/json",
            ...(authorization === null ? {} : { authorization }),
          },
          body: typeof body === "string" ? body : globalThis.JSON.stringify(body),
        }),
      );
      const text = await response.text();
      answers.push(text);
      return { status: response.status, text };
    });
  return { session, call, logs, answers };
});

it.layer(NodeServices.layer)("the session relay routes", (it) => {
  it.effect("refuse a request without the server's token (1)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const relay = yield* fakeRelay(200);
      const registration = { socketPath: relay.socketPath, secret: relay.secret };

      assert.equal((yield* server.call("PUT", registration, null)).status, 401);
      assert.equal((yield* server.call("PUT", registration, "Bearer another")).status, 401);
      assert.isFalse(yield* server.session.available);

      // With a relay held, no one without the token takes it away either.
      assert.equal((yield* server.call("PUT", registration)).status, 204);
      assert.equal(
        (yield* server.call("DELETE", { socketPath: relay.socketPath }, null)).status,
        401,
      );
      assert.isTrue(yield* server.session.available);
    }),
  );

  it.effect("refuse a body that is not the contract's, as a 400 (2)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const bad: ReadonlyArray<unknown> = [
        {},
        { socketPath: "/tmp/relay.sock" },
        { secret: FAKE_RELAY_SECRET },
        { socketPath: "", secret: FAKE_RELAY_SECRET },
        { socketPath: "/tmp/relay.sock", secret: "" },
        { socketPath: 5, secret: FAKE_RELAY_SECRET },
        [{ socketPath: "/tmp/relay.sock", secret: FAKE_RELAY_SECRET }],
        "not json",
      ];
      for (const body of bad) assert.equal((yield* server.call("PUT", body)).status, 400);
      for (const body of [{}, { socketPath: "" }, { socket: "/tmp/relay.sock" }, "not json"])
        assert.equal((yield* server.call("DELETE", body)).status, 400);
      assert.isFalse(yield* server.session.available);
    }),
  );

  it.effect("register a relay the server's next Onshape call goes through (3)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const relay = yield* fakeRelay(200);

      const answer = yield* server.call("PUT", {
        socketPath: relay.socketPath,
        secret: relay.secret,
      });

      assert.deepEqual(answer, { status: 204, text: "" });
      assert.deepEqual((yield* server.session.executeOn({ relayId: relay.id }, read)).body, {
        via: "relay",
      });
      assert.lengthOf(relay.calls, 1);
    }),
  );

  it.effect("replace the relay on a socket with its new secret (4)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const relay = yield* fakeRelay(200);

      yield* server.call("PUT", { socketPath: relay.socketPath, secret: "the-host's-old-secret" });
      yield* server.call("PUT", { socketPath: relay.socketPath, secret: relay.secret });

      assert.equal((yield* server.session.executeOn({ relayId: relay.id }, read)).status, 200);
      assert.deepEqual(relay.refused, []);
      // One relay, not two: taking it away leaves none.
      yield* server.call("DELETE", { socketPath: relay.socketPath });
      assert.isFalse(yield* server.session.available);
    }),
  );

  it.effect("deregister only the relay on that socket, and a missing one quietly (5)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const staying = yield* fakeRelay(200, { name: "staying" });
      const leaving = yield* fakeRelay(200, { name: "leaving" });
      yield* server.call("PUT", { socketPath: staying.socketPath, secret: staying.secret });
      yield* server.call("PUT", { socketPath: leaving.socketPath, secret: leaving.secret });
      assert.deepEqual((yield* server.session.executeOn({ relayId: leaving.id }, read)).body, {
        via: "leaving",
      });

      const removed = yield* server.call("DELETE", { socketPath: leaving.socketPath });
      const again = yield* server.call("DELETE", { socketPath: leaving.socketPath });

      assert.deepEqual([removed.status, again.status], [204, 204]);
      assert.deepEqual((yield* server.session.executeOn({ relayId: staying.id }, read)).body, {
        via: "staying",
      });
      assert.lengthOf(leaving.calls, 1);
    }),
  );

  it.effect("keep every secret out of the log and out of their answers (6)", () =>
    Effect.gen(function* () {
      const server = yield* makeServer;
      const relay = yield* fakeRelay(200);
      const secrets = [relay.secret, "a-secret-in-a-refused-body", "a-secret-without-a-token"];

      yield* server.call("PUT", { socketPath: relay.socketPath, secret: secrets[0] });
      // Refused for its socket path, with a secret in it all the same.
      yield* server.call("PUT", { socketPath: "", secret: secrets[1] });
      yield* server.call("PUT", { socketPath: relay.socketPath, secret: secrets[2] }, null);
      yield* server.call("DELETE", { socketPath: relay.socketPath });

      // The router logs each request, so there is a log to look through.
      assert.isAbove(server.logs.length, 0);
      const written = [...server.logs, ...server.answers].join("\n");
      for (const secret of secrets) assert.notInclude(written, secret);
    }),
  );
});
