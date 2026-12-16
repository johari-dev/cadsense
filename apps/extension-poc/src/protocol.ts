/**
 * PROTOTYPE. Everything the extension's pages and the native messaging host agree on: the host's
 * name, the viewer tools the agent can call, and the messages that cross the native messaging port.
 *
 * A prompt runs in one of two modes. With a `source` (an Onshape tab URL or a CAD file path) the
 * agent gets the real Cadsense review tools from `cadsense mcp`, and the host mirrors its pictures
 * and comments to the page. Without one it gets the viewer tools below, which the page runs.
 *
 * When the host has no Onshape API key, `cadsense mcp` reads Onshape through the browser: the
 * host sends each call as `onshape_request`, and the page answers with the signed-in session.
 */
import * as Schema from "effect/Schema";

/** Native messaging host name. Chrome looks up the host manifest by it. */
export const HOST_NAME = "app.cadsense.extension_poc";

/**
 * Where `scripts/lend-claude-env.ts` serves Claude's sign-in variables to the host. In the temp
 * directory because a unix socket path may only be about 100 characters long.
 */
export const claudeEnvSocketPath = (tmpdir: string, uid: number | undefined) =>
  `${tmpdir}/cadsense-poc-claude-env-${uid ?? 0}.sock`;

export const VIEW_PRESETS = ["iso", "front", "back", "left", "right", "top", "bottom"] as const;
const PartIds = Schema.Array(Schema.String);

/** An Onshape tab of a workspace, which can change. Captures the document and workspace ids. */
export const ONSHAPE_WORKSPACE_URL =
  /^https:\/\/cad\.onshape\.com\/documents\/([0-9a-f]{24})\/w\/([0-9a-f]{24})\//i;

/** A browser tab URL that Cadsense can open: one assembly or part studio tab of a document. */
export const ONSHAPE_TAB_URL =
  /^https:\/\/cad\.onshape\.com\/documents\/[0-9a-f]{24}\/[wvm]\/[0-9a-f]{24}\/e\/[0-9a-f]{24}/i;

/**
 * The tools the agent gets for a prompt with no source, and nothing else: the host starts Claude
 * Code with every built-in tool off. The host advertises these over MCP; the viewer page decodes
 * the input and runs them.
 */
export const viewerTools = {
  viewer_parts: {
    description:
      "List every part in the CAD model the user has open: its id, name, size and center in millimeters, and whether it is hidden. Call this first. Other tools take these part ids.",
    input: Schema.Struct({}),
  },
  viewer_set_view: {
    description:
      "Change what the viewer shows. The user watches the same viewer. Every field is optional and an omitted field keeps its current value. {view} is the camera direction. {focus} frames those parts, and an empty list frames the whole model. {highlight} colors those parts orange and fades the rest, and an empty list clears it. {hide} hides those parts, and an empty list shows everything. Returns the new viewer state, not an image.",
    input: Schema.Struct({
      view: Schema.optionalKey(Schema.Literals(VIEW_PRESETS)),
      focus: Schema.optionalKey(PartIds),
      highlight: Schema.optionalKey(PartIds),
      hide: Schema.optionalKey(PartIds),
    }),
  },
  viewer_capture: {
    description:
      "Take a picture of the viewer as it is now. This is the only way to see the model, so capture after changing the view.",
    input: Schema.Struct({}),
  },
  viewer_comment: {
    description:
      "Pin a short comment on one part. It appears as a numbered marker on the model and in the user's comment list.",
    input: Schema.Struct({ partId: Schema.String, text: Schema.String }),
  },
} as const;
export type ViewerToolName = keyof typeof viewerTools;

/** What the viewer page sends back for one tool call. `image` is a base64 PNG. */
export const ToolResult = Schema.Struct({
  isError: Schema.Boolean,
  text: Schema.String,
  image: Schema.optionalKey(Schema.String),
});
export type ToolResult = typeof ToolResult.Type;

/** The agent's run, reduced to what the page shows. Raw CLI events can pass the 1 MB port limit. */
export const AgentEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("started"), model: Schema.String }),
  /** A finished block of the agent's text. It replaces the deltas that streamed it. */
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String }),
  /** A piece of text as the agent writes it. Live only: saved conversations keep the blocks. */
  Schema.Struct({ kind: Schema.Literal("text_delta"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("tool_use"), name: Schema.String, input: Schema.Unknown }),
  /** A tool call returned, so the agent is thinking again. Live only. */
  Schema.Struct({ kind: Schema.Literal("tool_done") }),
  Schema.Struct({
    kind: Schema.Literal("finished"),
    ok: Schema.Boolean,
    turns: Schema.Number,
    durationMs: Schema.Number,
    costUsd: Schema.NullOr(Schema.Number),
  }),
  /** Always the last event of a run, including a run that crashed or was stopped. */
  Schema.Struct({ kind: Schema.Literal("exited"), code: Schema.NullOr(Schema.Number) }),
]);
export type AgentEvent = typeof AgentEvent.Type;

