/**
 * PROTOTYPE. What the extension's parts agree on: the native host's name, the messages on the
 * native messaging port, and the messages on a content script's port to the background.
 *
 * The host starts the real Cadsense server and answers `open_backend` with where it is. The
 * server reads Onshape through the browser: the host sends each call as `onshape_request`, and a
 * tab signed in to Onshape answers it.
 */
import * as Schema from "effect/Schema";

/** Native messaging host name. Chrome looks up the host manifest by it. */
export const HOST_NAME = "app.cadsense.extension_poc";

/** Background to host. */
export const ExtensionMessage = Schema.Union([
  /** Starts the real Cadsense server, once, and answers with `backend` or `backend_failed`. */
  Schema.Struct({ type: Schema.Literal("open_backend") }),
  /** The answer to an `onshape_request`. Status 0 means the browser could not make the call. */
  Schema.Struct({
    type: Schema.Literal("onshape_response"),
    id: Schema.Number,
    status: Schema.Number,
    contentType: Schema.NullOr(Schema.String),
    retryAfter: Schema.NullOr(Schema.String),
    /** With status 0: the browser had no Onshape tab to take the call. */
    noTab: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** One base64 piece of that answer's body. Every answer with a status ends with a `last` piece. */
  Schema.Struct({
    type: Schema.Literal("onshape_chunk"),
    id: Schema.Number,
    data: Schema.String,
    last: Schema.Boolean,
  }),
]);
export type ExtensionMessage = typeof ExtensionMessage.Type;

/** Host to background. Chrome drops the port if one of these is larger than 1 MB. */
export const HostMessage = Schema.Union([
  /** The real Cadsense server: where the desktop's web app loads from, and its bearer token. */
  Schema.Struct({ type: Schema.Literal("backend"), httpUrl: Schema.String, token: Schema.String }),
  Schema.Struct({ type: Schema.Literal("backend_failed"), message: Schema.String }),
  /** One Onshape API call for a tab to make with the browser's Onshape session. */
  Schema.Struct({
    type: Schema.Literal("onshape_request"),
    id: Schema.Number,
    /** Cadsense only reads: GET, and POST to start an export. See `allowedOnshapeCall`. */
    method: Schema.Literals(["GET", "POST"]),
    url: Schema.String,
    accept: Schema.String,
    /** JSON text. Present on a POST. */
    body: Schema.optionalKey(Schema.String),
  }),
]);
export type HostMessage = typeof HostMessage.Type;
export type OnshapeRequest = Extract<HostMessage, { type: "onshape_request" }>;

/**
 * The background's answer to `open_backend` from a page. Why there is no server:
 *
 * - `not_installed`: the browser found no native host, so Cadsense desktop is not installed.
 * - `host_stopped`: the host started and went away before it answered.
 * - `server_failed`: the host runs, and its server did not start.
 */
export type BackendAnswer =
  | { readonly ok: true; readonly httpUrl: string; readonly token: string }
  | {
      readonly ok: false;
      readonly reason: "not_installed" | "host_stopped" | "server_failed";
      readonly message: string;
    };

/** What a content script reports about its Onshape page. `url` is null off a document tab. */
export interface TabInfo {
  readonly url: string | null;
  readonly title: string;
  /** Null until Onshape has answered the sign-in check. */
  readonly signedIn: boolean | null;
}

/** A content script to the background: its page, and the answer to an Onshape call in pieces. */
export type TabMessage =
  | { readonly type: "tab"; readonly tab: TabInfo }
  | {
      readonly type: "fetched";
      readonly id: number;
      /** 0 when the call was refused or failed before Onshape answered. No chunks follow. */
      readonly status: number;
      readonly contentType: string | null;
      readonly retryAfter: string | null;
    }
  | { readonly type: "chunk"; readonly id: number; readonly data: string; readonly last: boolean };

/** The background to a content script: one Onshape call to make with the page's session. */
export interface TabRequest {
  readonly type: "fetch";
  readonly request: Pick<OnshapeRequest, "id" | "method" | "url" | "accept" | "body">;
}
