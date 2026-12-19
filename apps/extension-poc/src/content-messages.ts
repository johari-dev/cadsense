/**
 * PROTOTYPE. What the content script sends the background. This file has no imports, so the
 * content script can bundle it without effect.
 */

/**
 * A cad.onshape.com page shows a document tab. The background, woken by it if it had stopped,
 * connects the native host if it is not running (`broker.onshapeTabOpened`). Accepted from
 * Onshape's origin only, and answered with nothing.
 */
export const ONSHAPE_TAB_OPENED = "onshape_tab_opened";