/**
 * One step of a review's saved conversation, in the order the page first showed it. A run is
 * saved when it ends, under the review open at that point. `picture` names an image sent with
 * `image_chunk`; `comments` lists every comment number in the review once a publication landed.
 * `at` is when a prompt or agent step happened, as an ISO time. Runs saved before it have none.
 */
export const HistoryEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prompt"),
    text: Schema.String,
    at: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    event: AgentEvent,
    at: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("onshape"),
    method: Schema.String,
    path: Schema.String,
    status: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("picture"), imageId: Schema.Number, tool: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("comments"), numbers: Schema.Array(Schema.Number) }),
  Schema.Struct({ kind: Schema.Literal("notice"), message: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("error"), message: Schema.String }),
]);
export type HistoryEntry = typeof HistoryEntry.Type;

/** One published Cadsense comment, reduced to what the panel shows. */
export const ReviewComment = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  /** Where the comment sits. `imageId` names the picture that verified a precise location. */
  targets: Schema.Array(
    Schema.Struct({ label: Schema.String, imageId: Schema.NullOr(Schema.Number) }),
  ),
  /** Cadsense's own labels, such as "concern" and "structure". Older comments have none. */
  severity: Schema.NullOr(Schema.String),
  category: Schema.NullOr(Schema.String),
  /** "open", "resolved" or "dismissed". */
  state: Schema.String,
});
export type ReviewComment = typeof ReviewComment.Type;

/** One review this host has run, for the list of models in the pop-out tab. */
export const ReviewSummary = Schema.Struct({
  id: Schema.String,
  /** The Onshape page title, or the file name for a local file. */
  title: Schema.String,
  /** The Onshape tab URL or CAD file path that was reviewed. */
  source: Schema.String,
  openComments: Schema.Number,
  /** ISO time of the review's last change. */
  updatedAt: Schema.String,
});
export type ReviewSummary = typeof ReviewSummary.Type;

/**
 * The model and options the user picked in the composer, by the ids in the desktop app's model
 * manifest. The host checks both against that manifest before it turns them into flags, so a page
 * cannot pass anything else to Claude Code.
 */
export const ModelChoice = Schema.Struct({
  slug: Schema.String,
  options: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
});
export type ModelChoice = typeof ModelChoice.Type;

/** Extension page to host. */
export const ExtensionMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("prompt"),
    text: Schema.String,
    /** An Onshape tab URL or a CAD file path. Selects the Cadsense review tools. */
    source: Schema.optionalKey(Schema.String),
    /** What to call the review of that source in the list of reviews. */
    title: Schema.optionalKey(Schema.String),
    /** Without one, Claude Code uses its own default model. */
    model: Schema.optionalKey(ModelChoice),
  }),
  Schema.Struct({ type: Schema.Literal("stop") }),
  /**
   * Starts a new conversation: the next prompt gets a fresh Claude Code session and opens a new
   * review. A run in progress stops first.
   */
  Schema.Struct({ type: Schema.Literal("new_thread") }),
  /** Starts the real Cadsense server, once, and answers with `backend`. */
  Schema.Struct({ type: Schema.Literal("open_backend") }),
  /** Asks for the saved comments of one earlier review. Answered with `review_comments`. */
  Schema.Struct({ type: Schema.Literal("open_review"), id: Schema.String }),
  /** The answer to an `onshape_request`. Status 0 means the browser could not make the call. */
  Schema.Struct({
    type: Schema.Literal("onshape_response"),
    id: Schema.Number,
    status: Schema.Number,
    contentType: Schema.NullOr(Schema.String),
    retryAfter: Schema.NullOr(Schema.String),
  }),
  /** One base64 piece of that answer's body. Every answer with a status ends with a `last` piece. */
  Schema.Struct({
    type: Schema.Literal("onshape_chunk"),
    id: Schema.Number,
    data: Schema.String,
    last: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("tool_result"), id: Schema.Number, result: ToolResult }),
  /**
   * Asks for the 3D scene of one review: a `SceneDocument` as UTF-8 JSON, answered in
   * `scene_bytes` pieces under the same `request`.
   */
  Schema.Struct({
    type: Schema.Literal("scene_open"),
    request: Schema.String,
    reviewId: Schema.String,
  }),
  /** Asks for one model file of a scene, a binary glTF named by its SHA-256. */
  Schema.Struct({
    type: Schema.Literal("scene_asset"),
    request: Schema.String,
    sha256: Schema.String,
  }),
]);
export type ExtensionMessage = typeof ExtensionMessage.Type;
export type SceneRequest = Extract<ExtensionMessage, { type: "scene_open" | "scene_asset" }>;

