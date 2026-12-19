import * as Schema from "effect/Schema";

import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A browser session relay a server sends its Onshape calls to. The browser extension's host
 * listens on `socket` (a Unix socket, or a named pipe on Windows) and answers only requests that
 * carry `secret`. A host gives it to a server it starts in the bootstrap envelope, not the
 * environment, because any process of the same user can read another's starting environment. A
 * host gives it to a server that already runs through `ONSHAPE_SESSION_RELAY_PATH`.
 */
export const OnshapeSessionRelayBootstrap = Schema.Struct({
  socket: TrimmedNonEmptyString,
  secret: TrimmedNonEmptyString,
});
export type OnshapeSessionRelayBootstrap = typeof OnshapeSessionRelayBootstrap.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  port: PortSchema,
  // Omitted when the desktop launches the backend inside WSL, since the
  // Windows-side baseDir maps to /mnt/c/... and the Linux side should use its
  // own home directory instead.
  cadsenseHome: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Only the browser extension's host sets it, for a server it starts itself. It is that server's
   * first relay. A server started without it has none until a host registers one.
   */
  onshapeSessionRelay: Schema.optionalKey(OnshapeSessionRelayBootstrap),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/**
 * The exit code of a backend that did not start because another Cadsense server holds its data
 * folder. The desktop app tells the user instead of treating it as a crash.
 */
export const SERVER_STORE_LOCKED_EXIT_CODE = 75;
