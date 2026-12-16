/**
 * PROTOTYPE. The state of the one review session, and the events that change it.
 *
 * `background.ts` owns the session: it holds the native host connection and applies every event.
 * The sidebar (`panel.ts`) and the pop-out tab (`app.ts`) are views. Each gets a snapshot when it
 * connects and then the same events, and applies them with `applyEvent`, so both show the same
 * review and a page opened later catches up.
 */
import type {
  HostMessage,
  ModelChoice,
  OnshapeRequest,
  ReviewComment,
  ReviewSummary,
  SceneRequest,
} from "./protocol.ts";

/** A comment with each target's picture as base64 PNG, or null for a whole-part target. */
export interface ShownComment extends Omit<ReviewComment, "targets"> {
  readonly targets: ReadonlyArray<{ readonly label: string; readonly image: string | null }>;
}

/** What a content script reports about its Onshape page. `url` is null off a document tab. */
export interface TabInfo {
  readonly url: string | null;
  readonly title: string;
  /** Null until Onshape has answered the sign-in check. */
  readonly signedIn: boolean | null;
}

/**
 * One block of the conversation, in the order it happened. `at` is when a message was sent, as an
 * ISO time, or null for one saved before the host kept times.
 */
export type StreamEntry =
  /** `steer` marks a message sent while the agent was running, which joined that run. */
  | {
      readonly kind: "user";
      readonly text: string;
      readonly at: string | null;
      readonly steer: boolean;
    }
  /** `streaming` while the agent is still writing it, from deltas. */
  | {
      readonly kind: "agent";
      readonly text: string;
      readonly at: string | null;
      readonly streaming?: boolean;
    }
  /** A run of tool work with no text between: what the agent did before it next spoke. */
  | {
      readonly kind: "work";
      readonly steps: ReadonlyArray<string>;
      /** How many of `steps` have returned. The agent is in the last one while this is less. */
      readonly done: number;
      /** Onshape calls that Onshape answered with success. */
      readonly onshapeCalls: number;
      /** Onshape calls that were refused or could not be sent. */
      readonly refusedOnshapeCalls: number;
      /** Indexes into `SessionState.captures`. */
      readonly captures: ReadonlyArray<number>;
    }
  /** Comments published at this point, by number. The cards read from `SessionState.comments`. */
  | { readonly kind: "comments"; readonly numbers: ReadonlyArray<number> }
  | { readonly kind: "error"; readonly text: string }
  /** Something the host did on its own, such as noticing the model changed. */
  | { readonly kind: "note"; readonly text: string }
  | {
      readonly kind: "result";
      readonly ok: boolean;
      readonly turns: number;
      readonly durationMs: number;
      readonly costUsd: number | null;
    };

export type LogKind = "user" | "agent" | "tool" | "status" | "error";

export interface SessionState {
  readonly host: "connecting" | "ready" | "error";
  readonly hostStatus: string;
  /** True when Cadsense reads Onshape through a browser tab's session, not an API key. */
  readonly usesSession: boolean;
  readonly running: boolean;
  readonly model: string | null;
  /** What the conversation is about. Null before the first prompt. */
  readonly review: { readonly source: string; readonly title: string } | null;
  readonly stream: ReadonlyArray<StreamEntry>;
  /** Every picture a Cadsense tool returned to the agent in this review, oldest first. */
  readonly captures: ReadonlyArray<{ readonly image: string; readonly tool: string }>;
  readonly comments: ReadonlyArray<ShownComment>;
  /** Every review the host has run, newest first. */
  readonly reviews: ReadonlyArray<ReviewSummary>;
  /** Saved comments of earlier reviews a view has asked for, by review id. */
  readonly past: Readonly<Record<string, ReadonlyArray<ShownComment>>>;
  /**
   * Earlier reviews' saved conversations, by review id, rebuilt with `applyEvent`. An empty stream
   * is a review that ran before conversations were saved.
   */
  readonly history: Readonly<Record<string, Pick<SessionState, "stream" | "captures">>>;
  /** Every event as one plain line, for debugging and for the end-to-end script. */
  readonly log: ReadonlyArray<{ readonly kind: LogKind; readonly text: string }>;
}

export const initialState: SessionState = {
  host: "connecting",
  hostStatus: "Connecting to the native host…",
  usesSession: false,
  running: false,
  model: null,
  review: null,
  stream: [],
  captures: [],
  comments: [],
  reviews: [],
  past: {},
  history: {},
  log: [],
};