/**
 * What the pop-out tab needs to show a review in 3D, read from `cadsense mcp`'s data directory:
 * the scene's manifest, each comment's locations on it, and the view the agent captured for each
 * point location, which the viewer replays when the comment is selected. The pages decode the
 * parts with the desktop app's own schemas.
 */
export const SceneDocument = Schema.Struct({
  manifest: Schema.Unknown,
  comments: Schema.Array(
    Schema.Struct({ number: Schema.Number, targets: Schema.Array(Schema.Unknown) }),
  ),
  captureViews: Schema.Record(Schema.String, Schema.Unknown),
});
export type SceneDocument = typeof SceneDocument.Type;

/** The most base64 characters of one picture the host puts in a single message. */
export const IMAGE_CHUNK_LENGTH = 512 * 1024;

/** Host to extension page. Chrome drops the port if one of these is larger than 1 MB. */
export const HostMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    claudeVersion: Schema.String,
    /** Whether the host has an Onshape API key, which Onshape sources need. */
    onshapeKey: Schema.Boolean,
  }),
  /** The real Cadsense server: where the desktop's web app loads from, and its bearer token. */
  Schema.Struct({ type: Schema.Literal("backend"), httpUrl: Schema.String, token: Schema.String }),
  Schema.Struct({ type: Schema.Literal("backend_failed"), message: Schema.String }),
  /** One piece of a base64 PNG. A picture is complete, and may be referred to, after `last`. */
  Schema.Struct({
    type: Schema.Literal("image_chunk"),
    imageId: Schema.Number,
    data: Schema.String,
    last: Schema.Boolean,
  }),
  /** A picture a Cadsense tool returned to the agent: what the agent is looking at. */
  Schema.Struct({ type: Schema.Literal("capture"), imageId: Schema.Number, tool: Schema.String }),
  /** One Onshape API call for the page to make with the browser's Onshape session. */
  Schema.Struct({
    type: Schema.Literal("onshape_request"),
    id: Schema.Number,
    /** Cadsense only reads, with GET and POST. DELETE is for a test removing its own scratch copy. */
    method: Schema.Literals(["GET", "POST", "DELETE"]),
    url: Schema.String,
    accept: Schema.String,
    /** JSON text. Present on a POST. */
    body: Schema.optionalKey(Schema.String),
  }),
  /** Every comment of the open review, sent again after each publication. */
  Schema.Struct({ type: Schema.Literal("comments"), comments: Schema.Array(ReviewComment) }),
  /** Every review this host has run, newest first. Sent at start and when one changes. */
  Schema.Struct({ type: Schema.Literal("reviews"), reviews: Schema.Array(ReviewSummary) }),
  /** The saved comments of one earlier review, in answer to `open_review`. */
  Schema.Struct({
    type: Schema.Literal("review_comments"),
    id: Schema.String,
    comments: Schema.Array(ReviewComment),
  }),
  /**
   * The saved conversation of one earlier review, sent after its `review_comments`. Empty for a
   * review that ran before conversations were saved.
   */
  Schema.Struct({
    type: Schema.Literal("review_history"),
    id: Schema.String,
    entries: Schema.Array(HistoryEntry),
  }),
  Schema.Struct({
    type: Schema.Literal("tool_call"),
    id: Schema.Number,
    name: Schema.String,
    input: Schema.Unknown,
  }),
  Schema.Struct({ type: Schema.Literal("agent"), event: AgentEvent }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  /** Something the host did that the user should know, such as noticing the model changed. */
  Schema.Struct({ type: Schema.Literal("notice"), message: Schema.String }),
  /** One base64 piece of the answer to a `scene_open` or `scene_asset`. Ends with `last`. */
  Schema.Struct({
    type: Schema.Literal("scene_bytes"),
    request: Schema.String,
    data: Schema.String,
    last: Schema.Boolean,
  }),
  /** Why a `scene_open` or `scene_asset` has no answer. */
  Schema.Struct({
    type: Schema.Literal("scene_error"),
    request: Schema.String,
    message: Schema.String,
  }),
]);
export type HostMessage = typeof HostMessage.Type;
export type OnshapeRequest = Extract<HostMessage, { type: "onshape_request" }>;

/** The only URLs the browser will call for the host: Onshape's own API. */
export const ONSHAPE_API_PREFIX = "https://cad.onshape.com/api/";
/** The most body bytes the page puts in one `onshape_chunk`. A message to the host may be 64 MiB. */
export const ONSHAPE_CHUNK_BYTES = 3 * 1024 * 1024;

/** The background's answer to `open_backend` from a page. */
export type BackendAnswer =
  | { readonly ok: true; readonly httpUrl: string; readonly token: string }
  | { readonly ok: false; readonly message: string };
