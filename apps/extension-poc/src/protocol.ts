/**
 * PROTOTYPE. What the extension's parts agree on: the native host's name, the messages on the
 * native messaging port, and the messages on a content script's port to the background.
 *
 * The host answers `open_backend` with where the real Cadsense server is: the desktop app's, or
 * in standalone mode one the host starts (`host/host.ts`). The server reads Onshape through the
 * browser: the host sends each call as `onshape_request`, and a tab signed in to Onshape answers
 * it.
 *
 * A call's `id` is its name on every hop: host, background, content script, and back. The host
 * makes it from its own random id and a count (`host/relay.ts`), so no two host processes ever
 * make the same one, and an answer can only match the call it was made for.
 */
import * as Schema from "effect/Schema";

/** Native messaging host name. Chrome looks up the host manifest by it. */
export const HOST_NAME = "app.cadsense.extension_poc";
/** Background to host. */
export const ExtensionMessage = Schema.Union([
  /**
   * Asks where the real Cadsense server is. The host answers each one with `backend` or
   * `backend_failed`, and looks again each time: the server may have gone or moved.
   * `credential` is the one a page already has. The host answers with it again while the server
   * still accepts it, and otherwise with a new one.
   */
  Schema.Struct({
    type: Schema.Literal("open_backend"),
    credential: Schema.optionalKey(Schema.String),
  }),
  /** The answer to an `onshape_request`. Status 0 means the browser could not make the call. */
  Schema.Struct({
    type: Schema.Literal("onshape_response"),
    id: Schema.String,
    status: Schema.Number,
    contentType: Schema.NullOr(Schema.String),
    retryAfter: Schema.NullOr(Schema.String),
    /**
     * With status 0, when the call was refused before any tab made it:
     *
     * - `no-tab`: the browser had no Onshape tab to take the call.
     * - `wrong-user`: the call named an Onshape user (`asUser`), and the tab is signed in as
     *   another, as none, or does not know who.
     *
     * Without it, a tab took the call and could not make it.
     */
    refused: Schema.optionalKey(Schema.Literals(["no-tab", "wrong-user"])),
  }),
  /** One base64 piece of that answer's body. Every answer with a status ends with a `last` piece. */
  Schema.Struct({
    type: Schema.Literal("onshape_chunk"),
    id: Schema.String,
    data: Schema.String,
    last: Schema.Boolean,
  }),
  /**
   * The Onshape user the browser's tabs report now, or null: signed out, not known yet, or no
   * Onshape tab is open. Sent when it changes, and to a host that starts while one is known.
   * The host tells a server that asks who its relay is.
   */
  Schema.Struct({ type: Schema.Literal("onshape_user"), userId: Schema.NullOr(Schema.String) }),
]);
export type ExtensionMessage = typeof ExtensionMessage.Type;

/** Host to background. Chrome drops the port if one of these is larger than 1 MB. */
export const HostMessage = Schema.Union([
  /**
   * The real Cadsense server: where the desktop's web app loads from, and the bearer token the
   * extension's pages use there. That is a credential the server issued for them
   * (`host/credential.ts`), never the server's own token.
   */
  Schema.Struct({ type: Schema.Literal("backend"), httpUrl: Schema.String, token: Schema.String }),
  /**
   * There is no server. With `reason`, the Cadsense desktop app is not running, which the user
   * can fix. Without, the host's own server did not start (standalone mode). `message` is for the
   * log and the card's detail.
   */
  Schema.Struct({
    type: Schema.Literal("backend_failed"),
    message: Schema.String,
    reason: Schema.optionalKey(Schema.Literal("desktop_not_running")),
  }),
  /** One Onshape API call for a tab to make with the browser's Onshape session. */
  Schema.Struct({
    type: Schema.Literal("onshape_request"),
    id: Schema.String,
    /** Cadsense only reads: GET, and POST to start an export. See `allowedOnshapeCall`. */
    method: Schema.Literals(["GET", "POST"]),
    url: Schema.String,
    accept: Schema.String,
    /** JSON text. Present on a POST. */
    body: Schema.optionalKey(Schema.String),
    /**
     * The Onshape user the call must run as (the `id` of Onshape's `sessioninfo`). The tab
     * refuses the call unless it is signed in as that user. Without it, whoever is signed in.
     */
    asUser: Schema.optionalKey(Schema.String),
  }),
  /**
   * The server stopped waiting for the `onshape_request` with this id: its deadline passed, its
   * operation was stopped, or it went away. The tab stops the call, and nothing more about it
   * is to come back.
   */
  Schema.Struct({ type: Schema.Literal("onshape_cancel"), id: Schema.String }),
]);
export type HostMessage = typeof HostMessage.Type;
export type OnshapeRequest = Extract<HostMessage, { type: "onshape_request" }>;
export type OnshapeCancel = Extract<HostMessage, { type: "onshape_cancel" }>;

/**
 * The background's answer to `open_backend` from a page. Why there is no server:
 *
 * - `not_installed`: the browser found no native host, so Cadsense desktop is not installed.
 * - `desktop_not_running`: the host runs, and found no running Cadsense desktop to attach to.
 * - `host_stopped`: the host started and went away before it answered.
 * - `server_failed`: the host runs, and its own server did not start (standalone mode).
 */
export type BackendAnswer =
  | { readonly ok: true; readonly httpUrl: string; readonly token: string }
  | {
      readonly ok: false;
      readonly reason: "not_installed" | "desktop_not_running" | "host_stopped" | "server_failed";
      readonly message: string;
    };

/** What a content script reports about its Onshape page. `url` is null off a document tab. */
export interface TabInfo {
  readonly url: string | null;
  readonly title: string;
  /** Null until Onshape has answered the sign-in check. */
  readonly signedIn: boolean | null;
  /**
   * The signed-in Onshape user: the `id` in Onshape's `sessioninfo` answer. Null when signed
   * out, not answered yet, or the answer had no id.
   */
  readonly userId: string | null;
}

/** A content script to the background: its page, and the answer to an Onshape call in pieces. */
export type TabMessage =
  | { readonly type: "tab"; readonly tab: TabInfo }
  | {
      readonly type: "fetched";
      readonly id: string;
      /** 0 when the call was refused or failed before Onshape answered. No chunks follow. */
      readonly status: number;
      readonly contentType: string | null;
      readonly retryAfter: string | null;
      /** With status 0: the call named a user the page is not signed in as, so it was not made. */
      readonly refused?: "wrong-user";
    }
  | { readonly type: "chunk"; readonly id: string; readonly data: string; readonly last: boolean };

/**
 * The background to a content script: one Onshape call to make with the page's session
 * (`fetch`), or stop the call with this id and say nothing more about it (`cancel`).
 */
export type TabRequest =
  | {
      readonly type: "fetch";
      readonly request: Pick<
        OnshapeRequest,
        "id" | "method" | "url" | "accept" | "body" | "asUser"
      >;
    }
  | { readonly type: "cancel"; readonly id: string };
