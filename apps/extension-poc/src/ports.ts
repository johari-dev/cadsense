/**
 * PROTOTYPE. The names of the ports the extension's parts open to the background. This file has
 * no imports, so the content script and `desktop.html` can bundle it without effect.
 */

/** A content script in an Onshape document tab. The background accepts it from Onshape only. */
export const TAB_PORT_NAME = "onshape-tab";

/**
 * An extension page (`desktop.html`), for as long as it is open. It carries no messages: the
 * background keeps the host while such a port is open. Accepted from the extension's own pages.
 */
export const PAGE_PORT_NAME = "cadsense-page";
