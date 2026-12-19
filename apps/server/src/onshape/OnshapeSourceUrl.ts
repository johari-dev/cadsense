import {
  MAX_ONSHAPE_CONFIGURATION_LENGTH,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeConnectionHost,
  OnshapeProjectHostMismatchError,
  OnshapeProjectInvalidUrlError,
  type OnshapeProjectSource,
  onshapeStackOrigin,
  onshapeUrlConfiguration,
  OnshapeWorkspaceId,
  type OnshapeConnectionSummary,
  parseOnshapeTabUrl,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";

export type OnshapeSourceUrlError = OnshapeProjectInvalidUrlError | OnshapeProjectHostMismatchError;

/**
 * The CAD source an address names, before any connection is chosen to read it: everything
 * `onshapeProjectSourceIdentity` compares. `host` is the address's own Onshape stack.
 */
export type OnshapeSourceAddress = Omit<
  OnshapeProjectSource,
  "connectionId" | "managedWorkspaceReady"
>;

/** An address the server may read a source from: https, with no user name, password or port. */
const readAddress = (url: string) =>
  Effect.try({
    try: () => new URL(url),
    catch: () => new OnshapeProjectInvalidUrlError(),
  }).pipe(
    Effect.filterOrFail(
      (parsed) =>
        parsed.protocol === "https:" &&
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.port === "",
      () => new OnshapeProjectInvalidUrlError(),
    ),
  );

/**
 * The ids and the configuration in `parsed`, on the stack `host`. The ids are
 * `parseOnshapeTabUrl`'s, in lower case. The configuration is the address's own, as written.
 */
const readSource = (
  parsed: URL,
  host: string,
): Effect.Effect<OnshapeSourceAddress, OnshapeProjectInvalidUrlError> => {
  const ids = parseOnshapeTabUrl(parsed.href);
  const configuration = onshapeUrlConfiguration(parsed);
  if (
    ids === null ||
    configuration === null ||
    configuration.length > MAX_ONSHAPE_CONFIGURATION_LENGTH
  ) {
    return Effect.fail(new OnshapeProjectInvalidUrlError());
  }
  return Effect.succeed({
    host: OnshapeConnectionHost.make(host),
    documentId: OnshapeDocumentId.make(ids.documentId),
    workspaceType: ids.workspaceType,
    workspaceId: OnshapeWorkspaceId.make(ids.workspaceId),
    ...(ids.elementId === undefined ? {} : { elementId: OnshapeElementId.make(ids.elementId) }),
    configuration,
  });
};

/**
 * The source an address names, on the address's own Onshape stack. For a caller that has an
 * address and no connection yet, such as the lookup of a browser tab's project. An address on
 * no Onshape stack is refused as invalid.
 */
export const identify = Effect.fn("OnshapeSourceUrl.identify")(function* (
  url: string,
): Effect.fn.Return<OnshapeSourceAddress, OnshapeProjectInvalidUrlError> {
  const parsed = yield* readAddress(url);
  const host = onshapeStackOrigin(parsed);
  if (host === null) return yield* new OnshapeProjectInvalidUrlError();
  return yield* readSource(parsed, host);
});

/**
 * Parse only the URL shape needed to identify one document context or element. The ids are
 * `parseOnshapeTabUrl`'s, in lower case; the stack must be the connection's.
 */
export const parse = Effect.fn("OnshapeSourceUrl.parse")(function* (input: {
  readonly url: string;
  readonly connection: Pick<OnshapeConnectionSummary, "connectionId" | "host">;
}): Effect.fn.Return<OnshapeProjectSource, OnshapeSourceUrlError> {
  const parsed = yield* readAddress(input.url);
  const connectionUrl = yield* Effect.try({
    try: () => new URL(input.connection.host),
    catch: () => new OnshapeProjectInvalidUrlError(),
  });
  if (onshapeStackOrigin(parsed) !== connectionUrl.origin) {
    return yield* new OnshapeProjectHostMismatchError();
  }
  return {
    connectionId: input.connection.connectionId,
    ...(yield* readSource(parsed, connectionUrl.origin)),
  };
});
