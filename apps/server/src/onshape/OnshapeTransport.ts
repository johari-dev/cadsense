import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import type { OnshapeSessionRelayBootstrap } from "@cadsense/contracts";
import { MAX_ASSEMBLY_EXPORT_BYTES } from "../cad/CadGeometry.ts";
import { ServerConfig } from "../config.ts";
import {
  relayFetch,
  relayStatus,
  type RelayTarget,
  type RelayVerdict,
} from "./OnshapeSessionRelay.ts";

export interface OnshapeTransportRequest<E = never, R = never> {
  readonly method: "GET" | "POST";
  readonly body?: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly responseType?: "json" | "binary";
  readonly bulkExport?: boolean;
  readonly beforeChunk?: (receivedBytes: number) => Effect.Effect<void, E, R>;
  /** Runs once the response status arrives, before the body is read, so it sees billed calls. */
  readonly onResponse?: (status: number) => Effect.Effect<void>;
}

export interface OnshapeTransportResponse {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly body?: unknown;
  readonly bytes?: Uint8Array;
  readonly contentType?: string | null;
  readonly location?: string | null;
}

export const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_BINARY_BODY_BYTES = 128 * 1024 * 1024;
/** Scoped to one sync, including separately signed redirect hops. */
export interface OnshapeApiMetrics {
  requests: number;
  quotaCountedRequests?: number;
  quotaObservations?: Array<{ request: number; header: string; value: number }>;
}
export const OnshapeRequestMetrics = Context.Reference<OnshapeApiMetrics | undefined>(
  "@cadsense/server/onshape/OnshapeRequestMetrics",
  { defaultValue: () => undefined },
);
/**
 * How long `layer` waits for a GET that is not a binary download. A direct call to Onshape gets 15
 * seconds. `OnshapeBrowserSession` raises it for calls it relays to a browser tab.
 */
const ReadDeadline = Context.Reference<Duration.Input>(
  "@cadsense/server/onshape/OnshapeTransport/ReadDeadline",
  { defaultValue: () => "15 seconds" },
);
/**
 * The read deadline of a relayed call. The answer crosses the relay socket, the extension's host
 * and a page fetch in a tab that may be busy rendering CAD, and one such 401 took 17 seconds. A
 * minute is about three times that, and still under the two minutes an export submission gets.
 */
const RELAYED_READ_DEADLINE: Duration.Input = "60 seconds";
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const responseContentType = (header: string | undefined): string | null => {
  const mediaType = header?.split(";")[0]?.trim().toLowerCase();
  return mediaType &&
    mediaType.length <= 127 &&
    /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType)
    ? mediaType
    : null;
};

/**
 * Deliberately contains no underlying exception or request data. `no-browser-tab` comes only from
 * `OnshapeBrowserSession`, when no browser has an Onshape tab to make the call.
 */
export class OnshapeTransportFailure extends Schema.TaggedErrorClass<OnshapeTransportFailure>()(
  "OnshapeTransportFailure",
  { reason: Schema.optionalKey(Schema.Literals(["too-large", "timeout", "no-browser-tab"])) },
) {}
const isTransportFailure = Schema.is(OnshapeTransportFailure);

export class OnshapeTransport extends Context.Service<
  OnshapeTransport,
  {
    readonly execute: <E = never, R = never>(
      request: OnshapeTransportRequest<E, R>,
    ) => Effect.Effect<OnshapeTransportResponse, OnshapeTransportFailure | E, R>;
  }
>()("@cadsense/server/onshape/OnshapeTransport") {}

