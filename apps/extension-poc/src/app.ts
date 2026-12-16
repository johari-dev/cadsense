/**
 * PROTOTYPE. The pop-out tab: the desktop app's main page, as far as the extension can fill it.
 * The left column lists the reviews the host has run, the middle is the same conversation as the
 * sidebar, and the right is the desktop's CAD panel: the review's model in 3D with the desktop
 * app's renderer (`scene-view.ts`), and its comments card docked beside it (`comments-dock.ts`).
 * Selecting a comment or its pin frames its location the way the agent saw it.
 *
 * It is a view of the background's session, so it follows a review started from the sidebar and
 * can send follow-up prompts. An earlier review opens read-only, with the conversation, pictures
 * and comments the host saved for it. `app.html#comment=3` opens with comment 3 selected.
 */
import { ONSHAPE_TAB_URL } from "./protocol.ts";
import {
  byId,
  connectSession,
  h,
  icon,
  mountComposer,
  mountLogToggle,
  pngUrl,
  renderStream,
  severityClass,
  splitTitle,
  syncChrome,
} from "./review-ui.ts";
import { type CommentSelection, renderCommentsDock } from "./comments-dock.ts";
import { mountSceneView } from "./scene-view.ts";
import type { SessionState, ShownComment } from "./session-state.ts";

/** The id of the earlier review being looked at. Null follows the live session. */
let selectedReview: string | null = null;
/** The comments card's open comment and framed location. */
let selection: CommentSelection | null = null;
/** Whether the comments card is docked beside the 3D view. */
let dockOpen = false;
/**
 * The model list, as the desktop's sidebar: in full, or collapsed to a rail of icons. Only its
 * toggle changes it, and this viewer's choice is kept for the next visit.
 */
type NavState = "full" | "rail";
const NAV_KEY = "cadsense-nav";
let navState: NavState = (() => {
  try {
    return localStorage.getItem(NAV_KEY) === "rail" ? "rail" : "full";
  } catch {
    return "full";
  }
})();
/** Sets `data-nav` on the body, which lays out the columns and animates between them. */
const syncNav = () => (document.body.dataset.nav = navState);
const setNav = (next: NavState) => {
  navState = next;
  try {
    localStorage.setItem(NAV_KEY, next);
  } catch {
    // Storage can be unavailable. The choice then lasts for this page only.
  }
  syncNav();
};
/** Models whose reviews are folded away in the list, by model key. */
const folded = new Set<string>();
/** Comment severities hidden from the card and the 3D view. */
let hiddenSeverities: ReadonlySet<string> = new Set();

/** Opens the card at a comment, and frames it: all its locations, or one. */
function select(next: CommentSelection) {
  selection = next;
  dockOpen = true;
  sceneView.focus(next.number, next.location === "all" ? undefined : next.location);
  session.redraw();
}

mountLogToggle();
byId("onshape-link").append(icon("open", "icon tiny"));
byId("nav-hide").append(icon("sidebar"));
byId("nav-hide").addEventListener("click", () => setNav(navState === "rail" ? "full" : "rail"));
byId("nav-new").append(icon("new-thread"));
syncNav();

/**
 * Each review's model thumbnail, by review id: the 3D view's overview of the whole model, kept in
 * the extension's storage so the list shows it after a reload.
 */
