/* oxlint-disable unicorn/require-post-message-target-origin -- these are extension ports, which take no target origin */
/**
 * PROTOTYPE. The extension's service worker, and the owner of the one review session.
 *
 *   sidebar (panel.html) --+                       +-- native host (host/host.ts)
 *   pop-out (app.html)  ---+-- view ports -- here --+
 *   content.ts in an Onshape tab -- tab port ------+   Onshape calls go out through this tab
 *
 * It holds the native host connection and the session state, so the sidebar and the pop-out tab
 * show the same review, and a page opened later catches up from a snapshot. Views send prompts
 * here. Each Onshape call the host asks for goes to the content script of the tab under review,
 * which makes it with that page's signed-in session.
 *
 * The state lives in memory. An open port keeps a service worker alive, so the session lasts as
 * long as a view, an Onshape tab with the panel opened, or the host stays connected.
 *
 * Clicking the toolbar button opens the pop-out tab.
 */
import * as Schema from "effect/Schema";

import {
  type AgentEvent as HostAgentEvent,
  type BackendAnswer,
  type ExtensionMessage,
  HOST_NAME,
  type HistoryEntry,
  HostMessage,
  type OnshapeRequest,
} from "./protocol.ts";
import {
  applyEvent,
  type BackgroundMessage,
  initialState,
  type SessionEvent,
  type SessionState,
  type ShownComment,
  type TabInfo,
  type TabMessage,
  type TabRequest,
  type ViewMessage,
} from "./session-state.ts";

let state = initialState;
const views = new Set<chrome.runtime.Port>();
/** Onshape tabs whose content script has connected, by tab id. */
const tabs = new Map<number, { readonly port: chrome.runtime.Port; info: TabInfo }>();
/**
 * The tab whose session answers the host's Onshape calls: the one the last prompt came from, or
 * before any prompt the first Onshape tab that connected.
 */
let relayTabId: number | null = null;
/** Onshape calls sent to that tab and not answered yet, for the log line. */
const relayed = new Map<number, OnshapeRequest>();
let host: chrome.runtime.Port | null = null;
/** The view that asked each pending scene request, so the answer goes to it alone. */
const sceneRequests = new Map<string, chrome.runtime.Port>();
/** Pictures from the host by id. An entry is complete once its last chunk has arrived. */
const images = new Map<number, string>();

const toView = (view: chrome.runtime.Port, message: BackgroundMessage) => view.postMessage(message);
const toHost = (message: ExtensionMessage) => host?.postMessage(message);

const dispatch = (event: SessionEvent) => {
  state = applyEvent(state, event);
  for (const view of views) toView(view, { type: "event", event });
};

const withImages = (comments: Extract<HostMessage, { type: "comments" }>["comments"]) =>
  comments.map(
    (comment): ShownComment => ({
      ...comment,
      targets: comment.targets.map((target) => ({
        label: target.label,
        image: target.imageId === null ? null : (images.get(target.imageId) ?? null),
      })),
    }),
  );

/** The session event for an agent event, live or saved. `at` is when it happened, if known. */
function agentEvent(event: HostAgentEvent, at: string | null): SessionEvent {
  if (event.kind === "started") return { type: "started", model: event.model };
  if (event.kind === "text") return { type: "agent_text", text: event.text, at };
  if (event.kind === "text_delta") return { type: "agent_delta", text: event.text, at };
  if (event.kind === "tool_done") return { type: "tool_done" };
  if (event.kind === "tool_use") return { type: "tool_use", name: event.name, input: event.input };
  if (event.kind === "finished") {
    const { kind: _kind, ...result } = event;
    return { type: "finished", ...result };
  }
  return { type: "exited" };
}

/**
 * Rebuilds an earlier review's conversation from its saved steps, with the same `applyEvent` the
 * live session runs. `comments` is the review's comments, sent just before its history.
 */
function rebuildHistory(
  entries: ReadonlyArray<HistoryEntry>,
  comments: ReadonlyArray<ShownComment>,
): Pick<SessionState, "stream" | "captures"> {
  let rebuilt = initialState;
  for (const entry of entries) {
    const event: SessionEvent | null =
      entry.kind === "prompt"
        ? { type: "prompt", text: entry.text, at: entry.at ?? null }
        : entry.kind === "agent"
          ? agentEvent(entry.event, entry.at ?? null)
          : entry.kind === "onshape"
            ? { type: "onshape_call", method: entry.method, path: entry.path, status: entry.status }
            : entry.kind === "picture"
              ? ((image) => (image ? { type: "capture", image, tool: entry.tool } : null))(
                  images.get(entry.imageId),
                )
              : entry.kind === "comments"
                ? {
                    type: "comments",
                    comments: comments.filter((comment) => entry.numbers.includes(comment.number)),
                  }
                : { type: entry.kind, message: entry.message };
    if (event) rebuilt = applyEvent(rebuilt, event);
  }
  return { stream: rebuilt.stream, captures: rebuilt.captures };
}

