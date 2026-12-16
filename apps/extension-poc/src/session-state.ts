/**
 * PROTOTYPE. Only the path `content.ts` imports its port types from. The session state that lived
 * here went with the extension's own UI. Delete this file once `content.ts` imports
 * `protocol.ts`.
 */
export type { TabInfo, TabMessage, TabRequest } from "./protocol.ts";
