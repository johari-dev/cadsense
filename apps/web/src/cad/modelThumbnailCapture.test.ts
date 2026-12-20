// How capturing a thumbnail without the CAD panel can fail, each covered below:
// 1. Nothing captures a missing thumbnail while no viewer is mounted (the reported bug).
// 2. CAD loads when the thumbnail exists, or when the server has not answered yet.
// 3. The capture reads geometry outside the scene lease, or renders the user's camera.
// 4. The panel and the background capture both render the same snapshot.
// 5. A capture that outlives its preview saves anyway, or leaves its worker running.
// 6. A saved thumbnail is captured again on a later render.
// 7. A low-memory device loads a model just for a thumbnail.
// 8. A model over the size budget takes a scene lease or loads geometry just for a thumbnail.
// 9. The capture downloads geometry outside the panel's delivery and asset cache, so opening the
//    panel afterwards downloads it all again.
// 10. When the optimized transfer fails partway, the delivery's fallback cannot render because the
//    worker pool closed its circuit on the failed attempt.
import {
  AssetCadThumbnailNotFoundError,
  CadSnapshotId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@cadsense/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../test/reactHookHarness";
import type { CadSceneRenderer } from "./CadSceneRenderer";
import type { CadAssetDeliveryOptions } from "./CadAssetDelivery";
import type { CadBrowserPoolOptions } from "./CadBrowserWorkers";
import type { CadRenderJob } from "./CadRendererPool";

const boundary = vi.hoisted(() => ({
  thumbnail: null as unknown,
  lease: null as unknown,
  scene: vi.fn((_request: unknown) => "scene"),
  save: vi.fn(),
  createPool: vi.fn(),
  // Stands in for the panel's delivery: geometry through `request`, then `load` renders with it.
  deliver: vi.fn(async (options: CadAssetDeliveryOptions) => {
    await options.load(async (hash) =>
      (await options.request(`transfer?asset=${hash}`, options.signal)).arrayBuffer(),
    );
  }),
}));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness: h } = await import("../test/reactHookHarness");
  return { ...actual, useEffect: h.useEffect };
});
vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "thumbnail"
      ? boundary.thumbnail
      : atom === "scene"
        ? boundary.lease
        : AsyncResult.initial(),
}));
vi.mock("../state/cadThumbnails", () => ({
  cadThumbnailUrl: () => "thumbnail",
  cadThumbnailEnvironment: { save: "save" },
}));
vi.mock("../state/cadPanel", () => ({ cadPanelEnvironment: { scene: boundary.scene } }));
vi.mock("../state/session", async () => {
  const Option = await import("effect/Option");
  return { usePreparedConnection: () => Option.some({ httpBaseUrl: "http://server/" }) };
});
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => boundary.save }));
vi.mock("./CadBrowserWorkers", () => ({ createCadBrowserPool: boundary.createPool }));
vi.mock("./CadAssetDelivery", () => ({ loadCadAssetDelivery: boundary.deliver }));
vi.mock("./CadAppearance", () => ({
  readCadAppearance: () => ({ background: 0x212121, dark: true }),
}));
vi.mock("./modelThumbnails", async (original) => ({
  ...(await original<typeof import("./modelThumbnails")>()),
  overviewThumbnail: async () => "data:image/webp;base64,AAAA",
}));

import {
  BACKGROUND_CAPTURE_MAX_ASSET_BYTES,
  useCapturedModelThumbnail,
} from "./modelThumbnailCapture";
import { saveModelThumbnail } from "./modelThumbnails";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("draft-thread");
const projectId = ProjectId.make("project");
const ticket = {
  sceneId: "00000000-0000-4000-8000-0000000000a1",
  token: "00000000-0000-4000-8000-0000000000a2",
};
const missing = (snapshotId: CadSnapshotId) =>
  AsyncResult.failure(
    Cause.fail(
      new AssetCadThumbnailNotFoundError({ resource: { _tag: "cad-thumbnail", snapshotId } }),
    ),
  );
