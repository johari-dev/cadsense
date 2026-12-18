// @effect-diagnostics nodeBuiltinImport:off
/**
 * The client side of a browser session relay. A relay listens on a local socket (a Unix socket,
 * or a named pipe on Windows) and makes each Onshape call in a browser tab signed in to Onshape.
 * The browser extension's host is one (`apps/extension-poc/host/relay.ts`).
 * `OnshapeTransport.OnshapeBrowserSession` sends requests through the relays it holds.
 *
 * Protocol: `METHOD /?url=<Onshape URL>` with the Accept header, the relay's secret in
 * `x-cadsense-relay-secret`, and the request body. The answer is the tab's status, Content-Type,
 * Retry-After and body. When the relay itself answers, `x-cadsense-relay` says why:
 *
 * - `refused`: the relay will not pass the call on (502).
 * - `unauthorized`: the secret was missing or wrong (502). The call went nowhere.
 * - `no-tab`: no Onshape tab in the browser could take the call (503).
 *
 * A bare 502 means a tab took the call and could not make it. The browser's cookies authenticate
 * the call, so signature headers are not sent, and the browser follows redirects itself.
 *
 * Each call has a connection of its own, made for it and closed after it (`agent: false`). So a
 * call is never sent on a connection kept from an earlier one, where the relay may have taken it
 * before the connection failed, and nothing in the HTTP client sends a call a second time.
 */
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import type { OnshapeSessionRelayBootstrap } from "@cadsense/contracts";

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
 * With any of these the call reached no tab. A call that fails with no verdict had a connection,
 * so a tab may have made it: it must not be sent again.
 */
export type RelayVerdict = "no-tab" | "unauthorized" | "unreachable";

const isRelayVerdict = (value: unknown): value is Exclude<RelayVerdict, "unreachable"> =>
  value === "no-tab" || value === "unauthorized";

/**
 * A `fetch` for Effect's fetch client that sends every request through `relay`, with its secret.
 * `onVerdict` runs when the relay itself decided the call (see `RelayVerdict`). An abort of
 * `init.signal` destroys the relay request, until the answer has fully arrived.
 */
export const relayFetch = (
  relay: OnshapeSessionRelayBootstrap,
  onVerdict: (verdict: RelayVerdict) => void = () => {},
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
        // A request that fails before it has a connection never left: nothing listens on the
        // socket. Once it has one, the relay may have taken the call. A socket that is already
        // connected when the request gets it counts as that, whoever made it.
        let connected = false;
        let aborted = false;
        request.on("socket", (socket) => {
          if (!socket.connecting) connected = true;
          else
            socket.once("connect", () => {
              connected = true;
            });
        });
        const abort = () => {
          aborted = true;
          request.destroy();
        };
        init?.signal?.addEventListener("abort", abort, { once: true });
        // `close` comes once the answer is read to its end, or the request failed or was destroyed.
        request.on("close", () => init?.signal?.removeEventListener("abort", abort));
        request.on("error", (error) => {
          if (!connected && !aborted) onVerdict("unreachable");
          reject(error);
        });
        const body = init?.body;
        request.end(typeof body === "string" || body instanceof Uint8Array ? body : undefined);
      }),
    { preconnect: globalThis.fetch.preconnect },
  );
