/**
 * The names a person sees for the configuration a tab was opened in, for the sidebar's header
 * ("Opened in Length = 30 in"). The address holds Onshape's ids and base units
 * (`EffectiveLength=0.762+meter;List_Suh…=List_a`). Onshape's own read of that configuration
 * (`onshapeConfigurationNamesUrl`) gives each parameter's name and its value as Onshape shows it,
 * in Onshape's display units. Measured on a public document in December 2026, signed out: it
 * answers 200, with every parameter of the tab and `parameterAbbreviatedDisplayValue` "30 in".
 *
 * The Onshape page makes the read, as a same-origin `fetch` with the user's own session, so no
 * API key pays for it. The server never makes it. `makeConfigurationNames` makes it at most once
 * for each configuration of a tab, while the page lives, and the sidebar shows the address's
 * own text until it answers, and for good when it does not. No browser APIs but `fetch`, so the
 * answer's reading is tested on its own (`tab-configuration.test.ts`).
 */
import type { OnshapeConfigurationName } from "@cadsense/contracts";
import {
  onshapeConfigurationNamesUrl,
  onshapeConfigurationParameters,
} from "@cadsense/contracts/onshapeConfiguration";
import {
  allowedOnshapeCall,
  onshapeSourceKey,
  onshapeUrlConfiguration,
} from "@cadsense/contracts/onshapeUrls";

/** How long the read may take. The header shows the address's text meanwhile. */
const READ_LIMIT_MS = 10_000;

/** `key` of `entry` when it is non-empty text. */
const text = (entry: object, key: string) => {
  const value: unknown = Reflect.get(entry, key);
  return typeof value === "string" && value !== "" ? value : undefined;
};

/**
 * The names in Onshape's answer `answer` for the parameters an address names (`parameters`), in
 * the address's order. A parameter Onshape gave no display value for is left out: the sidebar
 * shows the address's text for it. An answer of another shape gives none.
 */
export function configurationNames(
  answer: unknown,
  parameters: ReadonlyArray<{ readonly id: string }>,
): Array<OnshapeConfigurationName> {
  const listed: unknown =
    typeof answer === "object" && answer !== null ? Reflect.get(answer, "parameters") : undefined;
  if (!Array.isArray(listed)) return [];
  const byId = new Map<string, OnshapeConfigurationName>();
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = text(entry, "parameterId");
    const value =
      text(entry, "parameterAbbreviatedDisplayValue") ?? text(entry, "parameterDisplayValue");
    if (id === undefined || value === undefined) continue;
    byId.set(id, { id, name: text(entry, "parameterName") ?? id, value });
  }
  return parameters.flatMap(({ id }) => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
}

/**
 * The names of each configuration the page's tabs were opened in, read once per configuration.
 * `named` hears the configuration's source key (`onshapeSourceKey`) when its names have come.
 */
export function makeConfigurationNames(deps: {
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly named: (sourceKey: string) => void;
}) {
  /** Names read, or the read under way or failed, by source key. Kept while the page lives. */
  const known = new Map<string, ReadonlyArray<OnshapeConfigurationName> | "reading" | "none">();

  const read = async (key: string, url: string) => {
    const call = allowedOnshapeCall("GET", onshapeConfigurationNamesUrl(url) ?? "");
    const configuration = URL.canParse(url) ? onshapeUrlConfiguration(new URL(url)) : null;
    if (call === null || !configuration) {
      known.set(key, "none");
      return;
    }
    try {
      const response = await deps.fetch(call.url, {
        signal: AbortSignal.timeout(READ_LIMIT_MS),
      });
      const names = response.ok
        ? configurationNames(await response.json(), onshapeConfigurationParameters(configuration))
        : [];
      known.set(key, names.length > 0 ? names : "none");
      if (names.length > 0) deps.named(key);
    } catch {
      // Signed out of a private document, refused, offline or too slow: the address's text stays.
      known.set(key, "none");
    }
  };

  return {
    /**
     * The names of the configuration the tab address `url` names, once read. The first ask for
     * a configuration starts its read and gets none. A tab with no configuration has none.
     */
    of(url: string): ReadonlyArray<OnshapeConfigurationName> | undefined {
      const key = onshapeSourceKey(url);
      if (key === null || onshapeConfigurationNamesUrl(url) === null) return undefined;
      const names = known.get(key);
      if (names === undefined) {
        known.set(key, "reading");
        void read(key, url);
        return undefined;
      }
      return typeof names === "string" ? undefined : names;
    },
  };
}
