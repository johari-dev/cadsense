// One CAD snapshot's manifest and part meshes, for right-panel views that work on parts outside
// the 3D viewer (part drawings, plate exports). Holding the scene lease keeps its ticket valid.
import type { Vec3 } from "@cadsense/shared/cadPartFrame";
import { useAtomValue } from "@effect/atom-react";
import {
  CadSnapshotManifest,
  type CadSnapshotId,
  type ProjectId,
  type ScopedThreadRef,
} from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useState } from "react";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useEnvironmentHttpBaseUrl } from "../state/environments";
import { shopRoute, type DrawingSheetEntry, type ShopRoute } from "./drawing/drawingModel";
import {
  runPartJob,
  type PartResult,
  type Prepared,
  type PrepareReply,
  type PrepareRequest,
} from "./drawing/preparePart";

const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
const NO_ROUTES: Readonly<Record<string, ShopRoute>> = {};

/** Parts with more triangles than this are not prepared; the panels say they are too detailed. */
export const MAX_PREPARED_TRIANGLES = 150_000;

// Parts keep their bytes and analysis for the session; the same mesh always reads the same way.
const assetBySha = new Map<string, Promise<ArrayBuffer>>();
const preparedBySha = new Map<string, Promise<Prepared>>();

// One worker prepares parts in turn, so reading a part never freezes the app. It starts with the
// first part and lives for the session. Where a worker cannot start, or once it has failed, the
// parts it was given and every later part are prepared on this thread instead.
let worker: Worker | null = null;
let workerFailed = typeof Worker === "undefined";
let lastJob = 0;
const jobs = new Map<
  number,
  {
    request: PrepareRequest;
    resolve: (value: PartResult | Promise<PartResult>) => void;
    reject: (cause: Error) => void;
  }
