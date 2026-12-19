/**
 * PROTOTYPE. Which tab's session makes an Onshape call that travels from the server through the
 * host and the background to a tab (`relayTab`). Which calls may be made at all is
 * `allowedOnshapeCall` in `@cadsense/contracts/onshapeUrls`, which the host and the content
 * script both apply.
 */
import { parseOnshapeTabUrl } from "@cadsense/contracts/onshapeUrls";

import type { TabInfo } from "./protocol.ts";

/** The document an Onshape API address is about, from its path: `/d/<id>` or `/documents/<id>`. */
const calledDocument = (url: string) =>
  URL.canParse(url)
    ? /\/(?:d|documents)\/([0-9a-f]{24})(?:\/|$)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
    : undefined;

/** The document an Onshape tab shows, from its address. */
const shownDocument = (url: string | null) =>
  url === null ? undefined : parseOnshapeTabUrl(url)?.documentId;

/**
 * The tab whose session makes the Onshape call to `url`, out of the connected `tabs`, or null
 * when none may.
 *
 * - A call about a document goes through a tab that shows that document.
 * - With no such tab it goes through a signed-in tab on another document, and `fallback` is
 *   true so the caller can log it. A signed-out tab could only read a public document, and is
 *   not used for one it does not show.
 * - A call that names no document, such as the sign-in check, goes through any tab, a signed-in
 *   one first.
 *
 * The choice is made per call from the tabs connected right now, so a tab that closes is never
 * chosen and another takes over.
 */
export function relayTab<Tab extends { readonly info: TabInfo }>(
  tabs: Iterable<Tab>,
  url: string,
): { readonly tab: Tab; readonly fallback: boolean } | null {
  const connected = [...tabs];
  const signedIn = connected.find((tab) => tab.info.signedIn === true);
  const document = calledDocument(url);
  if (document === undefined) {
    const tab = signedIn ?? connected[0];
    return tab ? { tab, fallback: false } : null;
  }
  const showing = connected.find((tab) => shownDocument(tab.info.url) === document);
  if (showing) return { tab: showing, fallback: false };
  return signedIn ? { tab: signedIn, fallback: true } : null;
}
