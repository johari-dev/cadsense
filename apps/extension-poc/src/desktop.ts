/**
 * PROTOTYPE. The desktop app in a browser tab: the desktop's own web app, served by the real
 * Cadsense server that the extension's native host starts. This page asks the background for the
 * server, then frames the app with the server's token in the URL fragment, where the app's
 * `desktopAuth.ts` takes it. Until the server answers it shows the desktop's loading mark.
 */
import desktopLoadingMarkCss from "../../web/public/loading-logo.css?raw";

import type { BackendAnswer } from "./protocol.ts";

const style = document.createElement("style");
style.textContent = `${desktopLoadingMarkCss}
html,body{margin:0;height:100%;background:oklch(0.19168 0.001992 286.21);color:oklch(0.650041 0 0);font:13px Inter,system-ui,sans-serif}
#status{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:24px}
#status .loading-mark{width:64px;height:64px}
#app{position:fixed;inset:0;width:100%;height:100%;border:0}`;
document.head.append(style);

const status = document.getElementById("status")!;
const app = document.getElementById("app") as HTMLIFrameElement;

/** The desktop's loading mark: the logo spinning on a spring, with two blurred trails. */
function loadingMark() {
  const mark = document.createElement("span");
  mark.className = "loading-mark";
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", "Starting Cadsense");
  for (const trail of [
    "loading-logo loading-motion-trail loading-motion-trail--far",
    "loading-logo loading-motion-trail",
    "loading-logo",
  ]) {
    const logo = document.createElement("img");
    logo.className = trail;
    logo.src = "/icons/app-icon.png";
    logo.alt = "";
    mark.append(logo);
  }
  return mark;
}

status.replaceChildren(loadingMark());
const answer = (await chrome.runtime.sendMessage({ type: "open_backend" })) as BackendAnswer;
if (answer.ok) {
  // This page's own query goes on to the app: `?embed=sidebar` asks for its one-column sidebar
  // layout, and `&onshape=<url>&title=<name>` binds that to an Onshape tab's document.
  app.src = `${answer.httpUrl}${location.search}#cadsense-token=${encodeURIComponent(answer.token)}`;
  app.addEventListener("load", () => {
    status.hidden = true;
    app.hidden = false;
    document.body.dataset.backend = "ready";
    // As the Onshape sidebar, tell the page the app has loaded, so its frame fades in.
    if (window.parent !== window)
      window.parent.postMessage({ cadsensePanel: "ready" }, "https://cad.onshape.com");
  });
} else {
  status.textContent = `Cadsense could not start: ${answer.message}`;
  document.body.dataset.backend = "error";
}