const manifestOf = (snapshotId: CadSnapshotId) => ({
  schemaVersion: 1,
  snapshotId,
  rootId: "1".repeat(64),
  projectId,
  createdAt: "2026-09-05T00:00:00Z",
  root: {
    host: "https://cad.onshape.com",
    documentId: "1".repeat(24),
    elementId: "2".repeat(24),
    kind: "part-studio",
    originalRevision: { kind: "m", id: "3".repeat(24) },
    microversionId: "3".repeat(24),
    configuration: "default",
    tessellationProfile: "test",
  },
  nodes: [],
  parts: [],
  assets: [],
  dependencies: [],
});

/**
 * A home preview of `snapshotId`, whose geometry is `assetBytes` long, with no CAD panel open, and
 * the worker pool it would use.
 */
const preview = (snapshotId: CadSnapshotId, assetBytes = 1_000_000) => {
  const requests: Array<{ url: string; token: string | null }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      requests.push({
        url: String(url),
        token: new Headers(init.headers).get("x-cad-panel-token"),
      });
      return String(url).includes("?")
        ? Response.json(manifestOf(snapshotId))
        : new Response(new Uint8Array([1, 2, 3]));
    }),
  );
  const jobs: CadRenderJob[] = [];
  const dispose = vi.fn();
  let finish = () => {};
  const rendered = new Promise<void>((resolve) => {
    finish = resolve;
  });
  boundary.createPool.mockImplementation((options: CadBrowserPoolOptions) => ({
    dispose,
    capture: async (job: CadRenderJob, signal: AbortSignal) => {
      jobs.push(job);
      await options.readAsset(job.state.snapshotId, "a".repeat(64), signal);
      await rendered;
      if (signal.aborted) throw new Error("superseded");
      return { png: new Blob() };
    },
  }));
  boundary.save.mockResolvedValue({ _tag: "Success" });
  const render = () => {
    hooks.beginRender();
    return useCapturedModelThumbnail({
      environmentId,
      threadId,
      projectId,
      snapshot: { snapshotId, assetBytes },
    });
  };
  return { requests, jobs, dispose, finish, render };
};

afterEach(() => {
  hooks.reset();
  boundary.thumbnail = null;
  boundary.lease = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("captures and saves a missing thumbnail in the background, with no viewer mounted", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000011");
  const home = preview(snapshotId);
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  expect(home.render()).toBeNull();
  home.finish();
  await vi.waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));

  expect(boundary.scene).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, projectId, snapshotId },
  });
  // Every read goes through the scene lease: the manifest first, then geometry through delivery.
  expect(home.requests).toEqual([
    {
      url: `http://server/api/cad-panel/${ticket.sceneId}?delivery=meshopt-bin-v1`,
      token: ticket.token,
    },
    {
      url: `http://server/api/cad-panel/${ticket.sceneId}/transfer?asset=${"a".repeat(64)}`,
      token: ticket.token,
    },
  ]);
  // The fitted isometric overview of every part, not a camera the user left behind.
  expect(home.jobs).toHaveLength(1);
  expect(home.jobs[0]!.state).toEqual({
    rootId: "1".repeat(64),
    snapshotId,
    revision: 0,
    camera: { kind: "preset", preset: "isometric", fit: [] },
    visibility: {},
    isolatedOccurrenceIds: [],
    explosion: 0,
  });
  expect(boundary.save).toHaveBeenCalledWith({
    environmentId,
    input: { snapshotId, image: "data:image/webp;base64,AAAA" },
  });
  await vi.waitFor(() => expect(home.dispose).toHaveBeenCalledTimes(1));

  // A later lease for the same snapshot does not capture again.
  boundary.lease = AsyncResult.success({ ...ticket });
  home.render();
  await Promise.resolve();
  expect(boundary.createPool).toHaveBeenCalledTimes(1);
});

it("loads no CAD while the thumbnail exists or the server has not answered", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000012");
  const home = preview(snapshotId);
  boundary.lease = AsyncResult.success(ticket);
  for (const answer of [
    AsyncResult.initial(),
    AsyncResult.success({ relativeUrl: "/api/assets/t/x", expiresAt: 1 }),
  ]) {
    boundary.thumbnail = answer;
    home.render();
  }
  await Promise.resolve();

  expect(boundary.scene).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(boundary.createPool).not.toHaveBeenCalled();
});

