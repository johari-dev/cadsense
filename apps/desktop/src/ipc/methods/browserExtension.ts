import { DesktopBrowserExtensionStateSchema } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as NativeHostRegistration from "../../extension/NativeHostRegistration.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

/** What the settings page's "Browser extension" row shows. */
export const getBrowserExtensionState = makeIpcMethod({
  channel: IpcChannels.GET_BROWSER_EXTENSION_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopBrowserExtensionStateSchema,
  handler: Effect.fn("desktop.ipc.browserExtension.getState")(function* () {
    const nativeHost = yield* NativeHostRegistration.NativeHostRegistration;
    return { nativeHostRegistered: yield* nativeHost.registered };
  }),
});