export type SessionEvent =
  | { readonly type: "host_ready"; readonly claudeVersion: string; readonly usesSession: boolean }
  | { readonly type: "host_down"; readonly message: string }
  /** A prompt names a different source than the conversation so far, so it starts over. */
  | { readonly type: "review_started"; readonly source: string; readonly title: string }
  /** New thread: the same model, with an empty conversation. */
  | { readonly type: "thread_cleared" }
  | { readonly type: "prompt"; readonly text: string; readonly at: string | null }
  | { readonly type: "started"; readonly model: string }
  | { readonly type: "agent_text"; readonly text: string; readonly at: string | null }
  | { readonly type: "agent_delta"; readonly text: string; readonly at: string | null }
  | { readonly type: "tool_done" }
  | { readonly type: "tool_use"; readonly name: string; readonly input: unknown }
  | {
      readonly type: "onshape_call";
      readonly method: string;
      readonly path: string;
      readonly status: number;
    }
  | { readonly type: "capture"; readonly image: string; readonly tool: string }
  | { readonly type: "comments"; readonly comments: ReadonlyArray<ShownComment> }
  | { readonly type: "reviews"; readonly reviews: ReadonlyArray<ReviewSummary> }
  | {
      readonly type: "past_comments";
      readonly id: string;
      readonly comments: ReadonlyArray<ShownComment>;
    }
  | {
      readonly type: "past_history";
      readonly id: string;
      readonly stream: SessionState["stream"];
      readonly captures: SessionState["captures"];
    }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "notice"; readonly message: string }
  | {
      readonly type: "finished";
      readonly ok: boolean;
      readonly turns: number;
      readonly durationMs: number;
      readonly costUsd: number | null;
    }
  | { readonly type: "exited" };

type Work = Extract<StreamEntry, { kind: "work" }>;

/** Adds to the work block at the end of the stream, starting one if the agent last spoke. */
const withWork = (
  stream: ReadonlyArray<StreamEntry>,
  change: (work: Work) => Work,
): ReadonlyArray<StreamEntry> => {
  const last = stream.at(-1);
  return last?.kind === "work"
    ? [...stream.slice(0, -1), change(last)]
    : [
        ...stream,
        change({
          kind: "work",
          steps: [],
          done: 0,
          onshapeCalls: 0,
          refusedOnshapeCalls: 0,
          captures: [],
        }),
      ];
};

const logged = (state: SessionState, kind: LogKind, text: string) => [...state.log, { kind, text }];