/** One fetch, redirects disabled, and no retry policy. */
export const layer = Layer.effect(
  OnshapeTransport,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const execute: OnshapeTransport["Service"]["execute"] = Effect.fn("OnshapeTransport.execute")(
      function* <E = never, R = never>(request: OnshapeTransportRequest<E, R>) {
        let guardFailure: Option.Option<E> = Option.none();
        const metrics = yield* OnshapeRequestMetrics;
        const readDeadline = yield* ReadDeadline;
        return yield* HttpClientRequest.make(request.method)(request.url).pipe(
          (req) =>
            request.body === undefined
              ? req
              : HttpClientRequest.bodyText(req, request.body, "application/json"),
          HttpClientRequest.setHeaders(request.headers),
          (request) =>
            Effect.sync(() => {
              if (metrics) metrics.requests++;
            }).pipe(Effect.andThen(client.execute(request))),
          Effect.flatMap(
            Effect.fn(function* (response) {
              if (request.onResponse) yield* request.onResponse(response.status);
              if (metrics) {
                if (response.status >= 200 && response.status < 400)
                  metrics.quotaCountedRequests = (metrics.quotaCountedRequests ?? 0) + 1;
                for (const [header, value] of Object.entries(response.headers)) {
                  if (
                    /quota|credits|rate.?limit.*remaining|remaining.*api/i.test(header) &&
                    value !== undefined &&
                    /^\d+$/.test(value)
                  ) {
                    (metrics.quotaObservations ??= []).push({
                      request: metrics.requests,
                      header,
                      value: Number(value),
                    });
                  }
                }
              }
              const result = {
                status: response.status,
                retryAfter: response.headers["retry-after"] ?? null,
                ...(request.responseType === "binary"
                  ? {
                      location: response.headers.location ?? null,
                      contentType: responseContentType(response.headers["content-type"]),
                    }
                  : {}),
              };
              // A 204 has no content: Onshape's `sessioninfo` answers a visitor with one.
              if (
                request.responseType === undefined ||
                response.status < 200 ||
                response.status >= 300 ||
                response.status === 204
              ) {
                return result;
              }
              let bytes = 0;
              const maxBytes =
                request.responseType === "binary"
                  ? request.bulkExport
                    ? MAX_ASSEMBLY_EXPORT_BYTES
                    : MAX_BINARY_BODY_BYTES
                  : MAX_JSON_BODY_BYTES;
              const chunks: Uint8Array[] = [];
              yield* response.stream.pipe(
                Stream.runForEach((chunk) => {
                  bytes += chunk.byteLength;
                  if (bytes > maxBytes)
                    return Effect.fail(new OnshapeTransportFailure({ reason: "too-large" }));
                  return (request.beforeChunk?.(bytes) ?? Effect.void).pipe(
                    Effect.mapError((error) => {
                      guardFailure = Option.some(error);
                      return new OnshapeTransportFailure();
                    }),
                    Effect.andThen(
                      Effect.sync(() => {
                        chunks.push(chunk);
                      }),
                    ),
                  );
                }),
              );
              const body = new Uint8Array(bytes);
              let offset = 0;
              for (const chunk of chunks) {
                body.set(chunk, offset);
                offset += chunk.byteLength;
              }
              if (request.responseType === "binary") return { ...result, bytes: body };
              const text = yield* Effect.try({
                try: () => new TextDecoder("utf-8", { fatal: true }).decode(body),
                catch: () => new OnshapeTransportFailure(),
              });
              return { ...result, body: yield* decodeJson(text) };
            }),
          ),
          Effect.scoped,
          // Export submission can take time before returning a resumable translation job ID.
          Effect.timeout(
            request.responseType === "binary"
              ? "3 minutes"
              : request.method === "POST"
                ? "2 minutes"
                : readDeadline,
          ),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.mapError((error) =>
            Option.isSome(guardFailure)
              ? guardFailure.value
              : isTransportFailure(error)
                ? error
                : new OnshapeTransportFailure(
                    error._tag === "TimeoutError" ? { reason: "timeout" } : {},
                  ),
          ),
        );
      },
    );
    return OnshapeTransport.of({ execute });
  }),
);

