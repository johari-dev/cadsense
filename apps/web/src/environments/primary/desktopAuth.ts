/**
 * The bearer token for the primary environment's server. It has two sources:
 *
 * - The desktop app's Electron bridge, which started the server.
 * - The browser extension, which starts the server through its native host and frames this app
 *   with the token in the URL fragment: `#cadsense-token=<token>`. A fragment never reaches the
 *   server or its logs. The token is moved to this frame's session storage at first read, so a
 *   reload keeps it, and the fragment is cleared from the address.
 *
 * Without either, the server needs no token (a development backend on loopback).
 */
const FRAGMENT_KEY = "cadsense-token";
const STORAGE_KEY = "cadsense:primary-bearer-token";

let desktopBearerTokenPromise: Promise<string> | null = null;

/** The token the extension passed, taking it out of the fragment on first use. */
function readEmbeddedToken(): string | null {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const passed = fragment.get(FRAGMENT_KEY);
  if (passed) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, passed);
    } catch {
      // Storage can be unavailable. The token then lasts until this frame reloads.
    }
    fragment.delete(FRAGMENT_KEY);
    const rest = fragment.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`,
    );
    return passed;
  }
  try {
    return window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(readEmbeddedToken());
  }

  desktopBearerTokenPromise ??= bridge.getLocalEnvironmentBearerToken().catch((error) => {
    desktopBearerTokenPromise = null;
    throw error;
  });
  return desktopBearerTokenPromise;
}

export function __resetDesktopPrimaryAuthForTests(): void {
  desktopBearerTokenPromise = null;
}
