// @effect-diagnostics nodeBuiltinImport:off
/**
 * A fake extension host for tests: a relay on a real local socket that, like
 * `apps/extension-poc/host/relay.ts`, answers only requests that carry its secret.
 *
 *   const relay = yield* fakeRelay(200);   // scoped: closes with the test
 *   relay.socketPath, relay.secret         // what a host registers
 *   relay.id                               // the id it answers under
 *   relay.calls                            // each call it accepted
 *   relay.abandoned                        // each call the server stopped waiting for
 *   relay.refused                          // the secret of each call it refused
 *   yield* relay.close                     // the host went away, with its socket
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ONSHAPE_RELAY_ID_HEADER,
  ONSHAPE_RELAY_STATUS_PATH,
  ONSHAPE_RELAY_USER_HEADER,
  type OnshapeSessionRelayStatus,
} from "@cadsense/contracts";
import { HostProcessPlatform } from "@cadsense/shared/hostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

export const FAKE_RELAY_SECRET = "relay-secret-for-this-test";

export interface FakeRelayCall {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

/**
 * Records each call it accepts and answers `status` with a JSON body: `body(call)` when given,
 * else one that names the relay (`{ via: name }`, "relay" unless named). `status` may depend on
 * the call, for a tab that can read one document and not another. A call without the relay's secret is refused as the host
 * refuses it, and recorded in `refused` instead. With `slow`, it answers only after `slow.answer`
 * resolves, and completes `slow.asked` when a call arrives, as a tab that takes its time does.
 * While `noTab()` is true, it answers as a host with no Onshape tab open. While `loseReply()` is
 * true, it takes the call and then cuts the connection without an answer, as a host that dies
 * with the call in a tab does. With `partial`, it sends the status and the first half of the
 * body, completes `partial.sent`, and never sends the rest, as a tab in the middle of a large
 * download does.
 *
 * A call whose connection closes before its answer ended is one the server stopped waiting for:
 * the real host then tells the tab to stop it. Such calls are in `abandoned`, and the first one
 * completes `stopped`.
 *
 * Like the host, it has an id of its own, and says it and the browser's Onshape user (`user()`)
 * when asked (`ONSHAPE_RELAY_STATUS_PATH`). A call that names another relay is refused and kept
 * in `misdirected`. A call that must run as a user the browser is not signed in as is refused
 * and kept in `wrongUser`. Neither is in `calls`: no tab made them.
 */
export const fakeRelay = (
  status: number | ((call: FakeRelayCall) => number),
  options?: {
    readonly name?: string;
    readonly secret?: string;
    readonly body?: (call: FakeRelayCall) => unknown;
    readonly slow?: { readonly asked: Deferred.Deferred<void>; readonly answer: Promise<void> };
    readonly partial?: { readonly sent: Deferred.Deferred<void> };
    readonly stopped?: Deferred.Deferred<void>;
    readonly noTab?: () => boolean;
    readonly loseReply?: () => boolean;
    /** The Onshape user the browser's tab is signed in as. Null, the default, is none known. */
    readonly user?: () => string | null;
    /** The id the relay answers under, when it gives one: another host on this socket. */
    readonly id?: () => string | undefined;
    /** While true, asking who the relay is gets no status: as from a relay too slow to say. */
    readonly statusUnclear?: () => boolean;
  },
) =>
  Effect.acquireRelease(
    Effect.flatMap(HostProcessPlatform, (platform) =>
      Effect.promise(async () => {
        const secret = options?.secret ?? FAKE_RELAY_SECRET;
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-relay-"));
        const socketPath =
          platform === "win32"
            ? `\\\\.\\pipe\\${NodePath.basename(directory)}`
            : NodePath.join(directory, "relay.sock");
        const calls: Array<FakeRelayCall> = [];
        const abandoned: Array<FakeRelayCall> = [];
        const refused: Array<string | string[] | undefined> = [];
        const misdirected: Array<string | string[]> = [];
        const wrongUser: Array<string | string[]> = [];
        const ownId = `fake-${NodePath.basename(directory)}`;
        const id = () => options?.id?.() ?? ownId;
        const server = NodeHttp.createServer((incoming, outgoing) => {
          const sent = incoming.headers["x-cadsense-relay-secret"];
          if (sent !== secret) {
            refused.push(sent);
            return outgoing.writeHead(502, { "x-cadsense-relay": "unauthorized" }).end();
          }
          const asked = new URL(incoming.url ?? "", "http://relay");
          if (incoming.method === "GET" && asked.pathname === ONSHAPE_RELAY_STATUS_PATH) {
            if (options?.statusUnclear?.() === true) return outgoing.writeHead(503).end();
            const said: OnshapeSessionRelayStatus = { id: id(), userId: options?.user?.() ?? null };
            return outgoing
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(said));
          }
          // A call for one relay only: this one must be it.
          const named = incoming.headers[ONSHAPE_RELAY_ID_HEADER];
          if (named !== undefined && named !== id()) {
            misdirected.push(named);
            return outgoing.writeHead(421, { "x-cadsense-relay": "wrong-relay" }).end();
          }
          // A call that must run as one Onshape user: the browser's tab must be signed in as it.
          const asUser = incoming.headers[ONSHAPE_RELAY_USER_HEADER];
          if (asUser !== undefined && asUser !== (options?.user?.() ?? null)) {
            wrongUser.push(asUser);
            return outgoing.writeHead(409, { "x-cadsense-relay": "wrong-user" }).end();
          }
          const call: FakeRelayCall = {
            method: incoming.method ?? "",
            url: asked.searchParams.get("url") ?? "",
            headers: incoming.headers,
          };
          calls.push(call);
          if (options?.loseReply?.()) return void incoming.socket.destroy();
          if (options?.noTab?.())
            return outgoing.writeHead(503, { "x-cadsense-relay": "no-tab" }).end();
          outgoing.once("close", () => {
            if (outgoing.writableEnded) return;
            abandoned.push(call);
            if (options?.stopped) Deferred.doneUnsafe(options.stopped, Effect.void);
          });
          const slow = options?.slow;
          if (slow) Deferred.doneUnsafe(slow.asked, Effect.void);
          void (slow?.answer ?? Promise.resolve()).then(() => {
            outgoing.writeHead(typeof status === "number" ? status : status(call), {
              "content-type": "application/json",
              "retry-after": "7",
            });
            const body = JSON.stringify(options?.body?.(call) ?? { via: options?.name ?? "relay" });
            const partial = options?.partial;
            if (!partial) return outgoing.end(body);
            outgoing.write(body.slice(0, Math.ceil(body.length / 2)), () =>
              Deferred.doneUnsafe(partial.sent, Effect.void),
            );
          });
        });
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
        let closed: Promise<void> | null = null;
        // Stops listening and removes the socket, as a host that exited does. Safe to run twice.
        const close = () =>
          (closed ??= new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => {
              NodeFS.rmSync(directory, { recursive: true, force: true });
              resolve();
            });
          }));
        return {
          id: ownId,
          socketPath,
          secret,
          calls,
          abandoned,
          refused,
          misdirected,
          wrongUser,
          close: Effect.promise(close),
        };
      }),
    ),
    ({ close }) => close,
  );