/**
 * Onshape through a browser's signed-in session, by way of the relays this server holds. A relay
 * is the browser extension's host: it passes each call to an Onshape tab, whose cookies
 * authenticate it. Onshape does not count such a call against any API key.
 *
 *   yield* session.register({ socket, secret })   // a host offers its browser, or offers it again
 *   yield* session.remove(socket)                 // that host is closing
 *   yield* session.available                      // whether any relay is held now
 *   yield* session.changes                        // a count that grows when the relays change
 *   yield* session.execute(request)               // one call, as `OnshapeTransport.execute`
 *   yield* session.relays                         // the browsers there now, and their users
 *   yield* session.executeOn(target, request)     // one call, in one named browser only
 *
 * The last two are for an operation that must stay in one browser and one Onshape account. See
 * "One browser, one account" at `OnshapeBrowserRelay`.
 *
 * Hidden behind that:
 *
 * - Several browsers can each run a host. The relays are kept most recent first, and a call goes
 *   to the first whose browser has an Onshape tab for it. `register` on a socket already held
 *   replaces that relay and moves it to the front.
 * - A relay nothing listens on, or one that refuses this server's secret, is dropped when a call
 *   finds it so.
 * - A tab's own answer is the call's answer, whatever its status. A call goes on to the next
 *   relay only when this one provably handed it to no tab: no connection to it could be made, or
 *   it answered so itself (no tab, or it refused the secret).
 * - A call that may have been delivered is never sent again. When a relay took the connection
 *   and the answer did not come (the connection broke, or the deadline passed), the call fails,
 *   no other relay gets it, and the relay stays. A POST therefore runs in one browser at most.
 * - Relays live in this process's memory only: never on disk, in the environment or in a log.
 * - `changes` grows with every `register`, `remove` and dropped relay, a new offer of a relay
 *   the session holds included. What a caller learned about the browsers behind one count, such
 *   as that their tab may not read a document, may not hold for the next.
 *
 * `execute` has the limits and metrics of `OnshapeTransport`, with the longer
 * `RELAYED_READ_DEADLINE`. It fails with reason `no-browser-tab` when no relay handed the call
 * to a tab: none is held, none could be reached, or no browser had a tab for it.
 */
export class OnshapeBrowserSession extends Context.Service<
  OnshapeBrowserSession,
  {
    readonly execute: OnshapeTransport["Service"]["execute"];
    readonly available: Effect.Effect<boolean>;
    readonly changes: Effect.Effect<number>;
    readonly register: (relay: OnshapeSessionRelayBootstrap) => Effect.Effect<void>;
    readonly remove: (socket: string) => Effect.Effect<void>;
    /** See "One browser, one account" below. */
    readonly relays: Effect.Effect<ReadonlyArray<OnshapeBrowserRelay>>;
    readonly executeOn: <E = never, R = never>(
      target: OnshapeRelayTarget,
      request: OnshapeTransportRequest<E, R>,
    ) => Effect.Effect<
      OnshapeTransportResponse,
      | OnshapeTransportFailure
      | OnshapeRelayGone
      | OnshapeRelayUnanswered
      | OnshapeRelayWrongUser
      | E,
      R
    >;
  }
>()("@cadsense/server/onshape/OnshapeTransport/OnshapeBrowserSession") {}

/**
 * One browser, one account. `execute` lets each call find a browser by itself, which is right
 * for a read that any signed-in tab may answer. An operation that must stay in the browser it
 * started in, and under the Onshape account it started as, uses these two instead:
 *
 *   const [browser] = yield* session.relays;                 // who is there now
 *   const target = { relayId: browser.id, userId: browser.userId ?? undefined };
 *   yield* session.executeOn(target, request);               // each call of the operation
 *
 * - `relays` asks each held relay who it is, the most recent first: its id, which belongs to
 *   one host process for its life, and the Onshape user its browser's tabs last reported (null
 *   when signed out or not known). A relay that has gone is left out, and dropped.
 * - `executeOn` sends the call to the relay with `target.relayId` and to no other. With
 *   `target.userId`, the tab runs it only while it is signed in to Onshape as that user.
 *
 * `executeOn` knows nothing of connections or routes: a caller that has chosen a route names
 * the browser, and this keeps the call there. How it fails:
 *
 * - `OnshapeRelayGone`: the named relay is not held, cannot be reached, refuses this server, or
 *   its socket now belongs to another host. The browser that started the operation went away.
 *   The call ran nowhere. Every later call with that target fails the same way, so the
 *   operation ends, and a new one must choose a browser again.
 * - `OnshapeRelayUnanswered`: no relay is known by that id yet, and one that has not said who
 *   it is did not answer in time, so it may be the one. The call ran nowhere. A later call may
 *   find it. A caller that lists `relays` first has every id it can learn, and rarely sees this.
 * - `OnshapeRelayWrongUser`: the browser is there, and its tab is signed in as another Onshape
 *   user, as none, or has not learned who. The call ran nowhere.
 * - `OnshapeTransportFailure` with reason `no-browser-tab`: the browser is there and has no
 *   Onshape tab for the call. No other browser is asked.
 * - Any other `OnshapeTransportFailure`, as from `execute`: the call may have run. It is not
 *   sent again, and the relay stays.
 *
 * A tab's own answer, an Onshape 401 or 403 included, is a response with a status, as always.
 */
