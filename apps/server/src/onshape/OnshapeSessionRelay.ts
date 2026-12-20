// @effect-diagnostics nodeBuiltinImport:off
/**
 * The client side of a browser session relay. A relay listens on a local socket (a Unix socket,
 * or a named pipe on Windows) and makes each Onshape call in a browser, with its Onshape session.
 * The browser extension's host is one (`apps/extension-poc/host/relay.ts`): its extension's
 * background makes the calls, with no Onshape tab, so a browser that is signed out answers with
 * Onshape's own 204 or 401. `OnshapeTransport.OnshapeBrowserSession` sends requests through the
 * relays it holds.
 *
 * Protocol: `METHOD /?url=<Onshape URL>` with the Accept header, the relay's secret in
 * `x-cadsense-relay-secret`, and the request body. The answer is Onshape's status, Content-Type,
 * Retry-After and body, as the browser got them. When the relay itself answers,
 * `x-cadsense-relay` says why:
 *
 * - `refused`: the relay will not pass the call on (502).
 * - `unauthorized`: the secret was missing or wrong (502). The call went nowhere.
 * - `no-tab`: no Onshape tab in the browser could take the call (503). Only an extension from
 *   before its background made the calls says it.
 * - `wrong-relay` (421) and `wrong-user` (409): the call demanded a relay or an Onshape user
 *   that this one is not (`RelayTarget`). The browser did not make the call.
 *
 * A relay also says who it is (`relayStatus`): its id, which is one host process's for its
 * life, and the Onshape user its browser reports.
 *
 * A bare 502 means the browser took the call and could not make it. The browser's cookies
 * authenticate the call, so signature headers are not sent, and the browser follows redirects
 * itself.
 *
 * Each call has a connection of its own, made for it and closed after it (`agent: false`). So a
 * call is never sent on a connection kept from an earlier one, where the relay may have taken it
 * before the connection failed, and nothing in the HTTP client sends a call a second time.
 */
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import {
  ONSHAPE_RELAY_ID_HEADER,
  ONSHAPE_RELAY_STATUS_PATH,
  ONSHAPE_RELAY_USER_HEADER,
  type OnshapeSessionRelayBootstrap,
  OnshapeSessionRelayStatus,
} from "@cadsense/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The header that carries the relay's secret on every request. */
export const RELAY_SECRET_HEADER = "x-cadsense-relay-secret";
/** The header the relay sets on an answer it gave itself, instead of a tab. */
export const RELAY_VERDICT_HEADER = "x-cadsense-relay";

/** Statuses whose responses carry no body, which `Response` refuses to construct with one. */
const BODILESS_STATUSES = new Set([204, 205, 304]);

/**
 * Why a relay, not a tab, decided a call:
 *
 * - `no-tab`: its browser has no Onshape tab for the call. Another browser's relay may.
 * - `unauthorized`: it refuses this server's secret, so no call through it can work.
 * - `unreachable`: no connection to its socket could be made, so the call never left. Its host
 *   has gone.
 *
 * - `wrong-relay`: the call named another relay than the one that answered (421). Only a call
 *   sent with `RelayTarget.relayId` gets it.
 * - `wrong-user`: the browser's tab is not signed in as the Onshape user the call named, or its
 *   user is not known (409). Only a call sent with `RelayTarget.userId` gets it.
 *
 * With any of these the call reached no tab, or the tab refused it before it made it. A call
 * that fails with no verdict had a connection, so a tab may have made it: it must not be sent
 * again.
 */
export type RelayVerdict = "no-tab" | "unauthorized" | "unreachable" | "wrong-relay" | "wrong-user";

const isRelayVerdict = (value: unknown): value is Exclude<RelayVerdict, "unreachable"> =>
  value === "no-tab" ||
  value === "unauthorized" ||
  value === "wrong-relay" ||
  value === "wrong-user";

/**
 * Whether `request` has had a connection, asked when it fails. A request that fails before it
 * has one never left: nothing listens on the socket. Once it has one, the relay may have taken
 * the call. A socket that is already connected when the request gets it counts as that, whoever
 * made it.
 */
const watchConnection = (request: NodeHttp.ClientRequest) => {
  let connected = false;
  request.on("socket", (socket) => {
    if (!socket.connecting) connected = true;
    else
      socket.once("connect", () => {
        connected = true;
      });
  });
  return () => connected;
};

/**
 * What a call may demand of the relay it goes to: that the relay is the one with `relayId`, and
 * that the call runs as the Onshape user `userId`. See `ONSHAPE_RELAY_ID_HEADER` in contracts.
 */
