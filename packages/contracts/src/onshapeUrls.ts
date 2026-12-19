/**
 * Onshape's addresses, read the same way by the server, the web app and the browser extension:
 * which Onshape stack a link is on, the ids in a tab's address, and which API calls may run with
 * the user's Onshape session in a browser tab.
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
 * Names one tab of a document: `<document>/<w, v or m>/<workspace, version or microversion>/<tab>`,
 * the same for every address of it whatever its case, query or fragment. Null when `url` is not
 * a tab's address. A tab has one name and one title, whatever configuration it shows:
 * `onshapeSourceKey` tells those apart.
 */
export function onshapeTabKey(url: string): string | null {
  const ids = parseOnshapeTabUrl(url);
  return ids?.elementId
    ? `${ids.documentId}/${ids.workspaceType}/${ids.workspaceId}/${ids.elementId}`
    : null;
}

/**
 * The configuration an Onshape address names: the value of its one `configuration` query
 * parameter, decoded and otherwise as written, because Onshape reads a configuration exactly.
 * Empty when the address names none, which is the tab's default configuration. Null when it has
 * several `configuration` parameters, which the server refuses.
 */
export function onshapeUrlConfiguration(url: URL): string | null {
  const [first, ...more] = url.searchParams.getAll("configuration");
  return more.length > 0 ? null : (first ?? "");
}

/**
 * Names the CAD source a tab's address shows: the tab (`onshapeTabKey`), then
 * `?configuration=<value>` when the address names a configuration. The server keeps one project
 * for each source, so two configurations of one tab are two sources. Null when `url` is not a
 * tab's address, or names several configurations.
 *
 * It decides only whether the page moved to another source. Which project a source belongs to
 * is the server's answer (`onshape.projects.findForTab`), never read from this key. The web
 * app's sidebar shows it as `data-embed-onshape-tab`, and the extension's end-to-end runs
 * compare it.
 */
export function onshapeSourceKey(url: string): string | null {
  const tab = onshapeTabKey(url);
  if (tab === null) return null;
  const configuration = onshapeUrlConfiguration(new URL(url));
  if (configuration === null) return null;
  return configuration === "" ? tab : `${tab}?configuration=${encodeURIComponent(configuration)}`;
}

/** One parameter of a configuration as an address names it: its id and its value. */
export interface OnshapeConfigurationParameter {
  readonly id: string;
  readonly value: string;
}

/** A value that is a plain decimal number, as Onshape's encoder writes one. */
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;

/**
 * A number Onshape's encoder wrote, without its float noise: "0.7620000000000001" is "0.762".
 * Twelve significant digits keep every number a person types.
 */
const tidyNumber = (text: string) =>
  PLAIN_NUMBER.test(text) ? String(Number(Number(text).toPrecision(12))) : text;

