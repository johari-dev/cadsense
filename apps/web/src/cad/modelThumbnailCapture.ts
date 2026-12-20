import { useAtomValue } from "@effect/atom-react";
import {
  type CadPanelSceneTicket,
  CadSnapshotManifest,
  type CadSnapshotMetadata,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@cadsense/contracts";
import { CAD_TRANSFER_VERSION } from "@cadsense/shared/cadTransfer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useEffect } from "react";
import { cadPanelEnvironment } from "../state/cadPanel";
import { cadThumbnailEnvironment } from "../state/cadThumbnails";
import { usePreparedConnection } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { readCadAppearance } from "@cadsense/cad-viewer/CadAppearance";
import { loadCadAssetDelivery } from "./CadAssetDelivery";
import { createCadBrowserPool } from "./CadBrowserWorkers";
import { isCadMemoryConstrained } from "./CadMemoryPolicy";
import { overviewThumbnail } from "@cadsense/cad-viewer/modelThumbnailImage";
import { saveThumbnailOnce, useModelThumbnail } from "./modelThumbnails";

const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
/** Side of the square overview a background capture renders, in pixels, before it is cropped. */
const OVERVIEW_SIZE = 768;
/**
 * Largest model, in snapshot geometry bytes (`CadSnapshotMetadata.assetBytes`), that a preview
 * loads just to draw its thumbnail. Measured in headless Chromium with software WebGL
 * (`apps/server/scripts/model-thumbnail-e2e.ts`): a 14 MB, 518k-triangle model rendered in 1.3 s
 * with one frame gap of up to 0.5 s; a 74 MB, 2.8M-triangle model froze the page's frames for
 * 2.4 s and added about 370 MB across the renderer and GPU processes.
 */
export const BACKGROUND_CAPTURE_MAX_ASSET_BYTES = 16 * 1024 ** 2;

const NO_SCENE = Atom.make(AsyncResult.initial<CadPanelSceneTicket, unknown>()).pipe(
  Atom.withLabel("cad-thumbnail:no-scene"),
);

/**
 * A snapshot's thumbnail URL for a preview shown outside the CAD panel, such as the home page.
 * When the server reports none, this renders the model once in a background worker and saves the
 * result, so a freshly imported model gets its thumbnail without the 3D view opening. It holds a
 * scene lease while the thumbnail is missing and the preview is shown, and takes none for a model
 * over BACKGROUND_CAPTURE_MAX_ASSET_BYTES or on a low-memory device; the panel still captures
 * those on its first render. `threadId` is the thread the preview belongs to, which authorizes
 * the lease.
 */
export function useCapturedModelThumbnail(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId;
  readonly snapshot: Pick<CadSnapshotMetadata, "snapshotId" | "assetBytes"> | undefined;
}) {
  const { environmentId, threadId, projectId, snapshot } = input;
  const snapshotId = snapshot?.snapshotId;
  const { url, missing } = useModelThumbnail(environmentId, snapshotId);
  const connection = usePreparedConnection(environmentId);
  const baseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const scene: Atom.Atom<AsyncResult.AsyncResult<CadPanelSceneTicket, unknown>> =
    missing &&
    threadId &&
    snapshot &&
    snapshot.assetBytes <= BACKGROUND_CAPTURE_MAX_ASSET_BYTES &&
    !isCadMemoryConstrained(
      typeof navigator === "undefined" ? undefined : Reflect.get(navigator, "deviceMemory"),
      Reflect.get(performance, "memory"),
    )
      ? cadPanelEnvironment.scene({
          environmentId,
          input: { threadId, projectId, snapshotId: snapshot.snapshotId },
        })
      : NO_SCENE;
  const lease = useAtomValue(scene);
  const ticket = AsyncResult.isSuccess(lease) ? lease.value : null;
  const saveThumbnail = useAtomCommand(cadThumbnailEnvironment.save, { reportFailure: false });
  useEffect(() => {
    if (!ticket || !baseUrl || !snapshotId) return;
    const controller = new AbortController();
    void saveThumbnailOnce(
      environmentId,
      snapshotId,
      () => captureOverviewInBackground(baseUrl, environmentId, ticket, controller.signal),
      async (image) => {
        if (controller.signal.aborted) return false;
        const result = await saveThumbnail({ environmentId, input: { snapshotId, image } });
        return result._tag === "Success";
      },
    );
    return () => controller.abort();
  }, [baseUrl, environmentId, saveThumbnail, snapshotId, ticket]);
  return url;
}

/**
 * Renders the leased scene's fitted isometric overview in a render worker, the same picture
 * `CadSceneRenderer.captureOverview` gives the panel, and returns it as a thumbnail. Geometry
 * arrives the way the panel loads it (`loadCadAssetDelivery`): the optimized transfer, kept in the
 * browser's asset cache, so opening the panel afterwards reads it from there. The worker and its
 * GPU context are released as soon as the capture settles.
 */
async function captureOverviewInBackground(
  baseUrl: string,
  environmentId: EnvironmentId,
  ticket: CadPanelSceneTicket,
  signal: AbortSignal,
) {
  const request = async (path: string, requestSignal: AbortSignal) => {
    const response = await fetch(
      new URL(
        `api/cad-panel/${ticket.sceneId}${path}`,
        baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
      ),
      {
        signal: requestSignal,
        credentials: "omit",
        headers: { "x-cad-panel-token": ticket.token },
      },
    );
    if (!response.ok) throw new Error("CAD scene unavailable");
    return response;
  };
  const manifest = decodeManifest(
    await (await request(`?delivery=${CAD_TRANSFER_VERSION}`, signal)).json(),
  );
  // The worker asks for each asset in manifest order; the delivery attempt in progress answers.
  let readAsset = (_hash: string): Promise<ArrayBuffer> =>
    Promise.reject(new Error("CAD geometry is not loading"));
  const pool = createCadBrowserPool({
    isCurrent: () => !signal.aborted,
    readAsset: (_snapshotId, sha256) => readAsset(sha256),
  });
  let attempt = 0;
  let png: Blob | null = null;
  try {
    await loadCadAssetDelivery({
      assets: manifest.assets,
      namespace: { baseUrl, environmentId, snapshotId: manifest.snapshotId },
      signal,
      request: (path, requestSignal) => request(`/${path}`, requestSignal),
      // Delivery calls this again from its fallback source when the first one fails.
      load: async (read) => {
        readAsset = read;
        attempt++;
        ({ png } = await pool.capture(
          {
            // This pool only runs these captures, so the ids only label them. A fresh run id per
            // attempt keeps an earlier failure from closing the pool's circuit on the fallback.
            jobId: `model-thumbnail:${attempt}`,
            sessionId: "model-thumbnail",
            runId: `model-thumbnail:${manifest.snapshotId}:${attempt}`,
            manifest,
            state: {
              rootId: manifest.rootId,
              snapshotId: manifest.snapshotId,
              revision: 0,
              camera: { kind: "preset", preset: "isometric", fit: [] },
              visibility: {},
              isolatedOccurrenceIds: [],
              explosion: 0,
            },
            width: OVERVIEW_SIZE,
            height: OVERVIEW_SIZE,
            appearance: readCadAppearance(),
          },
          signal,
        ));
      },
      onProgress: () => {},
    });
    return png ? await overviewThumbnail(png) : null;
  } finally {
    pool.dispose();
  }
}
