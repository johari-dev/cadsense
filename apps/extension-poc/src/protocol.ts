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
 *
 * The handshake. The extension comes from the Chrome Web Store and the host from the desktop
 * app's updater, so the two are often of different releases. The background's first message on
 * each port is `hello`, which says what the extension is (`Hello`), and the host answers with its
 * own `hello` before anything else it sends for the port. `negotiate` then decides, on both
 * sides, what is on, what is off, or which side to update. A host from before the handshake
 * cannot read `hello`, logs it, and answers `open_backend` as before: an answer to `open_backend`
 * before any `hello` is how the background knows such a host, with no timer. The background
 * then shows the card that says to update the desktop, and never uses what that host sent.
 */
import * as Schema from "effect/Schema";

/** Native messaging host name. Chrome looks up the host manifest by it. */
export const HOST_NAME = "app.cadsense.extension_poc";

/**
 * The version of the messages in this file. A side raises it for a change the other side cannot
 * read, and raises its `oldestPeerProtocol` when it no longer works with an older peer.
 * 1 is the first with the handshake, and with a credential of the pages' own.
 */
export const PROTOCOL_VERSION = 1;

/**
 * What each side can do that the other may not, by name:
 *
 * - `onshape-call-binding`: a call tied to one Onshape user (`asUser`, `onshape_user`). Without
 *   it in the extension, the host refuses such a call itself, since no tab would check the user.
 *   Without it in the host, the background tells it no user.
 * - `onshape-cancel`: the host tells the background to stop a call nobody waits for. Without it
 *   in the extension, the host does not send it.
 * - `page-credential`: the pages run on a credential of their own, never the server's token. Both
 *   sides need it (`REQUIRED_CAPABILITIES`).
 */
export const CAPABILITIES = ["onshape-call-binding", "onshape-cancel", "page-credential"] as const;
export type Capability = (typeof CAPABILITIES)[number];
/** A side that lacks one of these is too old for the other. */
const REQUIRED_CAPABILITIES: ReadonlyArray<Capability> = ["page-credential"];

/**
 * The first release of the other side that this side works with, for the card that asks to update
 * it. Null means this side's own release: the desktop and the extension ship from one release at
 * one version, and protocol 1, which each needs of the other, first ships in it. When a release
 * raises `oldestPeerProtocol`, or the first release after this one is out, put its version here.
 */
export const MIN_DESKTOP_VERSION: string | null = null;
export const MIN_EXTENSION_VERSION: string | null = null;

const HelloFields = {
  /** `PROTOCOL_VERSION` of the side that says it. */
  protocol: Schema.Number,
  /** The oldest protocol of the other side that this side works with. */
  oldestPeerProtocol: Schema.Number,
  /** The release of the other side with that protocol, for a card. Null when not known. */
  minPeerVersion: Schema.NullOr(Schema.String),
  /** What this side can do. A name the reader does not know is ignored. */
  capabilities: Schema.Array(Schema.String),
  /**
   * The extension's version, or the desktop app's that wrote the host's launcher. Null when not
   * known: a host installed for development has none.
   */
  version: Schema.NullOr(Schema.String),
};
const HelloMessage = Schema.Struct({ type: Schema.Literal("hello"), ...HelloFields });
/** What one side says about itself in its `hello`. */
export type Hello = Omit<typeof HelloMessage.Type, "type">;

/** This build's protocol, which each side says in its `hello` with its version. */
export const OWN_PROTOCOL = {
  protocol: PROTOCOL_VERSION,
  oldestPeerProtocol: 1,
  capabilities: CAPABILITIES,
} as const;

/**
 * What the handshake decided. With `compatible`, `on` is what both sides can do, `desktopLacks`
 * what the extension can do and the desktop's host cannot, and `extensionLacks` the other way.
 * The two cards name the versions they know: what the other side needs, and what was found.
 */
export type Verdict =
  | {
      readonly kind: "compatible";
      readonly on: ReadonlyArray<Capability>;
      readonly desktopLacks: ReadonlyArray<Capability>;
      readonly extensionLacks: ReadonlyArray<Capability>;
    }
  | {
      readonly kind: "update-desktop";
      readonly needs: string | null;
      readonly found: string | null;
    }
  | {
      readonly kind: "update-extension";
      readonly needs: string | null;
      /** The desktop's version, which needs the newer extension. */
      readonly desktop: string | null;
      readonly found: string | null;
    };

/**
 * Decides from what each side said in `hello`, null for a side that said none (one from before
 * the handshake). The desktop's card comes first: with a desktop too old for the extension, the
 * extension cannot run at all.
 *
 * A side newer than the other (a higher protocol) is judged by its protocol only. Its capabilities
 * may have names, or a shape, the older side cannot read, so the older side neither finds it
 * lacking what it needs nor reports what it lacks. What is on is still only what both list.
 */