function onHostMessage(message: HostMessage) {
  switch (message.type) {
    case "ready":
      return dispatch({
        type: "host_ready",
        claudeVersion: message.claudeVersion,
        usesSession: !message.onshapeKey,
      });
    case "image_chunk":
      return void images.set(message.imageId, (images.get(message.imageId) ?? "") + message.data);
    case "capture": {
      const image = images.get(message.imageId);
      return image ? dispatch({ type: "capture", image, tool: message.tool }) : undefined;
    }
    case "comments":
      return dispatch({ type: "comments", comments: withImages(message.comments) });
    case "reviews":
      return dispatch({ type: "reviews", reviews: message.reviews });
    case "review_comments":
      return dispatch({
        type: "past_comments",
        id: message.id,
        comments: withImages(message.comments),
      });
    case "onshape_request": {
      // The tab showing the document the call is about makes it. The server's own requests
      // (the desktop app in the sidebar) arrive with no prompt from a tab, so the address
      // decides. Otherwise the tab the last prompt came from.
      const documentId = /\/d\/([0-9a-f]{24})\//i.exec(message.url)?.[1];
      const showing = documentId
        ? [...tabs.values()].find((entry) => entry.info.url?.includes(`/documents/${documentId}/`))
        : undefined;
      const tab = showing ?? (relayTabId === null ? undefined : tabs.get(relayTabId));
      if (!tab) {
        dispatch({
          type: "onshape_call",
          method: message.method,
          path: new URL(message.url).pathname,
          status: 0,
        });
        return toHost({
          type: "onshape_response",
          id: message.id,
          status: 0,
          contentType: null,
          retryAfter: null,
        });
      }
      relayed.set(message.id, message);
      const { type: _type, ...request } = message;
      return tab.port.postMessage({ type: "fetch", request } satisfies TabRequest);
    }
    case "tool_call":
      // The viewer tools belong to viewer.html, which keeps its own host connection.
      return toHost({
        type: "tool_result",
        id: message.id,
        result: { isError: true, text: "This session has no viewer tools." },
      });
    case "backend":
    case "backend_failed": {
      const answer: BackendAnswer =
        message.type === "backend"
          ? { ok: true, httpUrl: message.httpUrl, token: message.token }
          : { ok: false, message: message.message };
      for (const respond of backendWaiters.splice(0)) respond(answer);
      return;
    }
    case "agent":
      // A run stopped by New thread still reports its end. Only its exit, which ends the running
      // state, reaches the new, empty conversation.
      if (abandonedRun && message.event.kind !== "exited") return;
      if (message.event.kind === "exited") abandonedRun = false;
      return dispatch(agentEvent(message.event, new Date().toISOString()));
    case "review_history":
      return dispatch({
        type: "past_history",
        id: message.id,
        ...rebuildHistory(message.entries, state.past[message.id] ?? []),
      });
    case "error":
      return dispatch({ type: "error", message: message.message });
    case "notice":
      return dispatch({ type: "notice", message: message.message });
    case "scene_bytes":
    case "scene_error": {
      const view = sceneRequests.get(message.request);
      if (message.type === "scene_error" || message.last) sceneRequests.delete(message.request);
      return view && toView(view, message);
    }
  }
}

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);

/** Set by New thread during a run: the host stops that run, and its last events are dropped. */
let abandonedRun = false;

/** Starts the native host if it is not running. Chrome starts it when the port opens. */
function connectHost() {
  if (host) return;
  const port = chrome.runtime.connectNative(HOST_NAME);
  host = port;
  port.onMessage.addListener((raw: unknown) => onHostMessage(decodeHostMessage(raw)));
  port.onDisconnect.addListener(() => {
    host = null;
    for (const [request, view] of sceneRequests)
      toView(view, { type: "scene_error", request, message: "The native host disconnected." });
    sceneRequests.clear();
    dispatch({
      type: "host_down",
      message:
        `Native host disconnected: ${chrome.runtime.lastError?.message ?? "no reason given"}. ` +
        "Run `pnpm install-host` in apps/extension-poc.",
    });
  });
}

/**
 * Decides what a prompt reviews: the view's own source, its Onshape tab, or the open review. A
 * prompt while the agent runs steers that run: it joins the conversation and the host hands it to
 * the running turn.
 */