export interface OnshapeBrowserRelay {
  readonly id: string;
  readonly userId: string | null;
}

/** The browser, and with `userId` the Onshape account, that a call must run in. */
export interface OnshapeRelayTarget {
  readonly relayId: string;
  readonly userId?: string | undefined;
}

/** The relay a call named is not there any more. The call ran nowhere. */
export class OnshapeRelayGone extends Schema.TaggedErrorClass<OnshapeRelayGone>()(
  "OnshapeRelayGone",
  { relayId: Schema.String },
) {
  override get message(): string {
    return "The browser that started this went away.";
  }
}

/**
 * No held relay is known by the named id, and at least one did not say who it is in time, so
 * the named one may still be there. The call ran nowhere. A later call may find it.
 */
export class OnshapeRelayUnanswered extends Schema.TaggedErrorClass<OnshapeRelayUnanswered>()(
  "OnshapeRelayUnanswered",
  { relayId: Schema.String },
) {
  override get message(): string {
    return "The browser that started this did not answer in time.";
  }
}

/** The named browser is not signed in to Onshape as `userId`. The call ran nowhere. */
export class OnshapeRelayWrongUser extends Schema.TaggedErrorClass<OnshapeRelayWrongUser>()(
  "OnshapeRelayWrongUser",
  { relayId: Schema.String, userId: Schema.String },
) {
  override get message(): string {
    return "The browser is not signed in to Onshape as the account that started this.";
  }
}

/**
 * `bootstrap` is the relay of the host that started this server, which is its first relay. A
 * relayed call is `OnshapeTransport`'s own, with its fetch replaced by one that goes to a relay.
 */
