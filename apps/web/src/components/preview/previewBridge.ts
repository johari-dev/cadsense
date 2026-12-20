import { platform } from "~/platform";

/**
 * Module-level handle to the desktop preview bridge.
 *
 * Resolved once at import time so React hooks don't pay for repeated
 * platform lookups on every render. `null` in a browser, where there's no
 * Electron host.
 */
export const previewBridge = platform.desktop?.preview ?? null;