function onPrompt(view: chrome.runtime.Port, message: Extract<ViewMessage, { type: "prompt" }>) {
  if (state.running) {
    dispatch({ type: "prompt", text: message.text, at: new Date().toISOString() });
    return toHost({ type: "prompt", text: message.text });
  }
  const tabId = view.sender?.tab?.id;
  const tab = tabId === undefined ? undefined : tabs.get(tabId);
  const source = message.source ?? tab?.info.url ?? state.review?.source;
  if (!source)
    return dispatch({
      type: "error",
      message: "Open an assembly or part studio tab in Onshape, then press Cadsense there.",
    });
  const title =
    message.title ??
    (message.source === undefined ? tab?.info.title : undefined) ??
    state.review?.title ??
    source;
  if (tab && tabId !== undefined) relayTabId = tabId;
  connectHost();
  if (state.review?.source !== source) dispatch({ type: "review_started", source, title });
  dispatch({ type: "prompt", text: message.text, at: new Date().toISOString() });
  toHost({
    type: "prompt",
    text: message.text,
    source,
    title,
    ...(message.model ? { model: message.model } : {}),
  });
}

function onViewConnected(view: chrome.runtime.Port) {
  const tabId = view.sender?.tab?.id;
  views.add(view);
  view.onDisconnect.addListener(() => {
    views.delete(view);
    for (const [request, asker] of sceneRequests) if (asker === view) sceneRequests.delete(request);
  });
  view.onMessage.addListener((message: ViewMessage) => {
    if (message.type === "prompt") onPrompt(view, message);
    else if (message.type === "stop") toHost({ type: "stop" });
    else if (message.type === "new_thread") {
      toHost({ type: "new_thread" });
      abandonedRun = state.running;
      // The same model with an empty conversation, which shows the starting tasks again.
      dispatch({ type: "thread_cleared" });
    } else if (message.type === "open_review") toHost({ type: "open_review", id: message.id });
    else {
      sceneRequests.set(message.request, view);
      connectHost();
      toHost(message);
    }
  });
  toView(view, {
    type: "snapshot",
    state,
    tab: tabId === undefined ? null : (tabs.get(tabId)?.info ?? null),
  });
  connectHost();
}

function onTabConnected(port: chrome.runtime.Port) {
  const tabId = port.sender?.tab?.id;
  if (tabId === undefined) return;
  const entry = { port, info: { url: null, title: "", signedIn: null } as TabInfo };
  tabs.set(tabId, entry);
  relayTabId ??= tabId;
  port.onDisconnect.addListener(() => {
    if (tabs.get(tabId) === entry) tabs.delete(tabId);
    if (relayTabId === tabId) relayTabId = null;
  });
  port.onMessage.addListener((message: TabMessage) => {
    if (message.type === "tab") {
      entry.info = message.tab;
      // Only the views inside this tab show its title and sign-in state.
      for (const view of views)
        if (view.sender?.tab?.id === tabId) toView(view, { type: "tab", tab: message.tab });
    } else if (message.type === "fetched") {
      const request = relayed.get(message.id);
      relayed.delete(message.id);
      if (request)
        dispatch({
          type: "onshape_call",
          method: request.method,
          path: new URL(request.url).pathname,
          status: message.status,
        });
      const { type: _type, ...answer } = message;
      toHost({ type: "onshape_response", ...answer });
    } else {
      const { type: _type, ...chunk } = message;
      toHost({ type: "onshape_chunk", ...chunk });
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "view") onViewConnected(port);
  else if (port.name === "onshape-tab") onTabConnected(port);
});

/** From `desktop.html`: open the desktop app in a tab of its own, at the route `path`. */
export interface OpenTabRequest {
  readonly type: "open_desktop_tab";
  readonly path: string;
}

/**
 * A route of the app: a path on its own server, with no query, fragment or other host.
 * `desktop.ts` repeats this check where it builds the app's address.
 */
const isAppPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/(?![/\\])[^?#\\]*$/.test(path);

/** Pages waiting for the real Cadsense server, answered when the host reports it. */
const backendWaiters: Array<(answer: BackendAnswer) => void> = [];

// From `desktop.html`. One request, one answer: it asks where the real Cadsense server is. Or,
// for the app it frames as a sidebar: open the app in a tab of its own, at the same route.
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (typeof message !== "object" || message === null || !("type" in message)) return false;
  if (message.type === "open_desktop_tab") {
    // Only the extension's own pages may ask, not a content script in a web page.
    const fromPage = sender.url?.startsWith(chrome.runtime.getURL("")) === true;
    if (fromPage && "path" in message && isAppPath(message.path))
      void chrome.tabs.create({
        // `embed=off`: the desktop layout, whatever the app's storage says about a sidebar.
        url: chrome.runtime.getURL(
          `desktop.html?embed=off&path=${encodeURIComponent(message.path)}`,
        ),
      });
    return false;
  }
  if (message.type !== "open_backend") return false;
  backendWaiters.push(respond);
  connectHost();
  toHost({ type: "open_backend" });
  // The answer comes later, from the host.
  return true;
});

// The toolbar button opens the desktop app, served by the real Cadsense server.
chrome.action.onClicked.addListener(() => {
  void chrome.tabs.create({ url: chrome.runtime.getURL("desktop.html") });
});
