/**
 * Whether the sidebar shows "Update Cadsense desktop for every feature.", decided without React so
 * it can be tested on its own. `EmbedDesktopUpdate` runs it.
 *
 *   const version = desktopUpdateShown({ search, session, local });   // null: show nothing
 *   dismissDesktopUpdate(local, version);                             // the row's dismiss
 *
 * The extension's page adds `desktopUpdate=<the desktop's version>` to the app's first address
 * when the desktop is older than the extension and some features are off (`desktopUpdate.ts` in
 * contracts). Routing then rewrites the address, so the frame's session storage keeps what the
 * first address said, as `embedMode.ts` keeps the layout. A dismissal is kept in local storage
 * for that desktop version only: a desktop of another version that still lacks something shows
 * the row again. Storage that throws only loses what it would have kept.
 */
import { readEmbedSearch } from "@cadsense/contracts";
import { readDesktopUpdate } from "@cadsense/contracts/desktopUpdate";

/** The part of `Storage` this uses, so tests can pass a stand-in. */
export interface KeptValues {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const SAID_KEY = "cadsense:embed-desktop-update";
const DISMISSED_KEY = "cadsense:embed-desktop-update-dismissed";

/** Runs `use`, or gives `fallback` when storage throws. */
const tryStorage = <A>(use: () => A, fallback: A): A => {
  try {
    return use();
  } catch {
    return fallback;
  }
};

/**
 * The desktop version to show the row for ("" when not known), or null to show nothing. `search`
 * is the app's address's query. `session` is the frame's session storage, `local` its local
 * storage.
 */
export function desktopUpdateShown(frame: {
  readonly search: string;
  readonly session: KeptValues;
  readonly local: KeptValues;
}): string | null {
  const fromExtension = readEmbedSearch(frame.search).embed !== null;
  // The extension's address names the layout. That address says all there is to say.
  const version = fromExtension
    ? readDesktopUpdate(frame.search)
    : tryStorage(() => frame.session.getItem(SAID_KEY), null);
  if (fromExtension)
    tryStorage(
      () =>
        version === null
          ? frame.session.removeItem(SAID_KEY)
          : frame.session.setItem(SAID_KEY, version),
      undefined,
    );
  if (version === null) return null;
  return tryStorage(() => frame.local.getItem(DISMISSED_KEY), null) === version ? null : version;
}

/**
 * The window's own storage, looked up at each call: in a blocked frame even reading
 * `window.localStorage` throws, which `tryStorage` then catches.
 */
export const windowStorage = (kind: "localStorage" | "sessionStorage"): KeptValues => ({
  getItem: (key) => window[kind].getItem(key),
  setItem: (key, value) => window[kind].setItem(key, value),
  removeItem: (key) => window[kind].removeItem(key),
});

/** Keeps the row away for the desktop version `version`. */
export const dismissDesktopUpdate = (local: KeptValues, version: string) =>
  tryStorage(() => local.setItem(DISMISSED_KEY, version), undefined);
