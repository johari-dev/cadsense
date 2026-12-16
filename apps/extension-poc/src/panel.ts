/**
 * PROTOTYPE. The sidebar: the desktop app's chat column, docked inside an Onshape tab by
 * `content.ts`. It is a view of the background's session. Sending a prompt reviews the Onshape tab
 * this sidebar sits in, with local Claude Code and the real Cadsense tools. The conversation shows
 * the agent's pictures and its comment cards as they arrive.
 *
 * Opened on its own as `panel.html?source=<CAD file path>`, it reviews that local file instead.
 * The end-to-end script uses that to run the same review path with no Onshape page.
 */
import type { PanelMessage } from "./content.ts";
import {
  byId,
  connectSession,
  icon,
  mountComposer,
  mountLogToggle,
  renderStream,
  splitTitle,
  syncChrome,
} from "./review-ui.ts";
import type { SessionState, TabInfo } from "./session-state.ts";

const inOnshape = window.parent !== window;
/** Set when the page is opened on its own to review a local file. */
const fileSource = new URLSearchParams(location.search).get("source");
const fileName = fileSource?.split(/[\\/]/).at(-1) ?? "";

const session = connectSession(render);
const composer = mountComposer(byId<HTMLFormElement>("form"), {
  placeholder: "Ask about this model or describe a change…",
  // About this sidebar's tab, or about the file it was opened for.
  onSend: (text, model) =>
    session.send({
      type: "prompt",
      text,
      model,
      ...(fileSource === null ? {} : { source: fileSource, title: fileName }),
    }),
  onStop: () => session.send({ type: "stop" }),
});

mountLogToggle();
if (inOnshape) document.documentElement.classList.add("embedded");
byId("new-thread").append(icon("new-thread"));
byId("new-thread").addEventListener("click", () => {
  session.send({ type: "new_thread" });
  composer.prefill("");
});
byId("popout").append(icon("open"));
byId("popout").addEventListener(
  "click",
  () => void chrome.tabs.create({ url: chrome.runtime.getURL("app.html") }),
);
byId("close").append(icon("close"));
byId("close").hidden = !inOnshape;
byId("close").addEventListener("click", () =>
  window.parent.postMessage(
    { cadsensePanel: "close" } satisfies PanelMessage,
    "https://cad.onshape.com",
  ),
);

/** The top bar: what this sidebar would review, and anything that would stop it. */
function header(state: SessionState, tab: TabInfo | null) {
  if (fileSource !== null) return { title: fileName, source: fileSource, onshape: false };
  if (tab?.url) {
    const { document: documentName, name } = splitTitle(tab.title);
    const signedOut = state.usesSession && tab.signedIn === false;
    return {
      title: name,
      source: signedOut ? "Sign in to Onshape to review this tab" : documentName,
      onshape: true,
    };
  }
  return state.review
    ? { title: splitTitle(state.review.title).name, source: state.review.source, onshape: false }
    : {
        title: "Cadsense",
        source: "Open an assembly or part studio tab in Onshape",
        onshape: false,
      };
}

/** Tells the Onshape page the sidebar has drawn, so its frame can fade in over the shell. */
let announced = false;

function render(state: SessionState, tab: TabInfo | null) {
  if (inOnshape && !announced) {
    announced = true;
    requestAnimationFrame(() =>
      window.parent.postMessage(
        { cadsensePanel: "ready" } satisfies PanelMessage,
        "https://cad.onshape.com",
      ),
    );
  }
  const { title, source, onshape } = header(state, tab);
  const reviewable = fileSource !== null || Boolean(tab?.url) || state.review !== null;
  byId("title").textContent = title;
  byId("source").textContent = source;
  byId("mark").hidden = !onshape;
  renderStream(byId("stream"), state, {
    emptyText: "Ask a question about this model, or send an empty message for a general review.",
    ...(reviewable
      ? { start: { layout: "suggestions", modelName: title, onTask: composer.send } }
      : {}),
    relayName: "this tab",
    // The comments card lives beside the 3D view, in the pop-out tab.
    onOpenComments: (number) =>
      void chrome.tabs.create({
        url: chrome.runtime.getURL(`app.html${number === null ? "" : `#comment=${number}`}`),
      }),
    onSend: composer.send,
  });
  composer.sync(state, reviewable);
  syncChrome(state, reviewable);
}
