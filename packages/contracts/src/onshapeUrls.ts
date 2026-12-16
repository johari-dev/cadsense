/**
 * Onshape's addresses, read the same way by the server, the web app and the browser extension:
 * which Onshape stack a link is on, and the ids in a tab's address.
 *
 * This file has no runtime imports. The extension's content script bundles it into the Onshape
 * page, where effect would add about 57 kB. Import it there as `@cadsense/contracts/onshapeUrls`.
 */

export const ONSHAPE_PUBLIC_STACK_ORIGIN = "https://cad.onshape.com";

/**
 * Hostnames that serve the public stack under another name: the marketing
 * site (whose /documents paths 404, but users paste them), the sign-in and
 * API hosts, and regional hosts such as cad-euw1. Enterprise domains like
 * 1678.onshape.com reach the same servers but keep their own origin, because
 * the domain selects the company.
 */
const ONSHAPE_PUBLIC_STACK_ALIAS = /^(?:www\.|oauth\.|api\.|cad-[a-z]+\d+\.)?onshape\.com$/;

/**
 * The origin of the Onshape stack a link or host is on, in the form saved
 * connections store, or null when it is not https on onshape.com. Compare it
 * with a connection's host to tell whether the connection can open the link.
 */
export function onshapeStackOrigin(url: URL): string | null {
  const hostname = url.hostname;
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    (hostname !== "onshape.com" && !hostname.endsWith(".onshape.com"))
  ) {
    return null;
  }
  return ONSHAPE_PUBLIC_STACK_ALIAS.test(hostname) ? ONSHAPE_PUBLIC_STACK_ORIGIN : url.origin;
}

/** An Onshape workspace (`w`), version (`v`) or microversion (`m`). */
export const ONSHAPE_WORKSPACE_TYPES = ["w", "v", "m"] as const;
type WorkspaceType = (typeof ONSHAPE_WORKSPACE_TYPES)[number];
const isWorkspaceType = (value: string): value is WorkspaceType =>
  ONSHAPE_WORKSPACE_TYPES.some((type) => type === value);

/** The ids in an Onshape tab's address, in lower case as Onshape's API and saved projects use them. */
export interface OnshapeTabIds {
  readonly documentId: string;
  readonly workspaceType: WorkspaceType;
  readonly workspaceId: string;
  /** The tab. Absent from a link to a document's workspace that names none. */
  readonly elementId?: string;
}

const TAB_PATH =
  /^\/documents\/([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})(?:\/e\/([0-9a-f]{24}))?\/?$/i;

/**
 * The ids in the address of an Onshape document or one of its tabs, or null when `url` is not
 * one: not https on an Onshape stack, with a user name, password or port, or another path. The
 * query and fragment are ignored. Ids come back in lower case, so two spellings of one address
 * give the same ids. Callers that need a tab check `elementId`, and callers that need a stack
 * compare `onshapeStackOrigin`.
 */
export function parseOnshapeTabUrl(url: string): OnshapeTabIds | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.username || parsed.password || onshapeStackOrigin(parsed) === null) return null;
  const [, documentId, workspaceType, workspaceId, elementId] =
    TAB_PATH.exec(parsed.pathname) ?? [];
  const type = workspaceType?.toLowerCase();
  if (!documentId || !workspaceId || !type || !isWorkspaceType(type)) return null;
  return {
    documentId: documentId.toLowerCase(),
    workspaceType: type,
    workspaceId: workspaceId.toLowerCase(),
    ...(elementId ? { elementId: elementId.toLowerCase() } : {}),
  };
}

/**
 * Names one tab of a document: `<document>/<workspace>/<tab>`, the same for every address of it
 * whatever its case, query or fragment. Null when `url` is not a tab's address. The web app's
 * sidebar shows it as `data-embed-onshape-tab`, and the extension's end-to-end run compares it.
 */
export function onshapeTabKey(url: string): string | null {
  const ids = parseOnshapeTabUrl(url);
  return ids?.elementId ? `${ids.documentId}/${ids.workspaceId}/${ids.elementId}` : null;
}