const THUMBNAILS_KEY = "model-thumbnails";
let thumbnails: Record<string, string> = {};
void chrome.storage.local.get(THUMBNAILS_KEY).then((stored) => {
  const kept: unknown = stored[THUMBNAILS_KEY];
  if (typeof kept === "object" && kept !== null) {
    thumbnails = Object.fromEntries(
      Object.entries(kept).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    session.redraw();
  }
});

const session = connectSession(render);
const sceneView = mountSceneView(
  session,
  (number, location) => select({ number, location }),
  (reviewId, image) => {
    if (thumbnails[reviewId] === image) return;
    thumbnails = { ...thumbnails, [reviewId]: image };
    void chrome.storage.local.set({ [THUMBNAILS_KEY]: thumbnails });
    session.redraw();
  },
  () => {
    // The card stays open with no comment selected, as on the desktop.
    selection = null;
    session.redraw();
  },
);
// New thread: the same model with an empty conversation, as in the sidebar.
byId("nav-new").addEventListener("click", () => {
  selectedReview = null;
  selection = null;
  session.send({ type: "new_thread" });
});
const composer = mountComposer(byId<HTMLFormElement>("form"), {
  placeholder: "Ask about this model or describe a change…",
  onSend: (text, model) => session.send({ type: "prompt", text, model }),
  onStop: () => session.send({ type: "stop" }),
});

/** "now", "5m", "3h" or "2d" since an ISO time, as the desktop sidebar shows it. */
function ago(iso: string) {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

/** "STEP file" for a local model, as the desktop's model list says it. */
const fileKind = (source: string) =>
  /\.(stp|step)$/i.test(source)
    ? "STEP file"
    : /\.x_[tb]$/i.test(source)
      ? "Parasolid file"
      : "CAD file";

/** Reviews of one Onshape tab or file share a model. A review's URL may carry a query. */
const modelKey = (source: string) => source.split("?")[0] ?? source;

/** One review under its model, as the desktop sidebar lists a model's threads. */
function reviewRow(
  review: { openComments: number | null; when: string; running: boolean },
  selected: boolean,
  onSelect: () => void,
) {
  const row = h(
    "button",
    selected ? "thread-row selected" : "thread-row",
    h(
      "div",
      "thread-top",
      review.running && h("i", "dot"),
      h("span", "thread-title", "Design review"),
      h("span", "when", review.when),
    ),
    review.openComments !== null &&
      h("div", "thread-meta", icon("comment"), `${review.openComments} open`),
  );
  row.type = "button";
  row.addEventListener("click", onSelect);
  return row;
}

/** A model with its reviews. `thumbnail` is a picture of it, when this page has one. */
function modelGroup(
  key: string,
  title: string,
  thumbnail: string | null,
  rows: ReadonlyArray<Node>,
  onFold: () => void,
) {
  const { document: documentName, name } = splitTitle(title);
  const thumb = h("span", "model-thumb");
  if (thumbnail === null) {
    thumb.append(icon("model"));
  } else {
    const picture = h("img");
    picture.src = thumbnail;
    picture.alt = "";
    thumb.append(picture);
  }
  const head = h(
    "button",
    "model-head",
    thumb,
    h(
      "div",
      "model-names",
      h("b", "", name),
      h(
        "div",
        "model-sub",
        documentName && h("i", "onshape-mark"),
        h("span", "", documentName || fileKind(key)),
      ),
    ),
    icon("chevron"),
  );
  head.type = "button";
  head.title = folded.has(key) ? "Show reviews" : "Hide reviews";
  head.addEventListener("click", onFold);
  return h("div", folded.has(key) ? "model folded" : "model", head, ...rows);
}

function render(state: SessionState) {
  // The host lists a review once its model has opened. Until then the live one has no entry.
  const liveSummary = state.reviews.find((review) => review.source === state.review?.source);
  if (selectedReview === null && state.review === null && state.reviews[0]) {
    selectedReview = state.reviews[0].id;
    session.send({ type: "open_review", id: selectedReview });
  }
  const live = selectedReview === null || selectedReview === liveSummary?.id;
  const shown = live ? state.review : state.reviews.find((review) => review.id === selectedReview);
  const pick = (id: string | null) => {
    selectedReview = id;
    selection = null;
    if (id !== null && id !== liveSummary?.id && !state.past[id])
      session.send({ type: "open_review", id });
    session.redraw();
  };

  // Every review to list, newest first: the live one before the host has listed it, then the
  // host's. Grouped by model in that order.
  const listed = [
    ...(state.review && !liveSummary
      ? [{ id: null, ...state.review, openComments: null, when: "now", isLive: true }]
      : []),
    ...state.reviews.map((review) => ({
      id: review.id,
      title: review.title,
      source: review.source,
      openComments: review.openComments,
      when: ago(review.updatedAt),
      isLive: review.id === liveSummary?.id,
    })),
  ];
  const models = Map.groupBy(listed, (review) => modelKey(review.source));
  byId("reviews").replaceChildren(
    ...Array.from(models, ([key, reviews]) => {
      // A picture of the whole model, from the 3D view of any of its reviews. Until one has
      // loaded, the model's icon: an agent's picture may show one part, not the model.
      const thumbnail =
        reviews.flatMap((review) => thumbnails[review.id ?? ""] ?? []).at(0) ?? null;
      return modelGroup(
        key,
        reviews[0]!.title,
        thumbnail,
        folded.has(key)
          ? []
          : reviews.map((review) =>
              reviewRow(
                { ...review, running: review.isLive && state.running },
                review.isLive ? live : review.id === selectedReview,
                () => pick(review.isLive ? null : review.id),
              ),
            ),
        () => {
          // On the rail, a model opens the full list, as the desktop's rail does.
          if (navState === "rail") return setNav("full");
          if (!folded.delete(key)) folded.add(key);
          session.redraw();
        },
      );
    }),
  );

  const title = shown ? splitTitle(shown.title).name : "Cadsense";
  byId("title").textContent = title;
  byId("model-title").textContent = shown ? title : "";
  const link = byId<HTMLAnchorElement>("onshape-link");
  link.hidden = !shown || !ONSHAPE_TAB_URL.test(shown.source);
  if (shown) {
    link.href = shown.source;
    byId("onshape-name").textContent = splitTitle(shown.title).document || "Onshape";
  }
  // A local model shows its file name, muted, where an Onshape one links to its document.
  const fileName = byId("file-name");
  fileName.hidden = !shown || !link.hidden;
  fileName.textContent = shown?.source.split(/[\\/]/).at(-1) ?? "";

  // An earlier review shows its saved conversation, with its own pictures and comments.
  const saved = live ? undefined : state.history[selectedReview ?? ""];
  const savedComments = state.past[selectedReview ?? ""] ?? [];
  renderStream(
    byId("stream"),
    live
      ? state
      : {
          ...state,
          running: false,
          stream: saved?.stream ?? [],
          captures: saved?.captures ?? [],
          comments: savedComments,
        },
    {
      emptyText: !live
        ? saved
          ? "This review ran before Cadsense saved conversations. Its comments are on the right."
          : "Loading the conversation…"
        : state.review
          ? "Ask a question about this model."
          : "Open an assembly or part studio tab in Onshape and press Cadsense to start a review.",
      ...(live && state.review
        ? { start: { layout: "hero", modelName: title, onTask: composer.send } }
        : {}),
      relayName: "the Onshape tab",
      onOpenComments: (number) => {
        if (number === null) {
          dockOpen = true;
          session.redraw();
        } else select({ number, location: "all" });
      },
      ...(live ? { onSend: composer.send } : {}),
    },
  );
  composer.sync(state, live && state.review !== null);
  syncChrome(state, shown !== undefined && shown !== null);

  const comments: ReadonlyArray<ShownComment> = live ? state.comments : savedComments;
  // The review to show in 3D: the live one once the host lists it, or the earlier one picked.
  const sceneReview = live ? (liveSummary?.id ?? null) : selectedReview;
  if (sceneReview !== null)
    sceneView.show(sceneReview, comments.map((comment) => comment.number).join(","));
  const severities = new Map(comments.map((comment) => [comment.number, comment.severity]));
  sceneView.stylePins((number) => ({
    className: severityClass(severities.get(number) ?? null),
    hidden: hiddenSeverities.has(severities.get(number) ?? "concern"),
  }));

  // Before the host lists the live review there is no scene, so the newest picture stands in.
  const pictures = live ? state.captures.map((capture) => capture.image) : [];
  const stage = byId("stage");
  const placeholder = pictures.at(-1);
  const layers: Node[] =
    sceneReview !== null
      ? [sceneView.element]
      : placeholder
        ? [
            h(
              "div",
              "stage-picture",
              Object.assign(h("img"), { src: pngUrl(placeholder), alt: "" }),
            ),
          ]
        : [h("div", "empty", "The model appears here once the agent opens it.")];
  stage.replaceChildren(...layers);
  if (comments.length > 0 && !dockOpen) {
    const toggle = h(
      "button",
      "stage-comments",
      icon("chat"),
      h("span", "", `${comments.length} comment${comments.length === 1 ? "" : "s"}`),
    );
    toggle.type = "button";
    toggle.addEventListener("click", () => {
      dockOpen = true;
      session.redraw();
    });
    stage.append(toggle);
  }

  const dock = byId("comments-dock");
  dock.hidden = !dockOpen || comments.length === 0;
  if (!dock.hidden)
    renderCommentsDock(dock, comments, {
      selection,
      onSelect: select,
      onClose: () => {
        dockOpen = false;
        session.redraw();
      },
      onDiscuss: (comment) =>
        composer.prefill(
          `About CAD comment #${comment.number} "${comment.title}" (${comment.targets[0]?.label ?? ""}): `,
        ),
      onSeverities: (hidden) => {
        hiddenSeverities = hidden;
        session.redraw();
      },
    });
}

// The sidebar's review comments card links here to one comment.
const linked = /^#comment=(\d+)$/.exec(location.hash);
if (linked) select({ number: Number(linked[1]), location: "all" });
