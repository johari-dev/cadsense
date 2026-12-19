/**
 * Whether this desktop app sets itself up for the browser extension: registering the extension's
 * native messaging host and publishing `runtime/server.json`. Off unless
 * `CADSENSE_REGISTER_EXTENSION_HOST=1`, until the extension ships: registration writes the user's
 * browser setup, and the runtime file puts the server's token on disk.
 */
// EXPERIMENTAL BUILD ONLY: on by default, so a packaged build opened from Finder sets itself up
// for the extension. `CADSENSE_REGISTER_EXTENSION_HOST=0` still turns it off.
export const extensionCompanionEnabled = (): boolean =>
  process.env.CADSENSE_REGISTER_EXTENSION_HOST !== "0";