export interface RelayTarget {
  readonly relayId?: string;
  readonly userId?: string;
}

/**
 * A `fetch` for Effect's fetch client that sends every request through `relay`, with its secret
 * and what `target` demands. `onVerdict` runs when the relay itself decided the call (see
 * `RelayVerdict`). An abort of `init.signal` destroys the relay request, until the answer has
 * fully arrived.
 */
export const relayFetch = (
  relay: OnshapeSessionRelayBootstrap,
  onVerdict: (verdict: RelayVerdict) => void = () => {},
  target: RelayTarget = {},
): typeof globalThis.fetch =>
  Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const url = input instanceof Request ? input.url : String(input);
        const request = NodeHttp.request(
          {
            socketPath: relay.socket,
            method: init?.method ?? "GET",
            path: `/?url=${encodeURIComponent(url)}`,
            headers: {
              accept: new Headers(init?.headers).get("accept") ?? "application/json",
              [RELAY_SECRET_HEADER]: relay.secret,
              ...(target.relayId === undefined
                ? {}
                : { [ONSHAPE_RELAY_ID_HEADER]: target.relayId }),
              ...(target.userId === undefined
                ? {}
                : { [ONSHAPE_RELAY_USER_HEADER]: target.userId }),
            },
            // No pool: see the top of this file.
            agent: false,
          },
          (answer) => {
            const verdict = answer.headers[RELAY_VERDICT_HEADER];
            if (isRelayVerdict(verdict)) onVerdict(verdict);
            const status = answer.statusCode ?? 502;
            const headers = new Headers();
            for (const name of ["content-type", "retry-after"]) {
              const value = answer.headers[name];
              if (typeof value === "string") headers.set(name, value);
            }
            resolve(
              new Response(
                BODILESS_STATUSES.has(status) ? null : NodeStream.Readable.toWeb(answer),
                { status, headers },
              ),
            );
          },
        );
        const connected = watchConnection(request);
        let aborted = false;
        const abort = () => {
          aborted = true;
          request.destroy();
        };
        init?.signal?.addEventListener("abort", abort, { once: true });
        // `close` comes once the answer is read to its end, or the request failed or was destroyed.
        request.on("close", () => init?.signal?.removeEventListener("abort", abort));
        request.on("error", (error) => {
          if (!connected() && !aborted) onVerdict("unreachable");
          reject(error);
        });
        const body = init?.body;
        request.end(typeof body === "string" || body instanceof Uint8Array ? body : undefined);
      }),
    { preconnect: globalThis.fetch.preconnect },
  );

/** How long a relay gets to say who it is. It is on this machine, and asks nothing of a tab. */
const RELAY_STATUS_TIMEOUT_MS = 2_000;
/** A status is a few dozen bytes. More than this is not one. */
const RELAY_STATUS_MAX_BYTES = 4_096;

const decodeRelayStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(OnshapeSessionRelayStatus),
);

/**
 * Asks `relay` who it is: its id, and the Onshape user its browser last reported. No tab is
 * asked anything. Instead of a status:
 *
 * - `unreachable` and `unauthorized`, as in `RelayVerdict`: no call through it can work.
 * - `unknown`: it answered something else, or not in time. That proves nothing about it.
 */
export const relayStatus = (
  relay: OnshapeSessionRelayBootstrap,
): Promise<OnshapeSessionRelayStatus | "unreachable" | "unauthorized" | "unknown"> =>
  new Promise((resolve) => {
    const limit = AbortSignal.timeout(RELAY_STATUS_TIMEOUT_MS);
    const request = NodeHttp.request(
      {
        socketPath: relay.socket,
        method: "GET",
        path: ONSHAPE_RELAY_STATUS_PATH,
        headers: { [RELAY_SECRET_HEADER]: relay.secret },
        agent: false,
        signal: limit,
      },
      (answer) => {
        if (answer.headers[RELAY_VERDICT_HEADER] === "unauthorized") {
          answer.resume();
          return resolve("unauthorized");
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        answer.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > RELAY_STATUS_MAX_BYTES) return request.destroy();
          chunks.push(chunk);
        });
        answer.on("error", () => resolve("unknown"));
        answer.on("end", () => {
          const status =
            answer.statusCode === 200 ? decodeRelayStatus(Buffer.concat(chunks).toString()) : null;
          resolve(status !== null && Option.isSome(status) ? status.value : "unknown");
        });
      },
    );
    const connected = watchConnection(request);
    // Only a connection that could not be made proves the host has gone, not a slow answer.
    request.on("error", () => resolve(connected() || limit.aborted ? "unknown" : "unreachable"));
    request.end();
  });
