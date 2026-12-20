/**
 * The text of the sidebar header's "Opened in" line. Only `SidebarEmbedShell` uses it, so it and
 * `@cadsense/contracts/onshapeConfiguration` stay in the sidebar's lazy chunk, out of the
 * desktop's start. Tested in `openedInConfiguration.test.ts`.
 */
import type { OnshapeConfigurationName } from "@cadsense/contracts";
import { onshapeConfigurationParameters } from "@cadsense/contracts/onshapeConfiguration";
import { onshapeSourceKey, onshapeUrlConfiguration } from "@cadsense/contracts/onshapeUrls";

/**
 * The configuration an Onshape tab was opened in, for the header's "Opened in" line, or null
 * when its address names none (the header then has no line). Each parameter the address names,
 * in its order, as "<name> = <value>", joined by ", ". Onshape's names and display values
 * (`configurationNames`, which the Onshape page reads) stand for a parameter when they have it,
 * and the address's own text otherwise ("EffectiveLength = 0.762 meter").
 *
 * It is the configuration the tab was opened in, not the one it shows now: Onshape keeps a
 * change in its Configurations panel out of the address.
 */
export function openedInConfiguration(tab: {
  readonly url: string;
  readonly configurationNames?: ReadonlyArray<OnshapeConfigurationName> | undefined;
}): string | null {
  if (onshapeSourceKey(tab.url) === null) return null;
  const configuration = onshapeUrlConfiguration(new URL(tab.url));
  if (!configuration) return null;
  const parameters = onshapeConfigurationParameters(configuration);
  if (parameters.length === 0) return null;
  const names = new Map(tab.configurationNames?.map((named) => [named.id, named]));
  return parameters
    .map(({ id, value }) => {
      const named = names.get(id);
      return named ? `${named.name} = ${named.value}` : `${id} = ${value}`;
    })
    .join(", ");
}