it("leaves the capture to the CAD panel while the panel is already capturing it", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000013");
  const home = preview(snapshotId);
  // The panel's capture waits two frames for its layout; hold it there.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  void saveModelThumbnail(environmentId, snapshotId, {} as CadSceneRenderer, boundary.save);
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  home.render();
  await Promise.resolve();

  expect(fetch).not.toHaveBeenCalled();
  expect(boundary.createPool).not.toHaveBeenCalled();
});

it("stops the worker and saves nothing once the preview goes away mid-capture", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000014");
  const home = preview(snapshotId);
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  home.render();
  await vi.waitFor(() => expect(home.jobs).toHaveLength(1));
  hooks.reset();
  home.finish();

  await vi.waitFor(() => expect(home.dispose).toHaveBeenCalledTimes(1));
  expect(boundary.save).not.toHaveBeenCalled();
});

it("loads no CAD for a thumbnail on a low-memory device", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000015");
  const home = preview(snapshotId);
  vi.stubGlobal("navigator", { deviceMemory: 2 });
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  home.render();
  await Promise.resolve();

  expect(boundary.scene).not.toHaveBeenCalled();
  expect(boundary.createPool).not.toHaveBeenCalled();
});

it("loads nothing for a model over the background-capture budget", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000016");
  const home = preview(snapshotId, BACKGROUND_CAPTURE_MAX_ASSET_BYTES + 1);
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  expect(home.render()).toBeNull();
  await Promise.resolve();

  expect(boundary.scene).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(boundary.createPool).not.toHaveBeenCalled();
});

it("loads geometry through the panel's delivery, keyed like the panel's asset cache", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000017");
  const home = preview(snapshotId, BACKGROUND_CAPTURE_MAX_ASSET_BYTES);
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  home.render();
  home.finish();
  await vi.waitFor(() => expect(boundary.save).toHaveBeenCalledTimes(1));

  // The CAD panel loads with this namespace, so it reads these assets from the browser's cache.
  expect(boundary.deliver).toHaveBeenCalledTimes(1);
  expect(boundary.deliver.mock.calls[0]![0]).toMatchObject({
    assets: [],
    namespace: { baseUrl: "http://server/", environmentId, snapshotId },
  });
});

it("renders from the delivery's fallback after the optimized transfer fails", async () => {
  const snapshotId = CadSnapshotId.make("00000000-0000-4000-8000-000000000018");
  const home = preview(snapshotId);
  // The real pool, which retries a failed capture once and then refuses that run.
  const { createCadRendererPool } =
    await vi.importActual<typeof import("./CadRendererPool")>("./CadRendererPool");
  boundary.createPool.mockImplementation((options: CadBrowserPoolOptions) =>
    createCadRendererPool({
      isCurrent: options.isCurrent,
      createWorker: async () => ({
        mode: "offscreen",
        dispose: () => {},
        capture: async (job) => {
          const signal = new AbortController().signal;
          await options.readAsset(job.state.snapshotId, "a".repeat(64), signal);
          return {
            jobId: job.jobId,
            snapshotId: job.state.snapshotId,
            revision: job.state.revision,
            pose: {
              position: [1, 1, 1],
              target: [0, 0, 0],
              up: [0, 0, 1],
              projection: "perspective",
              zoom: 1,
            },
            png: new Blob(),
          };
        },
      }),
    }),
  );
  // Like `loadCadAssetDelivery`: a transfer that breaks, then the original GLB bundle.
  boundary.deliver.mockImplementationOnce(async (options) => {
    await options
      .load(() => Promise.reject(new Error("CAD transfer asset order mismatch")))
      .catch(() => {});
    await options.load(async () => new ArrayBuffer(3));
  });
  boundary.thumbnail = missing(snapshotId);
  boundary.lease = AsyncResult.success(ticket);

  home.render();

  await vi.waitFor(() =>
    expect(boundary.save).toHaveBeenCalledWith({
      environmentId,
      input: { snapshotId, image: "data:image/webp;base64,AAAA" },
    }),
  );
});
