/**
 * PROTOTYPE. The Onshape calls the extension's background makes for the server. The host sends
 * each as `onshape_request`, and the background makes it with its own `fetch`, which carries the
 * browser's Onshape cookies: no Onshape tab takes part. `background.ts` gives this the fetch and
 * who is signed in (`onshape-session.ts`). Tests give it stand-ins.
 *
 *   const calls = makeOnshapeCalls({ fetch, xsrfToken, session });
 *   await calls.make(request, send);   // one `onshape_request`; `send` gets its answer
 *   calls.cancel(id);                  // an `onshape_cancel`, or the host that asked has gone
 *
 * Hidden behind that:
 *
 * - `allowedOnshapeCall` judges each call here, where it runs with the user's Onshape session.
 *   The address and body it returns are the ones sent. A refused call is answered as failed.
 * - Every fetch asks for the browser's cookies (`credentials: "include"`). An extension's request
 *   to a site it may reach carries them then, SameSite ones included.
 * - A POST carries Onshape's XSRF token (`X-XSRF-TOKEN`, from the `XSRF-TOKEN` cookie), as
 *   Onshape's own client sends it on each POST. A read does not wait for it.
 * - The answer goes back as `onshape_response` (the status), then the body in base64
 *   `onshape_chunk` pieces of `pieceBytes`, the last one marked. A call that could not be made is
 *   `onshape_response` with status 0.
 * - A `cancel` stops the call's fetch (`AbortController`), so a download nobody waits for is
 *   not read to its end. After it, nothing is sent for that call: no status, no piece, and no
 *   failure.
 * - A call is made once. A call whose id is already running is ignored.
 * - A call that names the Onshape user it must run as (`asUser`) is made only while the browser
 *   is signed in as that user. Otherwise it is answered with status 0 and `refused: "wrong-user"`,
 *   which the server can tell from a call that failed. A read trusts what the session knew, and
 *   asks Onshape once more before a refusal. A call that changes something asks Onshape first,
 *   every time. One limit stays: the person can sign in as someone else between that answer
 *   and the call.
 * - `make` settles when the call has ended, however it ended, so the caller can forget it.
 */
import { allowedOnshapeCall } from "@cadsense/contracts/onshapeUrls";

import type { ExtensionMessage, OnshapeRequest } from "./protocol.ts";

/** What the background sends the host about one call: its status, or a piece of its body. */
export type OnshapeAnswer = Extract<
  ExtensionMessage,
  { type: "onshape_response" | "onshape_chunk" }
>;

/**
 * How much of a body goes in one message to the host: 4 MiB of base64, far under the 64 MiB
 * Chrome takes in one native message, and the host writes each piece out as it comes.
 */
const PIECE_BYTES = 3 * 1024 * 1024;

/** Base64 of a byte range, built in pieces so the argument list stays small. */
const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
};

export function makeOnshapeCalls(options: {
  /** The background's `fetch`. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The `XSRF-TOKEN` cookie of cad.onshape.com, decoded, or undefined without one. */
  readonly xsrfToken: () => Promise<string | undefined>;
  readonly session: {
    /**
     * The id of the Onshape user the browser is signed in as, or null: signed out, or not
     * known. With `fresh`, Onshape is asked now. Without, a recent answer will do.
     */
    readonly signedInUser: (fresh: boolean) => Promise<string | null>;
    /** Onshape refused the browser's session (401 or 403): it may have ended, or never been. */
    readonly refused: () => void;
  };
  readonly pieceBytes?: number;
}) {
  const pieceBytes = options.pieceBytes ?? PIECE_BYTES;
  /** The calls running now, by id, each with what stops it. */
  const running = new Map<string, AbortController>();

  /** Makes one call and sends its answer, unless it is stopped first. */
  const make = async (request: OnshapeRequest, sendAnswer: (answer: OnshapeAnswer) => void) => {
    if (running.has(request.id)) return;
    const stopper = new AbortController();
    running.set(request.id, stopper);
    const { signal } = stopper;
    /** To the host, while somebody still waits for this call. */
    const send = (message: OnshapeAnswer) => {
      if (!signal.aborted) sendAnswer(message);
    };
    const failed = (refused?: "wrong-user") =>
      send({
        type: "onshape_response",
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
        const signedInAs = async (fresh: boolean) =>
          (await options.session.signedInUser(fresh)) === asUser;
        // A call that changes something runs only on what Onshape says now. A read runs on
        // what the background knew, and looks again before it is refused: the person may have
        // signed in as that user since.
        const runs =
          call.method === "GET"
            ? (await signedInAs(false)) || (await signedInAs(true))
            : await signedInAs(true);
        if (!runs) return failed("wrong-user");
      }
      const xsrf = call.method === "POST" ? await options.xsrfToken() : undefined;
      // Stopped while it asked who is signed in, or read the cookie: nothing is made.
      if (signal.aborted) return;
      const response = await options.fetch(call.url, {
        method: call.method,
        credentials: "include",
        headers: {
          Accept: request.accept,
          ...(call.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(xsrf ? { "X-XSRF-TOKEN": xsrf } : {}),
        },
        ...(call.body === undefined ? {} : { body: call.body }),
        signal,
      });
      if (response.status === 401 || response.status === 403) options.session.refused();
      const body = new Uint8Array(await response.arrayBuffer());
      send({
        type: "onshape_response",
        id: request.id,
        status: response.status,
        contentType: response.headers.get("content-type"),
        retryAfter: response.headers.get("retry-after"),
      });
      for (let start = 0; start === 0 || start < body.length; start += pieceBytes)
        send({
          type: "onshape_chunk",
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
    make,
    /** Stops the call `id`, if it runs. Nothing more is sent for it. */
    cancel: (id: string) => running.get(id)?.abort(),
    /** How many calls are running now. */
    running: () => running.size,
  };
}
