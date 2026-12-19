/**
 * The bearer token for the primary environment's server. It has two sources:
 *
 * - The desktop app's Electron bridge, which started the server.
 * - The browser extension, which frames this app with a token in the URL fragment
 *   (`embeddedAppUrl` in contracts). That is a credential the server issued for the extension's
 *   pages, not the desktop's own token: it lacks the `extension:host` scope, and the server ends
 *   it when it goes unused or is revoked (`EnvironmentAuth.ts` in the server). A fragment never
 *   reaches the server or its logs. The token is moved to this frame's session storage at first
 *   read, so a reload keeps it, and the fragment is cleared from the address.
 *
 * Without either, the server needs no token (a development backend on loopback).
 */
import { takeEmbedToken } from "@cadsense/contracts";

const STORAGE_KEY = "cadsense:primary-bearer-token";

let desktopBearerTokenPromise: Promise<string> | null = null;

/** The token the extension passed, taking it out of the fragment on first use. */
function readEmbeddedToken(): string | null {
  const { token, hash } = takeEmbedToken(window.location.hash);
  if (token) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, token);
    } catch {
      // Storage can be unavailable. The token then lasts until this frame reloads.
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
    return token;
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
