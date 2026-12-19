/**
 * PROTOTYPE. The Onshape calls a tab makes for the server. The content script (`content.ts`)
 * gives this the page's `fetch` and its port to the background. Tests give it stand-ins.
 *
 *   const calls = makeTabCalls({ fetch, send, xsrfToken, sessionRefused, signedInUser });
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
 * - A call that names the Onshape user it must run as (`asUser`) is made only while the page is
 *   signed in as that user. Otherwise it is answered with status 0 and `refused: "wrong-user"`,
 *   which the server can tell from a call that failed. A read trusts what the page knew, and
 *   asks Onshape once more before a refusal. A call that changes something asks Onshape first,
 *   every time. One limit stays: the person can sign in as someone else between that answer
 *   and the call.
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
  /**
   * The id of the Onshape user the page is signed in as, or null: signed out, or not known.
   * With `fresh`, Onshape is asked now, and an answer it did not give counts as not known.
   * Without, what the page already knows will do if it is recent.
   */
  readonly signedInUser: (fresh: boolean) => Promise<string | null>;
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
    const failed = (refused?: "wrong-user") =>
      send({
        type: "fetched",
        id: request.id,
        status: 0,
        contentType: null,
        retryAfter: null,
        ...(refused ? { refused } : {}),
      });
    try {
      // The call runs with the user's Onshape session, so this is the check that counts. The
      // address and body it returns are the ones it judged, and the ones sent.
      const call = allowedOnshapeCall(request.method, request.url, request.body);
      if (!call) return failed();
      const { asUser } = request;
      if (asUser !== undefined) {
        const signedInAs = async (fresh: boolean) => (await options.signedInUser(fresh)) === asUser;
        // A call that changes something runs only on what Onshape says now. A read runs on
        // what the page knew, and looks again before it is refused: the person may have signed
        // in as that user in another tab.
        const runs =
          call.method === "GET"
            ? (await signedInAs(false)) || (await signedInAs(true))
            : await signedInAs(true);
        if (!runs) return failed("wrong-user");
        // Stopped while the page asked: nothing is made.
        if (signal.aborted) return;
      }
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