/** `text` with Onshape's `+` read as a space and its percent-encoding decoded, where it is valid. */
const decodeConfigurationText = (text: string) => {
  const spaced = text.replaceAll("+", " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
};

/**
 * The parameters of a configuration as an address names it (`onshapeUrlConfiguration`), in its
 * order: `<id>=<value>` pieces joined by `;`. A quantity's value is its number and its unit, as
 * Onshape wrote them ("0.762 meter"), with the number's float noise taken off. A list parameter's
 * value is its option's id. These are the ids Onshape keeps, not the names a person sees, which
 * only Onshape's read gives (`onshapeConfigurationNamesUrl`). Nothing is converted or guessed.
 */
export function onshapeConfigurationParameters(
  configuration: string,
): ReadonlyArray<OnshapeConfigurationParameter> {
  return configuration
    .split(";")
    .filter((piece) => piece !== "")
    .map((piece) => {
      const at = piece.indexOf("=");
      const id = decodeConfigurationText(at < 0 ? piece : piece.slice(0, at));
      const value = at < 0 ? "" : decodeConfigurationText(piece.slice(at + 1));
      const space = value.indexOf(" ");
      return {
        id,
        value:
          space < 0
            ? tidyNumber(value)
            : `${tidyNumber(value.slice(0, space))}${value.slice(space)}`,
      };
    });
}

/** The version of Onshape's REST API that Cadsense calls. Every call's path starts with it. */
export const ONSHAPE_API_BASE_PATH = "/api/v17";

/**
 * Onshape's read of the configuration the tab address `url` names, with the names and values a
 * person sees for it (`decodeConfiguration` with `includeDisplay`), or null when `url` is not a
 * tab's address or names no one configuration. The answer lists every parameter of the tab, each
 * with `parameterId`, `parameterName`, and `parameterAbbreviatedDisplayValue` such as "30 in".
 * It is a GET, so a browser tab may make it (`allowedOnshapeCall`).
 */
export function onshapeConfigurationNamesUrl(url: string): string | null {
  const ids = parseOnshapeTabUrl(url);
  if (!ids?.elementId) return null;
  const configuration = onshapeUrlConfiguration(new URL(url));
  if (!configuration) return null;
  return `${ONSHAPE_PUBLIC_STACK_ORIGIN}${ONSHAPE_API_BASE_PATH}/elements/d/${ids.documentId}/${ids.workspaceType}/${ids.workspaceId}/e/${ids.elementId}/configurationencodings/${encodeURIComponent(configuration)}?includeDisplay=true`;
}

const EXPORT_PATH = new RegExp(
  `^${ONSHAPE_API_BASE_PATH}/(?:assemblies|partstudios)/d/[0-9a-f]{24}/[wv]/[0-9a-f]{24}/e/[0-9a-f]{24}/translations$`,
);

/**
 * Whether a POST to `path` with the JSON `body` starts an export the way the server may: a 3MF
 * translation of an assembly or part studio at a workspace or version, not stored
 * in the document and with no notice to the user. Exports are the only calls Cadsense makes that
 * change anything at Onshape, and they create an external file only. The server checks this
 * before it sends a POST, and `allowedOnshapeCall` checks it again where a browser tab makes the
 * call.
 */
export function allowedOnshapeExport(path: string, body: unknown): boolean {
  return (
    EXPORT_PATH.test(path) &&
    typeof body === "object" &&
    body !== null &&
    "formatName" in body &&
    body.formatName === "3MF" &&
    "storeInDocument" in body &&
    body.storeInDocument === false &&
    "notifyUser" in body &&
    body.notifyUser === false
  );
}

/** A call `allowedOnshapeCall` allows: the parsed address and the body that were judged. */
export interface AllowedOnshapeCall {
  readonly method: "GET" | "POST";
  readonly url: string;
  /** JSON text. Only on a POST. */
  readonly body?: string;
}

/** Whether a path segment hides `.` or `..`, plain, percent-encoded, or behind an encoded slash. */
const hidesTraversal = (segment: string) => {
  try {
    return decodeURIComponent(segment)
      .split(/[\\/]/)
      .some((part) => part === "." || part === "..");
  } catch {
    // Broken encoding is refused: Onshape's server might decode it some other way.
    return true;
  }
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * The call a browser tab may make with the user's Onshape session for `method`, the address
 * `raw` and the JSON text `body`, or null when it must be refused. It allows exactly what the
 * server sends through a tab: a GET with no body of Onshape's API at `ONSHAPE_API_BASE_PATH` on
 * cad.onshape.com, and the export POSTs of `allowedOnshapeExport`. The address is parsed first,
 * so `/api/../signout` and `/api/%2e%2e/signout` are judged as `/signout`, which is refused.
 * Send the returned address and body, not the ones passed in.
 *
 * The extension's host applies it before a call leaves for the browser, and the content script
 * again in the Onshape page, where the call runs.
 */
export function allowedOnshapeCall(
  method: string,
  raw: string,
  body?: string,
): AllowedOnshapeCall | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.origin !== ONSHAPE_PUBLIC_STACK_ORIGIN || url.username || url.password) return null;
  if (!url.pathname.startsWith(`${ONSHAPE_API_BASE_PATH}/`)) return null;
  if (url.pathname.split("/").some(hidesTraversal)) return null;
  if (method === "GET") return body === undefined ? { method, url: url.href } : null;
  if (method !== "POST" || body === undefined || url.search !== "") return null;
  return allowedOnshapeExport(url.pathname, parseJson(body))
    ? { method, url: url.href, body }
    : null;
}
