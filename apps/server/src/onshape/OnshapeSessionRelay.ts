// @effect-diagnostics nodeBuiltinImport:off
/**
 * The client side of the browser session relay. A relay listens on a local socket (a Unix socket,
 * or a named pipe on Windows) and makes each Onshape call in a browser tab signed in to Onshape.
 * The browser extension's host is one. `OnshapeTransport.layerBrowserSession` sends requests
 * through it.
 *
 * Protocol: `METHOD /?url=<Onshape URL>` with the Accept header and the request body. The answer
 * is the tab's status, Content-Type, Retry-After and body, or 502 when the tab could not make the
 * call. The browser's cookies authenticate it, so signature headers are not sent, and the browser
 * follows redirects itself.
 */
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

/** Statuses whose responses carry no body, which `Response` refuses to construct with one. */
const BODILESS_STATUSES = new Set([204, 205, 304]);

/** A `fetch` for Effect's fetch client that sends every request through the relay at `socketPath`. */
export const relayFetch = (socketPath: string): typeof globalThis.fetch =>
  Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const url = input instanceof Request ? input.url : String(input);
        const relay = NodeHttp.request(
          {
            socketPath,
            method: init?.method ?? "GET",
            path: `/?url=${encodeURIComponent(url)}`,
            headers: { accept: new Headers(init?.headers).get("accept") ?? "application/json" },
          },
          (answer) => {
            const status = answer.statusCode ?? 502;
            const headers = new Headers();
            for (const name of ["content-type", "retry-after"]) {
              const value = answer.headers[name];
              if (typeof value === "string") headers.set(name, value);
            }
            resolve(
              new Response(
                BODILESS_STATUSES.has(status)
                  ? null
                  : (NodeStream.Readable.toWeb(answer) as ReadableStream<Uint8Array>),
                { status, headers },
              ),
            );
          },
        );
        relay.on("error", reject);
        init?.signal?.addEventListener("abort", () => relay.destroy());
        const body = init?.body;
        relay.end(typeof body === "string" || body instanceof Uint8Array ? body : undefined);
      }),
    { preconnect: globalThis.fetch.preconnect },
  );
