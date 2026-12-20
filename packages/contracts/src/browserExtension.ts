/**
 * What the desktop app, its server and the browser extension's native messaging host agree on.
 *
 * The desktop app can register the native messaging host with the installed browsers (opt-in for
 * now), and while its server is ready it publishes where that server is in
 * `<baseDir>/runtime/server.json`. The host reads that file to attach to the desktop's server, so
 * the extension and the desktop app show one database. The host then gives that server its
 * browser session relay through the routes at `ONSHAPE_SESSION_RELAY_PATH`.
 */
import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OnshapeSessionRelayBootstrap } from "./desktopBootstrap.ts";
import { isAppPath, isSidebarTabUrl } from "./sidebarEmbed.ts";

/**
 * The native messaging host name. A browser looks the host manifest up by it. Must equal
 * `HOST_NAME` in `apps/extension-poc/src/protocol.ts`.
 */
export const BROWSER_EXTENSION_NATIVE_HOST_NAME = "app.cadsense.extension_poc";

/**
 * The extension's ID, which Chrome derives from the `key` in `apps/extension-poc/public/manifest.json`.
 * The host manifest allows only this extension to start the host.
 */
export const BROWSER_EXTENSION_ID = "hijgapdckifoollegoihmjnlghhmbjoi";

/**
 * The native host as one self-contained script. `vp pack` in `apps/extension-poc` writes it to
 * `dist-host/<file>`, the desktop build puts it in the app's resources under `<directory>/`, and
 * a packaged app copies it beside the launcher it registers.
 */
export const BROWSER_EXTENSION_HOST_BUNDLE = {
  directory: "native-host",
  file: "extension-host.mjs",
} as const;

/**
 * The arguments the desktop's launcher passes the host. A browser adds its own after them (the
 * extension's origin, and on Windows `--parent-window`), which the host ignores.
 *
 * - `runtimeFile`: the path of this app's `runtime/server.json`.
 * - `desktopVersion`: the version of the desktop app that wrote the launcher. The host tells the
 *   extension, which can then say which side to update.
 */
export const BROWSER_EXTENSION_HOST_FLAGS = {
  runtimeFile: "--runtime-file",
  desktopVersion: "--desktop-version",
} as const;

/**
 * The environment variables the host obeys for development and the end-to-end runs only. The
 * desktop's launcher unsets each of them, and the bundled host the desktop ships ignores the
 * end-to-end ones (it is built with them off), so a variable a developer exported once cannot
 * change a user's host.
 *
 * - `standaloneHome`: the host starts a server of its own on this data folder. A launcher's
 *   `--runtime-file` wins over it.
 * - `relaySecret`, `wireLog`, `hostHello`: see `apps/extension-poc/host/host.ts`.
 */
export const BROWSER_EXTENSION_HOST_DEVELOPMENT_VARIABLES = {
  standaloneHome: "CADSENSE_POC_HOME",
  relaySecret: "CADSENSE_POC_E2E_RELAY_SECRET",
  wireLog: "CADSENSE_POC_E2E_WIRE_LOG",
  hostHello: "CADSENSE_POC_E2E_HOST_HELLO",
} as const;

/** Where the runtime file lives, as path segments under the Cadsense base directory. */
export const DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS = ["runtime", "server.json"] as const;

/**
 * The content of `<baseDir>/runtime/server.json`. The file exists only while the desktop app's
 * server is ready, and only its user can read it.
 */
export const DesktopServerRuntimeFile = Schema.Struct({
  /** The server's HTTP origin, for example `http://127.0.0.1:3773/`. */
  httpUrl: Schema.String,
  /** The bearer token the server requires on every call. */
  token: Schema.String,
  /** The desktop app's process. A reader checks it still runs before it trusts the file. */
  pid: PositiveInt,
});
export type DesktopServerRuntimeFile = typeof DesktopServerRuntimeFile.Type;

/**
 * Where a host registers its browser session relay with a running server, and takes it back:
 *
 *   PUT    <path>  { socketPath, secret }   204. Replaces a relay already on that socket.
 *   DELETE <path>  { socketPath }           204, also when no relay was on that socket.
 *
 * Both need the server's bearer token, with the scope that operating the server needs. A body that
 * is not this shape gets 400. The server keeps relays in memory only.
 */
export const ONSHAPE_SESSION_RELAY_PATH = "/api/onshape/session-relay";

/** The body of the PUT: the relay `OnshapeSessionRelayBootstrap` describes, named for the wire. */
export const OnshapeSessionRelayRegistration = Schema.Struct({
  socketPath: OnshapeSessionRelayBootstrap.fields.socket,
  secret: OnshapeSessionRelayBootstrap.fields.secret,
});
export type OnshapeSessionRelayRegistration = typeof OnshapeSessionRelayRegistration.Type;

/** The body of the DELETE. */
export const OnshapeSessionRelayRemoval = Schema.Struct({
  socketPath: OnshapeSessionRelayBootstrap.fields.socket,
});
export type OnshapeSessionRelayRemoval = typeof OnshapeSessionRelayRemoval.Type;

/**
 * What a server may ask of a relay on the relay's own socket, to tie an operation to one browser
 * and one Onshape account. Each needs the relay's secret, as every request there does. The
 * host's side is `apps/extension-poc/host/relay.ts`, the server's is `OnshapeSessionRelay.ts`.
 *
 *   GET <ONSHAPE_RELAY_STATUS_PATH>   200 with `OnshapeSessionRelayStatus`: who the relay is.
 *
 * And on a call:
 *
 * - `ONSHAPE_RELAY_ID_HEADER`: the call is for the relay with this id only. A relay with
 *   another id refuses it and passes it to no tab.
 * - `ONSHAPE_RELAY_USER_HEADER`: the call must run as this Onshape user. A tab signed in as
 *   another user, as none, or whose user is not known, refuses it.
 */
