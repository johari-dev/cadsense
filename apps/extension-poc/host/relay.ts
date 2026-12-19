/**
 * PROTOTYPE. The host's session relay: an HTTP server on a local socket that the Cadsense server
 * sends its Onshape calls to, and that passes each one to the background for a tab to make with
 * the user's Onshape cookies.
 *
 *   const relay = makeRelay({ send, log });
 *   relay.server.listen(socketPath);
 *   relay.useSecret(secret);   // the secret this host gives the server it serves
 *   relay.answer(message);     // a tab's `onshape_response` or `onshape_chunk`
 *   relay.close();
 *
 * The protocol is `apps/server/src/onshape/OnshapeSessionRelay.ts`'s: `<method> /?url=<Onshape URL>`
 * with the secret in `x-cadsense-relay-secret`. An answer the relay gives itself names why in
 * `x-cadsense-relay`:
 *
 * - `unauthorized` (502): the secret was missing or wrong. Checked first, before the body is read,
 *   so such a call never reaches a tab. Until `useSecret`, every call is refused.
 * - `refused` (502): `allowedOnshapeCall` refused the call. The tab checks each call again. This
 *   check is here too so that a mistaken caller cannot reach the user's Onshape session through a
 *   background or content script that is wrong.
 * - `no-tab` (503): the browser had no Onshape tab to take the call.
 *
 * A call the server stops waiting for, at its deadline, because its operation was stopped or
 * because it went away, is forgotten, and the background is told to stop it (`onshape_cancel`),
 * so the tab's fetch does not run on. What a tab still sends for it is dropped.
 *
 * Each call's id is `<this relay's random id>:<count>`. It is the call's name on the whole way to
 * the tab and back, and no other host process ever makes the same one: not the host a browser
 * starts after this one went away, and not another browser's. An answer that names a call this
 * relay does not hold is dropped.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { allowedOnshapeCall } from "@cadsense/contracts/onshapeUrls";

import type { ExtensionMessage, OnshapeCancel, OnshapeRequest } from "../src/protocol.ts";

const SECRET_HEADER = "x-cadsense-relay-secret";
const VERDICT_HEADER = "x-cadsense-relay";

type OnshapeAnswer = Extract<ExtensionMessage, { type: "onshape_response" | "onshape_chunk" }>;

/** Hashed first, so the comparison takes the same time whatever the lengths. */
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

export function makeRelay(options: {
  /** Sends a call on to the background, or tells it to stop one. */
  readonly send: (message: OnshapeRequest | OnshapeCancel) => void;
  /** One line for `host.log`. */
  readonly log: (line: string) => void;
}) {
  const { send, log } = options;
  let secret: Buffer | null = null;
  /**
   * Names this relay, and so this host process, apart from every other: one a browser started
   * before or starts later, and another browser's. Random, so no two are alike.
   */
  const id = NodeCrypto.randomBytes(12).toString("base64url");
  /** Calls no tab has fully answered yet, with the body bytes received so far, for the log. */
  const calls = new Map<string, { readonly response: NodeHttp.ServerResponse; bytes: number }>();
  let callCount = 0;

  const holdsSecret = (header: string | string[] | undefined) =>
    secret !== null &&
    typeof header === "string" &&
    NodeCrypto.timingSafeEqual(digest(header), secret);

  const server = NodeHttp.createServer((request, response) => {
    if (!holdsSecret(request.headers[SECRET_HEADER])) {
      log(`refused relay request without the right secret: ${request.method}`);
      return response.writeHead(502, { [VERDICT_HEADER]: "unauthorized" }).end();
    }
    const url = new URL(request.url ?? "/", "http://host").searchParams.get("url") ?? "";
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const call = allowedOnshapeCall(request.method ?? "", url, body || undefined);
      if (!call) {
        // The address is the caller's text, so the log gets it as a JSON string, on one line.
        log(`refused onshape call: ${request.method} ${JSON.stringify(url.slice(0, 300))}`);
        return response.writeHead(502, { [VERDICT_HEADER]: "refused" }).end();
      }
      // The relay's id and a count: no other host's call has this id, also not a call of the host
      // this one replaced. So an answer meant for another host's call matches none here.
      const callId = `${id}:${++callCount}`;
      calls.set(callId, { response, bytes: 0 });
      // A call that ends normally is forgotten before its response ends, so this finds it only
      // when the server stopped waiting first. The tab is then told to stop the call: its fetch
      // would run on, and a download would be read to its end for nobody.
      response.once("close", () => {
        if (!calls.delete(callId)) return;
        log(`onshape call ${callId} dropped: the server stopped waiting`);
        send({ type: "onshape_cancel", id: callId });
      });
      log(`onshape call ${callId}: ${call.method} ${new URL(call.url).pathname}`);
      send({
        type: "onshape_request",
        id: callId,
        ...call,
        accept: request.headers.accept ?? "application/json",
      });
    });
  });

  /** Writes a tab's answer back to the server. An answer to a call no longer waiting is dropped. */
  const answer = (message: OnshapeAnswer) => {
    const call = calls.get(message.id);
    if (!call) return;
    const { response } = call;
    if (message.type === "onshape_response") {
      log(
        `onshape call ${message.id} answered ${message.status}${message.noTab ? " (no tab)" : ""}`,
      );
      if (message.status === 0) {
        calls.delete(message.id);
        // A tab that closed mid-body: the status already went out, so cut the body short.
        if (response.headersSent) return response.destroy();
        if (message.noTab) return response.writeHead(503, { [VERDICT_HEADER]: "no-tab" }).end();
        return response.writeHead(502).end();
      }
      return response.writeHead(message.status, {
        ...(message.contentType ? { "content-type": message.contentType } : {}),
        ...(message.retryAfter ? { "retry-after": message.retryAfter } : {}),
      });
    }
    const bytes = Buffer.from(message.data, "base64");
    call.bytes += bytes.length;
    response.write(bytes);
    if (!message.last) return;
    log(`onshape call ${message.id} body: ${call.bytes} bytes`);
    calls.delete(message.id);
    response.end();
  };

  return {
    server,
    answer,
    /**
     * Accepts calls that carry `value` from now on, and no other secret. The host makes one and
     * gives it to its server: in the bootstrap envelope of a server it starts, or through the
     * relay route of the desktop's server it attached to (`host.ts`).
     */
    useSecret: (value: string) => {
      secret = digest(value);
    },
    close: () => {
      server.close();
      for (const { response } of calls.values()) response.destroy();
      calls.clear();
    },
  };
}
