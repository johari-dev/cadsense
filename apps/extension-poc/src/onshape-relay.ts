/**
 * PROTOTYPE. The rules for an Onshape call that travels from the server through the host and the
 * background to a tab, which makes it with the user's Onshape session:
 *
 *   allowedOnshapeCall(method, url)  which calls may be made at all
 *   relayTab(tabs, url)              which tab's session makes one
 *
 * The host applies `allowedOnshapeCall` before a call leaves it. `content.ts` holds a copy of the
 * same rule as `allowedCall` and applies it again in the page. This file imports nothing at
 * runtime, so the content script can import it in place of its copy.
 */
import type { TabInfo } from "./protocol.ts";

const ONSHAPE_ORIGIN = "https://cad.onshape.com";
/**
 * The only calls that change anything at Onshape: starting an export of an assembly or part
 * studio. The same two endpoints the server allows (`readJson` in
 * `apps/server/src/onshape/OnshapeConnections.ts`).
 */
const EXPORT_PATH =
  /^\/api\/v\d+\/(?:assemblies|partstudios)\/d\/[0-9a-f]{24}\/[wv]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}\/(?:export\/gltf|translations)$/;

/** A call the rules allow. `url` is the parsed address: the one that was judged. */
export interface AllowedOnshapeCall {
  readonly method: "GET" | "POST";
  readonly url: string;
}

/**
 * The call to make for `method` and the address `raw`, or null when it must be refused. Only
 * Onshape's versioned API, only reads, and the two export endpoints for POST. The address is
 * parsed first, so `/api/../signout` and `/api/%2e%2e/signout` are judged as `/signout`, which is
 * refused. Send the returned address, not `raw`.
 */
export function allowedOnshapeCall(method: string, raw: string): AllowedOnshapeCall | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.origin !== ONSHAPE_ORIGIN || url.username || url.password) return null;
  if (!/^\/api\/v\d+\//.test(url.pathname)) return null;
  // An encoded slash hides a `..` from the parser. Onshape's server may still decode it.
  const hidden = url.pathname.split("/").some((segment) => {
    try {
      return decodeURIComponent(segment)
        .split(/[\\/]/)
        .some((part) => part === "." || part === "..");
    } catch {
      return true;
    }
  });
  if (hidden) return null;
  if (method === "GET") return { method, url: url.href };
  return method === "POST" && EXPORT_PATH.test(url.pathname) ? { method, url: url.href } : null;
}

/** The document an Onshape API address is about, from its path: `/d/<id>` or `/documents/<id>`. */
const calledDocument = (url: string) =>
  URL.canParse(url)
    ? /\/(?:d|documents)\/([0-9a-f]{24})(?:\/|$)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
    : undefined;

/** The document an Onshape tab shows, from its address. */
const shownDocument = (url: string | null) =>
  url !== null && URL.canParse(url)
    ? /^\/documents\/([0-9a-f]{24})(?:\/|$)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
    : undefined;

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
