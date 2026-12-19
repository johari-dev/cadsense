import { useAtomValue } from "@effect/atom-react";
import { resolveAssetUrl } from "@cadsense/client-runtime/state/assets";
import {
  type AssetCreateUrlResult,
  type CadSnapshotId,
  type EnvironmentId,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { cadThumbnailUrl } from "../state/cadThumbnails";
import { usePreparedConnection } from "../state/session";
import type { CadSceneRenderer } from "@cadsense/cad-viewer/CadSceneRenderer";
import { overviewThumbnail } from "@cadsense/cad-viewer/modelThumbnailImage";

// Thumbnails used to be kept in each origin's localStorage. The server keeps them now.
try {
  globalThis.localStorage?.removeItem("cadsense:model-thumbnails");
} catch {
  // Storage can be unavailable; the old entry is only wasted space.
}

/** True only when the server answered that the snapshot has no saved thumbnail. */
export const isModelThumbnailMissing = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  AsyncResult.isFailure(result) &&
  Predicate.isTagged(Cause.squash(result.cause), "AssetCadThumbnailNotFoundError");

const NO_THUMBNAIL = Atom.make(AsyncResult.initial<AssetCreateUrlResult, unknown>()).pipe(
  Atom.withLabel("cad-thumbnail:none"),
);

/**
 * The server-saved thumbnail of a CAD snapshot: its URL once one exists, and whether the server
 * reported none, so the CAD panel knows to capture it.
 */
export function useModelThumbnail(
  environmentId: EnvironmentId,
  snapshotId: CadSnapshotId | undefined,
) {
  const connection = usePreparedConnection(environmentId);
  const query: Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>> = snapshotId
    ? cadThumbnailUrl(environmentId, snapshotId)
    : NO_THUMBNAIL;
  const result = useAtomValue(query);
  return {
    url:
      AsyncResult.isSuccess(result) && Option.isSome(connection)
        ? resolveAssetUrl(connection.value.httpBaseUrl, result.value.relativeUrl)
        : null,
    missing: isModelThumbnailMissing(result),
  };
}

const pending = new Set<string>();
const saved = new Set<string>();

/**
 * Saves a square preview of the already loaded scene to the server, framed on the model rather
 * than on the user's camera. Call it only while `useModelThumbnail` reports the snapshot missing;
 * each snapshot is captured at most once per page load. Never loads CAD just for a thumbnail.
 */
export async function saveModelThumbnail(
  environmentId: string,
  snapshotId: string,
  renderer: CadSceneRenderer,
  save: (image: string) => Promise<boolean>,
): Promise<void> {
  const key = `${environmentId}:${snapshotId}`;
  if (pending.has(key) || saved.has(key)) return;
  pending.add(key);
  try {
    // Let the panel's first layout and appearance pass settle before drawing the overview.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    if (renderer.displayedManifest()?.snapshotId !== snapshotId) return;
    const image = await overviewThumbnail(await renderer.captureOverview());
    if (image && (await save(image))) saved.add(key);
  } catch {
    // A moving or unloaded scene can fail the capture. Keep the project icon until the next load.
  } finally {
    pending.delete(key);
  }
}
