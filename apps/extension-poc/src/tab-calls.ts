/**
 * PROTOTYPE. The Onshape calls a tab makes for the server. The content script (`content.ts`)
 * gives this the page's `fetch` and its port to the background. Tests give it stand-ins.
 *
 *   const calls = makeTabCalls({ fetch, send, xsrfToken, sessionRefused });
 *   calls.handle(message);   // a `fetch` or a `cancel` from the background
 *   calls.stopAll();         // the port to the background closed
 *
 * Hidden behind that:
 *
 * - `allowedOnshapeCall` judges each call here, where it runs with the user's Onshape session.
 *   The address and body it returns are the ones sent. A refused call is answered as failed.
 * - The answer goes back as `fetched` (the status), then the body in base64 pieces of
 *   `pieceBytes`, the last one marked. A call that could not be made is `fetched` with status 0.
 * - A `cancel` stops the call's fetch (`AbortController`), so a download nobody waits for is
 *   not read to its end. After it, nothing is sent for that call: no status, no piece, and no
 *   failure. The same when the port to the background closes (`stopAll`).
 * - A call is made once. A `fetch` whose id is already running is ignored.
 *
 * This file imports nothing with a runtime but `@cadsense/contracts/onshapeUrls`, so the content
 * script can bundle it into the Onshape page.
 */
import { allowedOnshapeCall } from "@cadsense/contracts/onshapeUrls";

import type { TabMessage, TabRequest } from "./protocol.ts";

/** How much of a body goes in one message. Chrome drops a port message above its limit. */
const PIECE_BYTES = 3 * 1024 * 1024;

/** Base64 of a byte range, built in pieces so the argument list stays small. */
const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
};

export function makeTabCalls(options: {
  /** The page's own `fetch`: same-origin, so it carries the user's Onshape cookies. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Sends one message to the background. */
  readonly send: (message: TabMessage) => void;
  /** The page's XSRF token, which Onshape's own client echoes on requests that change something. */
  readonly xsrfToken: () => string | undefined;
  /** Onshape refused the page's session (401 or 403): it may have ended, or never been. */
  readonly sessionRefused: () => void;
  readonly pieceBytes?: number;
}) {
  const pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  /** The calls running now, by id, each with what stops it. */
  const running = new Map<string, AbortController>();

  /** Makes one call and sends its answer back, unless it is stopped first. */
  const make = async (request: Extract<TabRequest, { type: "fetch" }>["request"]) => {
    if (running.has(request.id)) return;
    const stopper = new AbortController();
    running.set(request.id, stopper);
    const { signal } = stopper;
    /** To the background, while somebody still waits for this call. */
    const send = (message: TabMessage) => {
      if (!signal.aborted) options.send(message);
    };
    const failed = () =>
      send({ type: "fetched", id: request.id, status: 0, contentType: null, retryAfter: null });
    try {
      // The call runs with the user's Onshape session, so this is the check that counts. The
      // address and body it returns are the ones it judged, and the ones sent.
      const call = allowedOnshapeCall(request.method, request.url, request.body);
      if (!call) return failed();
      const xsrf = options.xsrfToken();
      const response = await options.fetch(call.url, {
        method: call.method,
        headers: {
          Accept: request.accept,
          ...(call.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(xsrf ? { "X-XSRF-TOKEN": xsrf } : {}),
        },
        ...(call.body === undefined ? {} : { body: call.body }),
        signal,
      });
      if (response.status === 401 || response.status === 403) options.sessionRefused();
      const body = new Uint8Array(await response.arrayBuffer());
      send({
        type: "fetched",
        id: request.id,
        status: response.status,
        contentType: response.headers.get("content-type"),
        retryAfter: response.headers.get("retry-after"),
      });
      for (let start = 0; start === 0 || start < body.length; start += pieceBytes)
        send({
          type: "chunk",
          id: request.id,
          data: toBase64(body.subarray(start, start + pieceBytes)),
          last: start + pieceBytes >= body.length,
        });
    } catch {
      // The fetch failed, or it was stopped, and then `send` says nothing.
      failed();
    } finally {
      running.delete(request.id);
    }
  };

  return {
    /** One message from the background: make a call, or stop one. */
    handle: (message: TabRequest) => {
      if (message.type === "fetch") void make(message.request);
      else running.get(message.id)?.abort();
    },
    /** Stops every call. Their answers have nowhere to go. */
    stopAll: () => {
      for (const stopper of running.values()) stopper.abort();
    },
    /** How many calls are running now. */
    running: () => running.size,
  };
}
