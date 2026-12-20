/**
 * Tells the extension page that frames this app how its server connection is doing: that the app
 * has connected, and later that the connection has been gone for a while (`serverReport`). The
 * extension page then finds out from its host whether the desktop closed or moved its server, and
 * starts over if so. Without this a desktop that closes would leave the extension a dead frame.
 *
 * Mounted at the root for both layouts, the sidebar and a full tab, and only when an extension
 * page frames the app (`framedByExtension`). It adds no request and no repeating timer: it reads
 * the connection the app already keeps, and sets one timer while that connection is gone.
 *
 * This file and what it imports are in the app's startup code, so it must stay light: no CAD, no
 * 3D, nothing from `SidebarEmbedShell`.
 */
import { useEffect, useRef } from "react";

import { usePrimaryEnvironment } from "../state/environments";
import { reportServer } from "./embedHost";
import { initialServerReportState, serverReport } from "./embedServerReport.logic";

export function EmbedServerReport() {
  const connected = usePrimaryEnvironment()?.connection.phase === "connected";
  const state = useRef(initialServerReportState);
  useEffect(() => {
    let timer: number | undefined;
    const look = () => {
      const now = Date.now();
      const next = serverReport(state.current, connected, now);
      state.current = next.state;
      if (next.report) reportServer(next.report);
      // Only while the connection is gone and not yet reported, and it ends with that wait.
      if (next.lookAgainAt !== null) timer = window.setTimeout(look, next.lookAgainAt - now);
    };
    look();
    return () => window.clearTimeout(timer);
  }, [connected]);
  return null;
}