export function negotiate(extension: Hello | null, host: Hello | null): Verdict {
  /** Whether `side` lacks what is required, as `judge` can tell: not when `side` is newer. */
  const lacksRequired = (side: Hello, judge: Hello) =>
    side.protocol <= judge.protocol &&
    REQUIRED_CAPABILITIES.some((capability) => !side.capabilities.includes(capability));
  if (
    host === null ||
    (extension !== null &&
      (host.protocol < extension.oldestPeerProtocol || lacksRequired(host, extension)))
  )
    return {
      kind: "update-desktop",
      needs: extension?.minPeerVersion ?? null,
      found: host?.version ?? null,
    };
  if (
    extension === null ||
    extension.protocol < host.oldestPeerProtocol ||
    lacksRequired(extension, host)
  )
    return {
      kind: "update-extension",
      needs: host.minPeerVersion,
      desktop: host.version,
      found: extension?.version ?? null,
    };
  const has = (side: Hello) => (capability: Capability) => side.capabilities.includes(capability);
  return {
    kind: "compatible",
    on: CAPABILITIES.filter((capability) => has(extension)(capability) && has(host)(capability)),
    desktopLacks:
      host.protocol > extension.protocol
        ? []
        : CAPABILITIES.filter((capability) => has(extension)(capability) && !has(host)(capability)),
    extensionLacks:
      extension.protocol > host.protocol
        ? []
        : CAPABILITIES.filter((capability) => has(host)(capability) && !has(extension)(capability)),
  };
}

/**
 * A `hello` read leniently: the protocol number, which every release keeps, and of the rest what
 * can be read (an unreadable version is null, unreadable capabilities none, an unreadable oldest
 * protocol 1). Null when `message` is no `hello` or has no protocol number. Each side reads the
 * other's `hello` with this first, so a newer side that changed a field's type is judged by its
 * protocol (`negotiate`), not taken for one from before the handshake.
 */
export function readHello(message: unknown): Hello | null {
  if (typeof message !== "object" || message === null) return null;
  if (!("type" in message) || message.type !== "hello") return null;
  if (!("protocol" in message) || typeof message.protocol !== "number") return null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const oldest = "oldestPeerProtocol" in message ? message.oldestPeerProtocol : null;
  const capabilities = "capabilities" in message ? message.capabilities : null;
  return {
    protocol: message.protocol,
    oldestPeerProtocol: typeof oldest === "number" ? oldest : 1,
    minPeerVersion: text("minPeerVersion" in message ? message.minPeerVersion : null),
    capabilities: Array.isArray(capabilities)
      ? capabilities.filter((capability): capability is string => typeof capability === "string")
      : [],
    version: text("version" in message ? message.version : null),
  };
}

/** Background to host. */
export const ExtensionMessage = Schema.Union([
  /** The extension's side of the handshake: the first message on each port. */
  HelloMessage,
  /**
   * Asks where the real Cadsense server is. The host answers each one with `backend` or
   * `backend_failed`, and looks again each time: the server may have gone or moved.
   * `credential` is the one a page already has, which it sends to check its server. The host
   * answers with it again, marked `stale` when the server no longer accepts it, and issues
   * nothing for a check: a page with a stale one starts over and asks without one.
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
  /** The host's side of the handshake: its answer to the extension's, before anything else. */
  HelloMessage,
  /**
   * The real Cadsense server: where the desktop's web app loads from, and the bearer token the
   * extension's pages use there. That is a credential the server issued for them
   * (`host/credential.ts`), never the server's own token. `serverVersion` is the server's own
   * version, when it says it. `stale`: the answer to a check with a credential the server no
   * longer accepts, which is `token`.
   */
  Schema.Struct({
    type: Schema.Literal("backend"),
    httpUrl: Schema.String,
    token: Schema.String,
    stale: Schema.optionalKey(Schema.Literal(true)),
    serverVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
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
 * - `desktop_too_old`, `extension_too_old`: the handshake says which side to update
 *   (`negotiate`), with the versions it knows.
 *
 * With a server, `desktop` says what the page should know of the desktop: its version, its
 * server's, and what the extension can do that the desktop cannot (`Verdict`'s `desktopLacks`).
 */
export type BackendAnswer =
  | {
      readonly ok: true;
      readonly httpUrl: string;
      readonly token: string;
      /** The page's own credential, which the server no longer accepts: start over. */
      readonly stale?: true;
      readonly desktop: {
        readonly version: string | null;
        readonly serverVersion: string | null;
        readonly lacks: ReadonlyArray<Capability>;
      };
    }
  | {
      readonly ok: false;
      readonly reason: "not_installed" | "desktop_not_running" | "host_stopped" | "server_failed";
      readonly message: string;
    }
  | ({
      readonly ok: false;
      readonly reason: "desktop_too_old";
      readonly message: string;
    } & Omit<Extract<Verdict, { kind: "update-desktop" }>, "kind">)
  | ({
      readonly ok: false;
      readonly reason: "extension_too_old";
      readonly message: string;
    } & Omit<Extract<Verdict, { kind: "update-extension" }>, "kind">);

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
