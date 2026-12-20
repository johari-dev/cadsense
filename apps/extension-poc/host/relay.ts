/**
 * PROTOTYPE. The host's session relay: an HTTP server on a local socket that the Cadsense server
 * sends its Onshape calls to, and that passes each one to the extension's background, which
 * makes it with the browser's Onshape cookies.
 *
 *   const relay = makeRelay({ send, log });
 *   relay.server.listen(socketPath);
 *   relay.useSecret(secret);   // the secret this host gives the server it serves
 *   relay.answer(message);     // the background's `onshape_response` or `onshape_chunk`
 *   relay.setUser(userId);     // the Onshape user the browser is signed in as now
 *   relay.id                   // this relay's id
 *   relay.close();
 *
 * The protocol is `apps/server/src/onshape/OnshapeSessionRelay.ts`'s: `<method> /?url=<Onshape URL>`
 * with the secret in `x-cadsense-relay-secret`. An answer the relay gives itself names why in
 * `x-cadsense-relay`:
 *
 * - `unauthorized` (502): the secret was missing or wrong. Checked first, before the body is read,
 *   so such a call never reaches the browser. Until `useSecret`, every call is refused.
 * - `refused` (502): `allowedOnshapeCall` refused the call. The background checks each call
 *   again. This check is here too so that a mistaken caller cannot reach the user's Onshape
 *   session through a background that is wrong.
 * - `no-tab` (503): the browser had no Onshape tab to take the call. Only an extension from
 *   before the background made the calls itself says so.
 * - `wrong-relay` (421): the call named a relay (`ONSHAPE_RELAY_ID_HEADER`), and it is not this
 *   one. Checked before the body is read. The call goes nowhere.
 * - `wrong-user` (409): the call named the Onshape user it must run as
 *   (`ONSHAPE_RELAY_USER_HEADER`, passed to the background as `asUser`), and the browser is
 *   signed in as another user, as none, or does not know who. The call was not made.
 *
 * A server ties an operation to one browser and one Onshape account with those two. To choose,
 * it asks who this relay is: `GET` on `ONSHAPE_RELAY_STATUS_PATH`, with the secret, answers the
 * relay's id and the Onshape user the background last reported (`setUser`).
 *
 * A call the server stops waiting for, at its deadline, because its operation was stopped or
 * because it went away, is forgotten, and the background is told to stop it (`onshape_cancel`),
 * so its fetch does not run on. What the background still sends for it is dropped.
 *
 * What the relay does depends on what the extension can do (`useExtension`, from the handshake).
 * Without `onshape-call-binding` a call that names its user gets 409 `wrong-user` and goes
 * nowhere, and `GET /relay` names no user. Without `onshape-cancel` no cancel is sent.
 *
 * Each call's id is `<this relay's random id>:<count>`. It is the call's name on the whole way to
 * the browser and back, and no other host process ever makes the same one: not the host a
 * browser starts after this one went away, and not another browser's. An answer that names a
 * call this relay does not hold is dropped.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import {
  ONSHAPE_RELAY_ID_HEADER,
  ONSHAPE_RELAY_STATUS_PATH,
  ONSHAPE_RELAY_USER_HEADER,
  type OnshapeSessionRelayStatus,
} from "@cadsense/contracts/browserExtension";
import { allowedOnshapeCall } from "@cadsense/contracts/onshapeUrls";

import type {
  Capability,
  ExtensionMessage,
  OnshapeCancel,
  OnshapeRequest,
} from "../src/protocol.ts";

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
   * What the extension can do, from the handshake (`useExtension`). Nothing until it says: an
   * extension from before the handshake gets no call bound to a user and no cancel.
   */
  let extension: ReadonlyArray<Capability> = [];
  /**
   * Names this relay, and so this host process, apart from every other: one a browser started
   * before or starts later, and another browser's. Random, so no two are alike.
   */
  const id = NodeCrypto.randomBytes(12).toString("base64url");
  /** The Onshape user the background last reported. Null until it does, and when signed out. */
  let userId: string | null = null;
  /** Calls not fully answered yet, with the body bytes received so far, for the log. */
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
    const asked = new URL(request.url ?? "/", "http://host");
    // Who this relay is. Nothing goes to the browser.
    if (request.method === "GET" && asked.pathname === ONSHAPE_RELAY_STATUS_PATH) {
      // An extension that cannot check the user has no user to tell.
      const status: OnshapeSessionRelayStatus = {
        id,
        userId: extension.includes("onshape-call-binding") ? userId : null,
      };
      return response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(status));
    }
    // A call for one relay only, which is not this one: the server took this host for the one
    // an operation started in. It goes nowhere.
    const named = request.headers[ONSHAPE_RELAY_ID_HEADER];
    if (named !== undefined && named !== id) {
      log(`refused a call meant for another relay: ${request.method}`);
      return response.writeHead(421, { [VERDICT_HEADER]: "wrong-relay" }).end();
    }
    const asUser = request.headers[ONSHAPE_RELAY_USER_HEADER];
    // A call that must run as one user, and an extension that would not check that: it goes
    // nowhere, as when the extension refuses it.
    if (asUser !== undefined && !extension.includes("onshape-call-binding")) {
      log(`refused a call bound to a user: this extension cannot check the user`);
      return response.writeHead(409, { [VERDICT_HEADER]: "wrong-user" }).end();
    }
    const url = asked.searchParams.get("url") ?? "";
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
      // when the server stopped waiting first. The background is then told to stop the call:
      // its fetch would run on, and a download would be read to its end for nobody.
      response.once("close", () => {
        if (!calls.delete(callId)) return;
        log(`onshape call ${callId} dropped: the server stopped waiting`);
        // An extension that cannot read a cancel is not sent one.
        if (extension.includes("onshape-cancel")) send({ type: "onshape_cancel", id: callId });
      });
      log(`onshape call ${callId}: ${call.method} ${new URL(call.url).pathname}`);
      send({
        type: "onshape_request",
        id: callId,
        ...call,
        accept: request.headers.accept ?? "application/json",
        // The background checks it, where the call runs with the user's session.
        ...(typeof asUser === "string" ? { asUser } : {}),
      });
    });
  });

  /** Writes the browser's answer back to the server. One for a call nobody waits for is dropped. */
  const answer = (message: OnshapeAnswer) => {
    const call = calls.get(message.id);
    if (!call) return;
    const { response } = call;
    if (message.type === "onshape_response") {
      log(
        `onshape call ${message.id} answered ${message.status}${message.refused ? ` (${message.refused})` : ""}`,
      );
      if (message.status === 0) {
        calls.delete(message.id);
        // A call that failed mid-body: the status already went out, so cut the body short.
        if (response.headersSent) return response.destroy();
        // The browser did not make the call, and the server is told which way.
        if (message.refused)
          return response
            .writeHead(message.refused === "no-tab" ? 503 : 409, {
              [VERDICT_HEADER]: message.refused,
            })
            .end();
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
    /** This relay's id: the same for the life of the host process, and no other host's. */
    id,
    /** The Onshape user the background reports now, or null. Told to a server that asks. */
    setUser: (reported: string | null) => {
      userId = reported;
    },
    /**
     * Accepts calls that carry `value` from now on, and no other secret. The host makes one and
     * gives it to its server: in the bootstrap envelope of a server it starts, or through the
     * relay route of the desktop's server it attached to (`host.ts`).
     */
    useSecret: (value: string) => {
      secret = digest(value);
    },
    /** What the extension can do, as the handshake decided (`Verdict`'s `on`). */
    useExtension: (capabilities: ReadonlyArray<Capability>) => {
      extension = capabilities;
    },
    close: () => {
      server.close();
      for (const { response } of calls.values()) response.destroy();
      calls.clear();
    },
  };
}