>();
const failWorker = () => {
  workerFailed = true;
  worker?.terminate();
  worker = null;
  for (const job of jobs.values()) job.resolve(runPartJob(job.request));
  jobs.clear();
};
const prepareOffThread = (
  bytes: ArrayBuffer,
  kind: PrepareRequest["kind"],
): Promise<PartResult> => {
  const id = ++lastJob;
  const request: PrepareRequest = { id, bytes, kind };
  if (workerFailed) return runPartJob(request);
  if (!worker) {
    try {
      worker = new Worker(new URL("./drawing/preparePart.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      failWorker();
      return runPartJob(request);
    }
    worker.addEventListener("message", (event: MessageEvent<PrepareReply>) => {
      const job = jobs.get(event.data.id);
      if (!job) return;
      jobs.delete(event.data.id);
      if ("prepared" in event.data) job.resolve(event.data.prepared);
      else
        job.reject(
          Object.assign(new Error(event.data.error.message), { name: event.data.error.name }),
        );
    });
    worker.addEventListener("error", failWorker);
    worker.addEventListener("messageerror", failWorker);
  }
  // The bytes are copied, not transferred: assetBySha keeps them for sorting and later parts.
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- a dedicated worker has no target origin.
  worker.postMessage(request);
  return new Promise((resolve, reject) => jobs.set(id, { request, resolve, reject }));
};

/**
 * The snapshot's manifest, a cached fetch for its part meshes, and `prepare`, which analyzes and
 * projects one part off the main thread. `unavailable` is true when the scene lease failed.
 */
export const useCadSnapshotAssets = (
  threadRef: ScopedThreadRef,
  /** Lets a draft thread, which has no server row yet, load its project's scene. */
  projectId: ProjectId,
  snapshotId: CadSnapshotId,
) => {
  const lease = useAtomValue(
    cadPanelEnvironment.scene({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, projectId, snapshotId },
    }),
  );
  const ticket = AsyncResult.isSuccess(lease) ? lease.value : null;
  const baseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const [manifest, setManifest] = useState<CadSnapshotManifest | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchFromScene = useMemo(() => {
    if (!ticket || !baseUrl) return null;
    return async (path: string) => {
      const response = await fetch(
        new URL(
          `api/cad-panel/${ticket.sceneId}${path}`,
          baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
        ),
        { credentials: "omit", headers: { "x-cad-panel-token": ticket.token } },
      );
      if (!response.ok) throw new Error("CAD scene unavailable");
      return response;
    };
  }, [ticket, baseUrl]);

  const fetchAsset = useMemo(() => {
    if (!fetchFromScene) return null;
    return (sha256: string) => {
      const cached = assetBySha.get(sha256);
      if (cached) return cached;
      const bytes = fetchFromScene(`/${sha256}`).then((response) => response.arrayBuffer());
      bytes.catch(() => assetBySha.delete(sha256));
      assetBySha.set(sha256, bytes);
      return bytes;
    };
  }, [fetchFromScene]);

  const prepare = useMemo(() => {
    if (!fetchAsset) return null;
    return (sha256: string) => {
      const cached = preparedBySha.get(sha256);
      if (cached) return cached;
      const work = fetchAsset(sha256).then(async (bytes) => {
        const result = await prepareOffThread(bytes, "drawing");
        if (!("part" in result)) throw new Error("Missing part analysis");
        return result;
      });
      work.catch(() => preparedBySha.delete(sha256));
      preparedBySha.set(sha256, work);
      return work;
    };
  }, [fetchAsset]);

  useEffect(() => {
    if (!fetchFromScene || manifest) return;
    let live = true;
    fetchFromScene("?delivery=meshopt-bin-v1")
      .then((response) => response.json())
      .then((json) => live && setManifest(decodeManifest(json)))
      .catch((cause: unknown) => live && setError(String(cause)));
    return () => {
      live = false;
    };
  }, [fetchFromScene, manifest]);

  return {
    manifest,
    error,
    setError,
    unavailable: AsyncResult.isFailure(lease),
    fetchAsset,
    prepare,
  };
};

// Measuring the frame does not prepare views or extract features. Even an oversized
// plate must reach the panel so it can report why the full export is unavailable.
const sizeByAsset = new WeakMap<ArrayBuffer, Promise<Vec3>>();
const measureAsset = (bytes: ArrayBuffer) => {
  const cached = sizeByAsset.get(bytes);
  if (cached) return cached;
  const size = prepareOffThread(bytes, "size").then((result) =>
    "size" in result ? result.size : result.part.frame.size,
  );
  size.catch(() => sizeByAsset.delete(bytes));
  sizeByAsset.set(bytes, size);
  return size;
};

/**
 * Where each candidate part goes in the shop (drawing, sheet cutting, printer), read from its
 * oriented mesh bounds, keyed by geometry key. Null until every candidate is routed, or when
 * `enabled` is false.
 */
export const useShopRoutes = (
  candidates: readonly DrawingSheetEntry[],
  fetchAsset: ((sha256: string) => Promise<ArrayBuffer>) | null,
  enabled: boolean,
  onError: (message: string) => void,
) => {
  const [routes, setRoutes] = useState<Record<string, ShopRoute> | null>(null);
  useEffect(() => {
    if (!enabled || !fetchAsset || candidates.length === 0) return;
    let live = true;
    Promise.all(
      candidates.map(async (candidate) => {
        const extents = await fetchAsset(candidate.sha256)
          .then(measureAsset)
          .catch((cause: unknown) => {
            throw new Error(`Could not measure ${candidate.name}: ${String(cause)}`);
          });
        // By part, not mesh: two parts can share a mesh and differ in material.
        return [candidate.geometryKey, shopRoute(candidate.material, extents)] as const;
      }),
    )
      .then((entries) => live && setRoutes(Object.fromEntries(entries)))
      .catch((cause: unknown) => live && onError(String(cause)));
    return () => {
      live = false;
    };
  }, [enabled, fetchAsset, candidates, onError]);
  if (!enabled) return null;
  return candidates.length === 0 ? NO_ROUTES : routes;
};

/**
 * Part instances per route among the candidates a group sorted, for "not drawn" and "not plates"
 * notes. Parts picked by name are kept whatever their route, so they are not counted.
 */
export const routeCounts = (
  candidates: readonly DrawingSheetEntry[],
  routes: Record<string, ShopRoute>,
) => {
  const count = (route: ShopRoute) =>
    candidates
      .filter((candidate) => !candidate.named && routes[candidate.geometryKey] === route)
      .reduce((sum, candidate) => sum + candidate.qty, 0);
  return { drawing: count("drawing"), cnc: count("cnc"), print: count("print") };
};
