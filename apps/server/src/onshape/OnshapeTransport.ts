import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import { MAX_ASSEMBLY_EXPORT_BYTES } from "../cad/CadGeometry.ts";
import { ServerConfig } from "../config.ts";
import { relayFetch } from "./OnshapeSessionRelay.ts";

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
 * seconds. `layerBrowserSessionFromConfig` raises it for calls it relays to a browser tab.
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
 * the browser session transport, when the browser has no Onshape tab to make the call.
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
              if (
                request.responseType === undefined ||
                response.status < 200 ||
                response.status >= 300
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
 * The transport through a browser's signed-in Onshape session, when this server has a relay to
 * one. `OnshapeConnections` sends only its built-in browser session connection through it. Every
 * API-key connection uses `OnshapeTransport`, whether or not a relay exists.
 */
export const OnshapeBrowserSessionTransport = Context.Reference<
  Option.Option<OnshapeTransport["Service"]>
>("@cadsense/server/onshape/OnshapeBrowserSessionTransport", {
  defaultValue: () => Option.none(),
});

/**
 * The browser session transport of this process: the same limits and metrics as `layer`, with each
 * request relayed, with its secret, to the relay `ServerConfig.onshapeSessionRelay` names, and
 * given the longer `RELAYED_READ_DEADLINE`. The browser extension's host puts the relay in the
 * bootstrap envelope. Without it there is no browser session transport.
 *
 * A call the relay had no Onshape tab for fails with reason `no-browser-tab`.
 */
export const layerBrowserSessionFromConfig = Layer.effect(
  OnshapeBrowserSessionTransport,
  Effect.gen(function* () {
    const { onshapeSessionRelay: relay } = yield* ServerConfig;
    if (relay === undefined) return Option.none();
    const direct = yield* OnshapeTransport;
    return Option.some(
      OnshapeTransport.of({
        execute: (request) =>
          Effect.suspend(() => {
            // Per call, so one call's missing tab never fails another.
            let noTab = false;
            return direct.execute(request).pipe(
              Effect.provideService(
                FetchHttpClient.Fetch,
                relayFetch(relay, () => {
                  noTab = true;
                }),
              ),
              Effect.provideService(ReadDeadline, RELAYED_READ_DEADLINE),
              Effect.filterOrFail(
                () => !noTab,
                () => new OnshapeTransportFailure({ reason: "no-browser-tab" }),
              ),
            );
          }),
      }),
    );
  }),
);
