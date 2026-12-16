import {
  MAX_ONSHAPE_CONFIGURATION_LENGTH,
  OnshapeDocumentId,
  OnshapeElementId,
  OnshapeConnectionHost,
  OnshapeProjectHostMismatchError,
  OnshapeProjectInvalidUrlError,
  type OnshapeProjectSource,
  onshapeStackOrigin,
  OnshapeWorkspaceId,
  type OnshapeConnectionSummary,
  parseOnshapeTabUrl,
} from "@cadsense/contracts";
import * as Effect from "effect/Effect";

export type OnshapeSourceUrlError = OnshapeProjectInvalidUrlError | OnshapeProjectHostMismatchError;

/**
 * Parse only the URL shape needed to identify one document context or element. The ids are
 * `parseOnshapeTabUrl`'s, in lower case; the stack must be the connection's.
 */
export const parse = Effect.fn("OnshapeSourceUrl.parse")(function* (input: {
  readonly url: string;
  readonly connection: Pick<OnshapeConnectionSummary, "connectionId" | "host">;
}): Effect.fn.Return<OnshapeProjectSource, OnshapeSourceUrlError> {
  const parsed = yield* Effect.try({
    try: () => new URL(input.url),
    catch: () => new OnshapeProjectInvalidUrlError(),
  });
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    return yield* new OnshapeProjectInvalidUrlError();
  }

  const connectionUrl = yield* Effect.try({
    try: () => new URL(input.connection.host),
    catch: () => new OnshapeProjectInvalidUrlError(),
  });
  if (onshapeStackOrigin(parsed) !== connectionUrl.origin) {
    return yield* new OnshapeProjectHostMismatchError();
  }

  const ids = parseOnshapeTabUrl(input.url);
  if (ids === null) {
    return yield* new OnshapeProjectInvalidUrlError();
  }

  const configurations = parsed.searchParams.getAll("configuration");
  if (
    configurations.length > 1 ||
    (configurations[0]?.length ?? 0) > MAX_ONSHAPE_CONFIGURATION_LENGTH
  ) {
    return yield* new OnshapeProjectInvalidUrlError();
  }
  return {
    connectionId: input.connection.connectionId,
    host: OnshapeConnectionHost.make(connectionUrl.origin),
    documentId: OnshapeDocumentId.make(ids.documentId),
    workspaceType: ids.workspaceType,
    workspaceId: OnshapeWorkspaceId.make(ids.workspaceId),
    ...(ids.elementId === undefined ? {} : { elementId: OnshapeElementId.make(ids.elementId) }),
    configuration: configurations[0] ?? "",
  };
});
