// How capturing a thumbnail without the CAD panel can fail, each covered below:
// 1. Nothing captures a missing thumbnail while no viewer is mounted (the reported bug).
// 2. CAD loads when the thumbnail exists, or when the server has not answered yet.
// 3. The capture reads geometry outside the scene lease, or renders the user's camera.
// 4. The panel and the background capture both render the same snapshot.
// 5. A capture that outlives its preview saves anyway, or leaves its worker running.
// 6. A saved thumbnail is captured again on a later render.
// 7. A low-memory device loads a model just for a thumbnail.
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
import type { CadBrowserPoolOptions } from "./CadBrowserWorkers";
import type { CadRenderJob } from "./CadRendererPool";

const boundary = vi.hoisted(() => ({
  thumbnail: null as unknown,
  lease: null as unknown,
  scene: vi.fn((_request: unknown) => "scene"),
  save: vi.fn(),
  createPool: vi.fn(),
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
vi.mock("./CadAppearance", () => ({
  readCadAppearance: () => ({ background: 0x212121, dark: true }),
}));
vi.mock("./modelThumbnails", async (original) => ({
  ...(await original<typeof import("./modelThumbnails")>()),
  overviewThumbnail: async () => "data:image/webp;base64,AAAA",
}));

import { useCapturedModelThumbnail } from "./modelThumbnailCapture";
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

/** A home preview of `snapshotId` with no CAD panel open, and the worker pool it would use. */
const preview = (snapshotId: CadSnapshotId) => {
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
    return useCapturedModelThumbnail({ environmentId, threadId, projectId, snapshotId });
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
  // Every read goes through the scene lease: the manifest first, then geometry by hash.
  expect(home.requests).toEqual([
    {
      url: `http://server/api/cad-panel/${ticket.sceneId}?delivery=meshopt-bin-v1`,
      token: ticket.token,
    },
    { url: `http://server/api/cad-panel/${ticket.sceneId}/${"a".repeat(64)}`, token: ticket.token },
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
