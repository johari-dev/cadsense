import { EnvironmentId } from "@cadsense/contracts";
import { isValidElement, type ReactNode } from "react";
import { Group } from "three";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../test/reactHookHarness";
import type { CadSceneRenderer } from "./CadSceneRenderer";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness: h } = await import("../test/reactHookHarness");
  return { ...actual, useRef: h.useRef, useState: h.useState, useEffect: h.useEffect };
});
vi.mock("react/compiler-runtime", () => ({ c: hooks.useMemoCache }));
vi.mock("../assets/assetUrls", () => ({ useAssetUrl: () => "https://cadsense.test/fix.glb" }));
const glb = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock("three/addons/loaders/GLTFLoader.js", () => ({
  GLTFLoader: class {
    parseAsync = glb.parse;
  },
}));

import { CadFixPreviewBanner } from "./CadCommentFix";
import { CadFixPreview } from "./CadFixPreview";

/**
 * The banner says what the viewport shows, so it must follow what the renderer was actually given.
 * Failure modes: it claims the fix is shown while its model is still loading, or after the model
 * failed to download or parse, or when the renderer is gone; a model that finishes loading after
 * the preview was closed is shown anyway, or never freed; the fix appears although the switch
 * was set to the model as it is while it loaded.
 */
afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
  glb.parse.mockReset();
});

function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
const fakeRenderer = () => ({
  showFixPreview: vi.fn(),
  setFixPreviewShown: vi.fn(),
  fixPreviewAnchor: vi.fn(() => null),
  subscribeFrames: vi.fn(() => () => {}),
});
const mount = (renderer: ReturnType<typeof fakeRenderer> | null, shown = true) => {
  const ref = { current: renderer as unknown as CadSceneRenderer | null };
  const render = () => {
    hooks.beginRender();
    return CadFixPreview({
      renderer: ref,
      environmentId: EnvironmentId.make("environment"),
      model: "thread-model",
      title: "Slide the hole",
      showing: shown ? "fix" : "current",
      onShow: () => {},
      label: "7.7 mm",
    });
  };
  /** What the banner is told the viewport shows. */
  const state = () =>
    elements(render()).find((element) => element.type === CadFixPreviewBanner)?.props.state;
  return { ref, state };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const respond = (ok: boolean) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok, arrayBuffer: async () => new ArrayBuffer(0) })),
  );

it("says the fix is shown only once the renderer has it", async () => {
  respond(true);
  const model = new Group();
  glb.parse.mockResolvedValue({ scene: model });
  const renderer = fakeRenderer();
  const preview = mount(renderer, false);
  expect(preview.state()).toBe("loading");
  expect(renderer.showFixPreview).not.toHaveBeenCalled();
  await settle();
  expect(renderer.showFixPreview).toHaveBeenCalledWith(model);
  // The switch as it stood when the model arrived.
  expect(renderer.setFixPreviewShown).toHaveBeenLastCalledWith(false);
  expect(preview.state()).toBe("shown");
});

it.each([
  ["the download fails", () => respond(false)],
  [
    "the model doesn't parse",
    () => {
      respond(true);
      glb.parse.mockRejectedValue(new Error("bad glb"));
    },
  ],
])("says the preview failed when %s, and shows nothing", async (_name, arrange) => {
  arrange();
  const renderer = fakeRenderer();
  const preview = mount(renderer);
  expect(preview.state()).toBe("loading");
  await settle();
  expect(preview.state()).toBe("failed");
  expect(renderer.showFixPreview).not.toHaveBeenCalled();
});

it("says the preview failed when the renderer is gone or refuses the model", async () => {
  respond(true);
  glb.parse.mockResolvedValue({ scene: new Group() });
  const gone = mount(null);
  expect(gone.state()).toBe("loading");
  await settle();
  expect(gone.state()).toBe("failed");
  hooks.reset();

  glb.parse.mockResolvedValue({ scene: new Group() });
  const lost = fakeRenderer();
  lost.showFixPreview.mockImplementation(() => {
    throw new Error("renderer-unavailable");
  });
  const refused = mount(lost);
  expect(refused.state()).toBe("loading");
  await settle();
  expect(refused.state()).toBe("failed");
});

it("never shows a model that finished loading after the preview closed", async () => {
  respond(true);
  glb.parse.mockResolvedValue({ scene: new Group() });
  const renderer = fakeRenderer();
  const preview = mount(renderer);
  expect(preview.state()).toBe("loading");
  // Closing the preview runs the effects' cleanups: the model on screen is cleared.
  hooks.reset();
  expect(renderer.showFixPreview).toHaveBeenCalledWith(null);
  renderer.showFixPreview.mockClear();
  await settle();
  expect(renderer.showFixPreview).not.toHaveBeenCalled();
});
