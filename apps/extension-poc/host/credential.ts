/**
 * PROTOTYPE. The credential the extension's pages get, in both of the host's modes. The host holds
 * the server's own token (from the desktop's `runtime/server.json`, or the one it started its
 * server with) and never sends it to the browser. For each page that asks, it gets the server to
 * issue a credential of the pages' own (`BROWSER_EXTENSION_SESSION_PATH` in contracts), and sends
 * that.
 *
 *   const pages = pageCredentials({ log, relayId: relay.id });
 *   const token = await pages.forPage(server);          // server: { httpUrl, token } the host holds
 *   const stale = await pages.isStale(server, kept);    // a page checks its server
 *   await pages.revokeAll();                            // when the host exits
 *
 * - `kept` is the credential a page already has, which it sends when it checks whether its server
 *   is still there. While the server accepts it, the page keeps it. Otherwise the page is told it
 *   is stale, starts over, and asks for a new one. A check issues nothing.
 * - A credential has the web app's scopes, which are the user's authority. The relay and
 *   credential routes refuse it, and the server ends it after a while unused and when it stops.
 *   See `EnvironmentAuth.ts`.
 * - When the host exits it revokes what it issued, also one still on its way then, which goes to
 *   no page. A host that is killed revokes nothing: those credentials end unused, or with the
 *   server.
 * - When the server will not issue one, `forPage` throws. The host never falls back to its own
 *   token.
 * - With `relayId`, the id of this host's session relay, each credential is asked for bound to
 *   this browser: the server records the relay on it when it holds that relay, and the page's
 *   Onshape work then runs in this browser, as the account signed in here. Without it, or when
 *   the server does not hold the relay, the page's work picks a browser as the desktop's does.
 */
import {
  BROWSER_EXTENSION_SESSION_PATH,
  BrowserExtensionSessionGrant,
  type BrowserExtensionSessionRequest,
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
  /** This host's session relay (`relay.id`), which the pages' credentials are bound to. */
  readonly relayId?: string;
}) {
  /** What this host issued, so it can revoke it at exit. */
  const issued: Array<{ readonly server: Server; readonly sessionId: string }> = [];
  /** Issues on their way to a server now. `revokeAll` waits for them, to revoke them too. */
  const onTheirWay = new Set<Promise<string>>();
  /** Set by `revokeAll`. From then on what is issued goes to no page. */
  let closing = false;

  /** Asks `server` for a credential, and records it for `revokeAll`. Gives its token. */
  const issue = async (server: Server) => {
    const body: BrowserExtensionSessionRequest =
      options.relayId === undefined ? {} : { relayId: options.relayId };
    const response = await fetch(new URL(BROWSER_EXTENSION_SESSION_PATH, server.httpUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const grant = decodeGrant(response.ok ? await response.json().catch(() => null) : null);
    if (grant._tag === "None")
      throw new Error(
        `${server.httpUrl} did not issue a credential for the extension's pages: it answered ${response.status}.`,
      );
    issued.push({ server, sessionId: grant.value.sessionId });
    const bound =
      grant.value.relayId === undefined ? "bound to no browser" : "bound to this browser";
    options.log(
      `${server.httpUrl} issued the extension's pages ${grant.value.sessionId}, ${bound}`,
    );
    return grant.value.token;
  };

  return {
    /**
     * Whether `server` still accepts `kept`, the credential a page sends to check its server. It
     * issues nothing: a page whose credential is stale starts over and asks for a new one.
     */
    isStale: async (server: Server, kept: string): Promise<boolean> =>
      kept === server.token || (await sessionFor(server.httpUrl, kept)) !== true,
    /**
     * A new credential for a page of the extension on `server`. Throws when none can be had, and
     * when the host started to exit while it was on its way: `revokeAll` revokes that one.
     */
    forPage: async (server: Server): Promise<string> => {
      if (closing) throw new Error("The host is letting go of its server.");
      const onItsWay = issue(server);
      onTheirWay.add(onItsWay);
      try {
        const token = await onItsWay;
        if (closing) throw new Error("The host is letting go of its server.");
        return token;
      } finally {
        onTheirWay.delete(onItsWay);
      }
    },
    /**
     * Revokes everything this host issued, also what was on its way when this was called, which
     * no page gets. A server that has gone is skipped.
     */
    revokeAll: async () => {
      closing = true;
      await Promise.allSettled(onTheirWay);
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
