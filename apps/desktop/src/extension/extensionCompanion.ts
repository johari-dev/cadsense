/**
 * Whether this desktop app sets itself up for the browser extension: registering the extension's
 * native messaging host and publishing `runtime/server.json`. Off unless
 * `CADSENSE_REGISTER_EXTENSION_HOST=1`, until the extension ships: registration writes the user's
 * browser setup, the runtime file puts the server's token on disk, and packaged builds have no
 * host for either to serve yet.
 */
export const extensionCompanionEnabled = (): boolean =>
  process.env.CADSENSE_REGISTER_EXTENSION_HOST === "1";
