import { useAtomValue } from "@effect/atom-react";
import {
  type CadPanelSceneTicket,
  type CadSnapshotId,
  CadSnapshotManifest,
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
import { readCadAppearance } from "./CadAppearance";
import { createCadBrowserPool } from "./CadBrowserWorkers";
import { isCadMemoryConstrained } from "./CadMemoryPolicy";
import { overviewThumbnail, saveThumbnailOnce, useModelThumbnail } from "./modelThumbnails";

const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
/** Side of the square overview a background capture renders, in pixels, before it is cropped. */
const OVERVIEW_SIZE = 768;

const NO_SCENE = Atom.make(AsyncResult.initial<CadPanelSceneTicket, unknown>()).pipe(
  Atom.withLabel("cad-thumbnail:no-scene"),
);

/**
 * A snapshot's thumbnail URL for a preview shown outside the CAD panel, such as the home page.
 * When the server reports none, this renders the model once in a background worker and saves the
 * result, so a freshly imported model gets its thumbnail without the 3D view opening. It holds a
 * scene lease and loads CAD only for that one capture, and never on a low-memory device, where
 * the panel still captures on its first render. `threadId` is the thread the preview belongs to,
 * which authorizes the lease.
 */
export function useCapturedModelThumbnail(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId: ProjectId;
  readonly snapshotId: CadSnapshotId | undefined;
}) {
  const { environmentId, threadId, projectId, snapshotId } = input;
  const { url, missing } = useModelThumbnail(environmentId, snapshotId);
  const connection = usePreparedConnection(environmentId);
  const baseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const scene: Atom.Atom<AsyncResult.AsyncResult<CadPanelSceneTicket, unknown>> =
    missing &&
    threadId &&
    snapshotId &&
    !isCadMemoryConstrained(
      typeof navigator === "undefined" ? undefined : Reflect.get(navigator, "deviceMemory"),
      Reflect.get(performance, "memory"),
    )
      ? cadPanelEnvironment.scene({ environmentId, input: { threadId, projectId, snapshotId } })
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
      () => captureOverviewInBackground(baseUrl, ticket, controller.signal),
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
 * `CadSceneRenderer.captureOverview` gives the panel, and returns it as a thumbnail. The worker
 * and its GPU context are released as soon as the capture settles.
 */
async function captureOverviewInBackground(
  baseUrl: string,
  ticket: CadPanelSceneTicket,
  signal: AbortSignal,
) {
  const read = async (path: string, requestSignal: AbortSignal) => {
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
    await (await read(`?delivery=${CAD_TRANSFER_VERSION}`, signal)).json(),
  );
  const pool = createCadBrowserPool({
    isCurrent: () => !signal.aborted,
    readAsset: async (_snapshotId, sha256, assetSignal) =>
      (await read(`/${sha256}`, assetSignal)).arrayBuffer(),
  });
  try {
    const { png } = await pool.capture(
      {
        // This pool runs one job, so its ids only label it.
        jobId: "model-thumbnail",
        sessionId: "model-thumbnail",
        runId: `model-thumbnail:${manifest.snapshotId}`,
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
    );
    return await overviewThumbnail(png);
  } finally {
    pool.dispose();
  }
}
