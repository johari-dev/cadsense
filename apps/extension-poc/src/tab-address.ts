/**
 * The address the Onshape page reports to its sidebar for the tab it shows. No browser APIs, so
 * it is tested on its own (`tab-address.test.ts`). `content.ts` passes the two addresses.
 *
 * The server keeps each configuration of a tab as a project of its own, and reads the
 * configuration from the tab's address (`?configuration=`). Onshape does not keep it there.
 * Measured on a public document in December 2026, signed out:
 *
 * - A link that names a configuration opens the tab in it. Once the tab is up, Onshape rewrites
 *   the address without the query: 3.6 seconds after the load began, and 0.7 seconds after the
 *   page's title named the tab.
 * - A configuration changed in Onshape's Configurations panel never reaches the address. For a
 *   Part Studio it goes over Onshape's websocket only, which a content script cannot read.
 * - Onshape keeps a tab's configuration while the page lives: after a visit to another tab, the
 *   first tab still shows the configuration it was opened in.
 *
 * So the page's address alone always reads as the default configuration. What the content script
 * does know is the address the page was loaded at, which the browser keeps. `tabAddress` puts
 * that address's configuration back, for the tab it was loaded on.
 *
 * Not covered: a configuration the user changes in the panel after the load. The sidebar then
 * stays on the project of the configuration the tab was opened in.
 */
import { onshapeTabKey, onshapeUrlConfiguration } from "@cadsense/contracts/onshapeUrls";

/**
 * `shown`, the page's address now, with the configuration of `loaded`, the address the page was
 * loaded at, when `shown` names none and both are addresses of one tab. Otherwise `shown` as it
 * is: another tab was never opened in that configuration, and a configuration `shown` names
 * itself is the newer one.
 */
export function tabAddress(shown: string, loaded: string): string {
  const tab = onshapeTabKey(shown);
  if (tab === null || tab !== onshapeTabKey(loaded)) return shown;
  const address = new URL(shown);
  const opened = onshapeUrlConfiguration(new URL(loaded));
  if (!opened || onshapeUrlConfiguration(address) !== "") return shown;
  address.searchParams.set("configuration", opened);
  return address.href;
}