export const ONSHAPE_RELAY_STATUS_PATH = "/relay";
export const ONSHAPE_RELAY_ID_HEADER = "x-cadsense-relay-id";
export const ONSHAPE_RELAY_USER_HEADER = "x-cadsense-onshape-user";

/** A relay's answer to `GET <ONSHAPE_RELAY_STATUS_PATH>`. */
export const OnshapeSessionRelayStatus = Schema.Struct({
  /**
   * Random, made when the host process starts, and the same for its life. A host that starts
   * again has another, and so has another browser's host.
   */
  id: TrimmedNonEmptyString,
  /**
   * The Onshape user (the `id` of Onshape's `sessioninfo`) that the browser's tabs last
   * reported, or null: signed out, not asked yet, or no Onshape tab is open.
   */
  userId: Schema.NullOr(TrimmedNonEmptyString),
});
export type OnshapeSessionRelayStatus = typeof OnshapeSessionRelayStatus.Type;

/**
 * Where the native host gets the extension's pages a credential of their own, and revokes it.
 * The host reads the desktop's long-lived token from `server.json` and keeps it out of the
 * browser.
 *
 *   POST   <path>  { relayId? }      200 with `BrowserExtensionSessionGrant`
 *   DELETE <path>  { sessionId }     204, also for a session that has already ended
 *
 * With `relayId` (`BrowserExtensionSessionRequest`), the host names its own session relay. When
 * the server holds a relay that answers with that id, it records it on the credential, and the
 * page's Onshape work runs in that browser. A body is optional: with none, or a relay the server
 * does not hold, the credential is issued bound to no browser.
 *
 * Both need the desktop's token, with the `extension:host` scope. A credential issued here has
 * the web app's scopes and not that one, so these routes and the relay routes refuse it. That is
 * no security boundary: the web app's scopes are the user's authority. It lives in the server's
 * memory only, so it ends with the server process. It ends when
 * it has not been used for `idleTimeoutMs`. A request with it, or a websocket opened with a
 * ticket it got, is a use, and an open websocket keeps it alive.
 */
export const BROWSER_EXTENSION_SESSION_PATH = "/api/auth/extension-session";

/** The body of the POST: the id of the asking host's relay (`OnshapeSessionRelayStatus.id`). */
export const BrowserExtensionSessionRequest = Schema.Struct({
  relayId: Schema.optionalKey(OnshapeSessionRelayStatus.fields.id),
});
export type BrowserExtensionSessionRequest = typeof BrowserExtensionSessionRequest.Type;

export const BrowserExtensionSessionGrant = Schema.Struct({
  /** The bearer token for the extension's pages. */
  token: TrimmedNonEmptyString,
  /** Names the session in the server's view of who is connected, and to revoke it. */
  sessionId: TrimmedNonEmptyString,
  idleTimeoutMs: PositiveInt,
  /** The relay the credential is bound to, when the server held the one the host named. */
  relayId: Schema.optionalKey(OnshapeSessionRelayStatus.fields.id),
});
export type BrowserExtensionSessionGrant = typeof BrowserExtensionSessionGrant.Type;

export const BrowserExtensionSessionRevocation = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type BrowserExtensionSessionRevocation = typeof BrowserExtensionSessionRevocation.Type;

/** What the desktop app tells its settings page about the browser extension. */
export const DesktopBrowserExtensionStateSchema = Schema.Struct({
  /** True when at least one installed browser has this app's native messaging host manifest. */
  nativeHostRegistered: Schema.Boolean,
});
export type DesktopBrowserExtensionState = typeof DesktopBrowserExtensionStateSchema.Type;

/**
 * What the Onshape page knows about its own sign-in, from Onshape's `sessioninfo`: whether the
 * page is signed in, and the account's name when Onshape gives one.
 */
export const OnshapePageSession = Schema.Struct({
  signedIn: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
});
export type OnshapePageSession = typeof OnshapePageSession.Type;

/**
 * One parameter of the configuration a tab's address names, as Onshape shows it to a person: the
 * parameter's id in the address, its name, and its value with Onshape's display units ("30 in").
 * The Onshape page reads these from Onshape (`onshapeConfigurationNamesUrl`).
 */
export const OnshapeConfigurationName = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  value: Schema.String,
});
export type OnshapeConfigurationName = typeof OnshapeConfigurationName.Type;

/**
 * A message posted between the Onshape page, the extension's `desktop.html` and the web app it
 * frames as the Onshape sidebar. `sidebarEmbed.ts` says who sends each kind, and holds the
 * extension's decoder for it, which must give this Schema's answers.
 */
export const SidebarEmbedMessage = Schema.Union([
  Schema.Struct({ cadsensePanel: Schema.Literals(["ready", "close"]) }),
  Schema.Struct({ cadsenseOpenTab: Schema.String.check(Schema.makeFilter(isAppPath)) }),
  Schema.Struct({
    cadsenseTab: Schema.Struct({
      url: Schema.String.check(Schema.makeFilter(isSidebarTabUrl)),
      title: Schema.String,
      opened: Schema.optionalKey(Schema.Boolean),
      session: Schema.optionalKey(OnshapePageSession),
      configurationNames: Schema.optionalKey(Schema.Array(OnshapeConfigurationName)),
    }),
  }),
  Schema.Struct({ cadsenseServer: Schema.Literals(["connected", "lost"]) }),
]);
export type SidebarEmbedMessage = typeof SidebarEmbedMessage.Type;
