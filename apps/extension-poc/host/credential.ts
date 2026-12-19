/**
 * PROTOTYPE. The credential the extension's pages get, in both of the host's modes. The host holds
 * the server's own token (from the desktop's `runtime/server.json`, or the one it started its
 * server with) and never sends it to the browser. For each page that asks, it gets the server to
 * issue a credential of the pages' own (`BROWSER_EXTENSION_SESSION_PATH` in contracts), and sends
 * that.
 *
 *   const pages = pageCredentials({ log });
 *   const token = await pages.forPage(server);          // server: { httpUrl, token } the host holds
 *   const stale = await pages.isStale(server, kept);    // a page checks its server
 *   await pages.revokeAll();                            // when the host exits
 *
 * - `kept` is the credential a page already has, which it sends when it checks whether its server
 *   is still there. While the server accepts it, the page keeps it. Otherwise the page is told it
 *   is stale, starts over, and asks for a new one. A check issues nothing.
 * - A credential has the web app's scopes. It cannot give the server a relay or issue another,
 *   and the server ends it after a while unused and when it stops. See `EnvironmentAuth.ts`.
 * - When the host exits it revokes what it issued. A host that is killed revokes nothing: those
 *   credentials end unused, or with the server.
 * - When the server will not issue one, `forPage` throws. The host never falls back to its own
 *   token.
 */
import {
  BROWSER_EXTENSION_SESSION_PATH,
  BrowserExtensionSessionGrant,
  type BrowserExtensionSessionRevocation,
} from "@cadsense/contracts/browserExtension";
import * as Schema from "effect/Schema";

import { type Server, sessionFor } from "./server-lock.ts";

const decodeGrant = Schema.decodeUnknownOption(BrowserExtensionSessionGrant);

/** How long the server gets to issue or revoke. It is on this machine. */
const CALL_TIMEOUT_MS = 2_000;

export function pageCredentials(options: {
  /** One line for the host's log. Never given a token. */
  readonly log: (line: string) => void;
}) {
  /** What this host issued, so it can revoke it at exit. */
  const issued: Array<{ readonly server: Server; readonly sessionId: string }> = [];

  return {
    /**
     * Whether `server` still accepts `kept`, the credential a page sends to check its server. It
     * issues nothing: a page whose credential is stale starts over and asks for a new one.
     */
    isStale: async (server: Server, kept: string): Promise<boolean> =>
      kept === server.token || (await sessionFor(server.httpUrl, kept)) !== true,
    /** A new credential for a page of the extension on `server`. Throws when none can be had. */
    forPage: async (server: Server): Promise<string> => {
      const response = await fetch(new URL(BROWSER_EXTENSION_SESSION_PATH, server.httpUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}` },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const grant = decodeGrant(response.ok ? await response.json().catch(() => null) : null);
      if (grant._tag === "None")
        throw new Error(
          `${server.httpUrl} did not issue a credential for the extension's pages: it answered ${response.status}.`,
        );
      issued.push({ server, sessionId: grant.value.sessionId });
      options.log(`${server.httpUrl} issued the extension's pages ${grant.value.sessionId}`);
      return grant.value.token;
    },
    /** Revokes everything this host issued. A server that has gone is skipped. */
    revokeAll: async () => {
      await Promise.allSettled(
        issued.splice(0).map(async ({ server, sessionId }) => {
          const body: BrowserExtensionSessionRevocation = { sessionId };
          const response = await fetch(new URL(BROWSER_EXTENSION_SESSION_PATH, server.httpUrl), {
            method: "DELETE",
            headers: {
              authorization: `Bearer ${server.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
          });
          if (response.status === 204) options.log(`revoked ${sessionId} at ${server.httpUrl}`);
        }),
      );
    },
  };
}
