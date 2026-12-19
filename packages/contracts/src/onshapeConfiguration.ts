/**
 * The configuration an Onshape tab's address names, made readable for the sidebar's header
 * ("Opened in Length = 30 in"): the address's own text, and the address of Onshape's read of the
 * names a person sees for it.
 *
 * A module of its own, apart from `onshapeUrls.ts`, so only the code that shows the header (a
 * lazy chunk of the web app) and the extension's content script carry it, not the desktop's
 * start. It has no runtime imports beyond `onshapeUrls.ts`, so the content script bundles it
 * without effect. Import it as `@cadsense/contracts/onshapeConfiguration`.
 */
import {
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  onshapeUrlConfiguration,
  parseOnshapeTabUrl,
} from "./onshapeUrls.ts";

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