/** The one place session state changes. The background and every view run the same function. */
export function applyEvent(state: SessionState, event: SessionEvent): SessionState {
  switch (event.type) {
    case "host_ready":
      return {
        ...state,
        host: "ready",
        hostStatus: `Native host connected: ${event.claudeVersion}`,
        usesSession: event.usesSession,
      };
    case "host_down":
      return { ...state, host: "error", hostStatus: event.message, running: false };
    case "thread_cleared":
      return { ...state, stream: [], captures: [], comments: [] };
    case "review_started":
      return {
        ...state,
        review: { source: event.source, title: event.title },
        stream: [],
        captures: [],
        comments: [],
      };
    case "prompt":
      return {
        ...state,
        running: true,
        stream: [
          ...state.stream,
          { kind: "user", text: event.text, at: event.at, steer: state.running },
        ],
        log: logged(state, "user", event.text),
      };
    case "started":
      return {
        ...state,
        model: event.model,
        log: logged(state, "status", `claude started (${event.model})`),
      };
    case "agent_text": {
      // The finished block replaces the text that streamed it, keeping when it started.
      const last = state.stream.at(-1);
      const streamed = last?.kind === "agent" && last.streaming ? last : null;
      return {
        ...state,
        stream: [
          ...(streamed ? state.stream.slice(0, -1) : state.stream),
          { kind: "agent", text: event.text, at: streamed?.at ?? event.at },
        ],
        log: logged(state, "agent", event.text),
      };
    }
    case "agent_delta": {
      const last = state.stream.at(-1);
      return {
        ...state,
        stream:
          last?.kind === "agent" && last.streaming
            ? [...state.stream.slice(0, -1), { ...last, text: last.text + event.text }]
            : [...state.stream, { kind: "agent", text: event.text, at: event.at, streaming: true }],
      };
    }
    case "tool_done": {
      const index = state.stream.findLastIndex((entry) => entry.kind === "work");
      const work = state.stream[index];
      if (work?.kind !== "work") return state;
      return {
        ...state,
        stream: state.stream.with(index, {
          ...work,
          done: Math.min(work.steps.length, work.done + 1),
        }),
      };
    }
    case "tool_use": {
      const name = event.name.replace("mcp__cad__", "");
      return {
        ...state,
        stream: withWork(state.stream, (work) => ({ ...work, steps: [...work.steps, name] })),
        log: logged(state, "tool", `→ ${name} ${JSON.stringify(event.input).slice(0, 300)}`),
      };
    }
    case "onshape_call": {
      const answered = event.status >= 200 && event.status < 300;
      return {
        ...state,
        stream: withWork(state.stream, (work) =>
          answered
            ? { ...work, onshapeCalls: work.onshapeCalls + 1 }
            : { ...work, refusedOnshapeCalls: work.refusedOnshapeCalls + 1 },
        ),
        log: logged(
          state,
          answered ? "tool" : "error",
          `Onshape ${event.method} ${event.path} → ${event.status || "not sent"}, through the Onshape tab's session`,
        ),
      };
    }
    case "capture":
      return {
        ...state,
        captures: [...state.captures, { image: event.image, tool: event.tool }],
        stream: withWork(state.stream, (work) => ({
          ...work,
          captures: [...work.captures, state.captures.length],
        })),
        log: logged(state, "tool", `← picture from ${event.tool}`),
      };
    case "comments": {
      const known = new Set(state.comments.map((comment) => comment.number));
      const added = event.comments
        .map((comment) => comment.number)
        .filter((number) => !known.has(number));
      return {
        ...state,
        comments: event.comments,
        stream:
          added.length > 0 ? [...state.stream, { kind: "comments", numbers: added }] : state.stream,
        log: logged(state, "status", `${event.comments.length} comments in the review`),
      };
    }
    case "reviews":
      return { ...state, reviews: event.reviews };
    case "past_comments":
      return { ...state, past: { ...state.past, [event.id]: event.comments } };
    case "past_history":
      return {
        ...state,
        history: {
          ...state.history,
          [event.id]: { stream: event.stream, captures: event.captures },
        },
      };
    case "error":
      return {
        ...state,
        stream: [...state.stream, { kind: "error", text: event.message }],
        log: logged(state, "error", event.message),
      };
    case "notice":
      return {
        ...state,
        stream: [...state.stream, { kind: "note", text: event.message }],
        log: logged(state, "status", event.message),
      };
    case "finished": {
      const { type: _type, ...result } = event;
      const seconds = (event.durationMs / 1000).toFixed(1);
      const cost = event.costUsd === null ? "" : `, $${event.costUsd.toFixed(3)}`;
      return {
        ...state,
        stream: [...state.stream, { kind: "result", ...result }],
        log: logged(
          state,
          event.ok ? "status" : "error",
          `${event.ok ? "finished" : "failed"}: ${event.turns} turns, ${seconds} s${cost}`,
        ),
      };
    }
    case "exited":
      return { ...state, running: false };
  }
}

/** A view to the background. `source` and `title` are only for a page with no Onshape tab. */
export type ViewMessage =
  | {
      readonly type: "prompt";
      readonly text: string;
      readonly source?: string;
      readonly title?: string;
      readonly model?: ModelChoice;
    }
  | { readonly type: "stop" }
  /** Starts a new conversation about the same model. */
  | { readonly type: "new_thread" }
  | { readonly type: "open_review"; readonly id: string }
  | SceneRequest;

/** The background to a view. `tab` is the Onshape page the view sits in, if any. */
export type BackgroundMessage =
  | { readonly type: "snapshot"; readonly state: SessionState; readonly tab: TabInfo | null }
  | { readonly type: "event"; readonly event: SessionEvent }
  | { readonly type: "tab"; readonly tab: TabInfo | null }
  /** The host's answer to this view's own `scene_open` or `scene_asset`, passed on unchanged. */
  | Extract<HostMessage, { type: "scene_bytes" | "scene_error" }>;

/** A content script to the background: its page, and the answer to an Onshape call in pieces. */
export type TabMessage =
  | { readonly type: "tab"; readonly tab: TabInfo }
  | {
      readonly type: "fetched";
      readonly id: number;
      /** 0 when the call was refused or failed before Onshape answered. No chunks follow. */
      readonly status: number;
      readonly contentType: string | null;
      readonly retryAfter: string | null;
    }
  | { readonly type: "chunk"; readonly id: number; readonly data: string; readonly last: boolean };

/** The background to a content script: one Onshape call to make with the page's session. */
export interface TabRequest {
  readonly type: "fetch";
  readonly request: Pick<OnshapeRequest, "id" | "method" | "url" | "accept" | "body">;
}