export const makeBrowserSession = Effect.fn("OnshapeBrowserSession.make")(function* (
  bootstrap?: OnshapeSessionRelayBootstrap,
) {
  const http = yield* OnshapeTransport;
  let relays: ReadonlyArray<OnshapeSessionRelayBootstrap> = bootstrap ? [bootstrap] : [];
  let changes = 0;
  const change = (next: ReadonlyArray<OnshapeSessionRelayBootstrap>) => {
    relays = next;
    changes++;
  };
  const drop = (relay: OnshapeSessionRelayBootstrap, verdict: RelayVerdict) =>
    Effect.suspend(() => {
      // By identity: a host that registered again since this call began keeps its new relay.
      change(relays.filter((held) => held !== relay));
      // The log names no relay: a socket's path and secret stay in memory.
      return Effect.logInfo("Dropped an Onshape browser session relay.", {
        verdict,
        remaining: relays.length,
      });
    });
  /**
   * One call through `relay`, with what `target` demands of it: how the call ended, and what
   * the relay itself said of it, if anything.
   */
  const attempt = <E, R>(
    relay: OnshapeSessionRelayBootstrap,
    request: OnshapeTransportRequest<E, R>,
    target?: RelayTarget,
  ) =>
    Effect.suspend(() => {
      // Per attempt, so one relay's verdict never decides another's call.
      const decided: { verdict: RelayVerdict | null } = { verdict: null };
      return http.execute(request).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          relayFetch(
            relay,
            (verdict) => {
              decided.verdict = verdict;
            },
            target,
          ),
        ),
        Effect.provideService(ReadDeadline, RELAYED_READ_DEADLINE),
        Effect.exit,
        Effect.map((exit) => ({ exit, verdict: decided.verdict })),
      );
    });
  const execute: OnshapeTransport["Service"]["execute"] = Effect.fn(
    "OnshapeBrowserSession.execute",
  )(function* <E = never, R = never>(request: OnshapeTransportRequest<E, R>) {
    for (const relay of relays) {
      const { exit, verdict } = yield* attempt(relay, request);
      // No verdict: a tab answered, or the call may have reached one and then failed. Either
      // way it must not go to another browser.
      if (verdict === null) return yield* exit;
      // No call through it can work. A browser with no tab may open one, so its relay stays.
      if (verdict === "unreachable" || verdict === "unauthorized") yield* drop(relay, verdict);
    }
    return yield* new OnshapeTransportFailure({ reason: "no-browser-tab" });
  });

  /**
   * The id each held relay gave when it was last asked who it is. By relay object, so a host
   * that registers again is asked again. A relay's own word decides in the end: a bound call
   * names the id, and a relay with another id refuses it.
   */
  const ids = new WeakMap<OnshapeSessionRelayBootstrap, string>();
  /** Asks `relay` who it is. A relay that has gone, or refuses this server, is dropped. */
  const identify = Effect.fn("OnshapeBrowserSession.identify")(function* (
    relay: OnshapeSessionRelayBootstrap,
  ) {
    const status = yield* Effect.promise(() => relayStatus(relay));
    if (status === "unknown") return null;
    if (status === "unreachable" || status === "unauthorized") {
      yield* drop(relay, status);
      return null;
    }
    ids.set(relay, status.id);
    return status;
  });
  const listRelays = Effect.gen(function* () {
    const listed: Array<OnshapeBrowserRelay> = [];
    for (const relay of relays) {
      const status = yield* identify(relay);
      if (status !== null) listed.push({ id: status.id, userId: status.userId });
    }
    return listed;
  });
  const executeOn: OnshapeBrowserSession["Service"]["executeOn"] = Effect.fn(
    "OnshapeBrowserSession.executeOn",
  )(function* <E = never, R = never>(
    target: OnshapeRelayTarget,
    request: OnshapeTransportRequest<E, R>,
  ) {
    const named = () => relays.find((held) => ids.get(held) === target.relayId);
    let relay = named();
    let unanswered = false;
    if (relay === undefined) {
      // A relay that has not said who it is yet may be the one: a caller need not list first.
      for (const held of relays) {
        if (ids.has(held)) continue;
        // `identify` drops a relay that has gone. One it keeps without an id was only slow.
        if ((yield* identify(held)) === null && relays.includes(held)) unanswered = true;
      }
      relay = named();
    }
    if (relay === undefined) {
      return yield* unanswered
        ? new OnshapeRelayUnanswered({ relayId: target.relayId })
        : new OnshapeRelayGone({ relayId: target.relayId });
    }
    const { exit, verdict } = yield* attempt(relay, request, {
      relayId: target.relayId,
      ...(target.userId === undefined ? {} : { userId: target.userId }),
    });
    switch (verdict) {
      case null:
        return yield* exit;
      case "no-tab":
        return yield* new OnshapeTransportFailure({ reason: "no-browser-tab" });
      case "wrong-user":
        // Only a call that named a user is refused for one.
        return yield* target.userId === undefined
          ? new OnshapeTransportFailure()
          : new OnshapeRelayWrongUser({ relayId: target.relayId, userId: target.userId });
      case "wrong-relay":
        // Another host answers on that socket. It may be asked who it is, and named.
        ids.delete(relay);
        return yield* new OnshapeRelayGone({ relayId: target.relayId });
      case "unreachable":
      case "unauthorized":
        yield* drop(relay, verdict);
        return yield* new OnshapeRelayGone({ relayId: target.relayId });
    }
  });
  return OnshapeBrowserSession.of({
    execute,
    available: Effect.sync(() => relays.length > 0),
    changes: Effect.sync(() => changes),
    register: (relay) =>
      Effect.sync(() => change([relay, ...relays.filter((held) => held.socket !== relay.socket)])),
    remove: (socket) => Effect.sync(() => change(relays.filter((held) => held.socket !== socket))),
    relays: listRelays,
    executeOn,
  });
});

/**
 * For a process no browser reaches, such as a script: it holds no relay and takes none, so every
 * operation runs on an API key.
 */
export const layerNoBrowserSession = Layer.succeed(
  OnshapeBrowserSession,
  OnshapeBrowserSession.of({
    execute: () => Effect.fail(new OnshapeTransportFailure({ reason: "no-browser-tab" })),
    available: Effect.succeed(false),
    changes: Effect.succeed(0),
    register: () => Effect.void,
    remove: () => Effect.void,
    relays: Effect.succeed([]),
    executeOn: ({ relayId }) => Effect.fail(new OnshapeRelayGone({ relayId })),
  }),
);

/**
 * The browser session of this process. Its first relay is the one in the bootstrap envelope
 * (`ServerConfig.onshapeSessionRelay`), which the extension's host sets for a server it starts
 * itself. A server the desktop app started has none until a host registers one.
 */
export const layerBrowserSession = Layer.effect(
  OnshapeBrowserSession,
  Effect.flatMap(ServerConfig, (config) => makeBrowserSession(config.onshapeSessionRelay)),
);
