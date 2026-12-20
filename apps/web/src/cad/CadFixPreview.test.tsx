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
const asset = vi.hoisted(() => ({
  state: { _tag: "Success", url: "https://cadsense.test/fix.glb" } as
    | { _tag: "Success"; url: string }
    | { _tag: "Loading" }
    | { _tag: "Failure" },
}));
vi.mock("../assets/assetUrls", () => ({ useAssetUrlState: () => asset.state }));
const glb = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock("three/addons/loaders/GLTFLoader.js", () => ({
  GLTFLoader: class {
    parseAsync = glb.parse;
  },
}));

import { CadFixPreviewBanner } from "./CadCommentFix";
import { CadFixPreview, placeFixLabel } from "./CadFixPreview";

/**
 * The banner says what the viewport shows, so it must follow what the renderer was actually given.
 * Failure modes: it claims the fix is shown while its model is still loading, or after the model
 * failed to download or parse, or when the renderer is gone; a model that finishes loading after
 * the preview was closed is shown anyway, or never freed; the fix appears although the switch
 * was set to the model as it is while it loaded; a model whose address can't be made reads as
 * still loading, forever; the banner offers no way to end the preview; the label lands outside
 * the viewport when the change is near its edge.
 */
afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
  glb.parse.mockReset();
  asset.state = { _tag: "Success", url: "https://cadsense.test/fix.glb" };
});

function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}
const fakeRenderer = () => ({
  showFixPreview: vi.fn((): readonly { letter: string; label: string }[] => []),
  setFixPreviewShown: vi.fn(),
  fixPreviewAnchor: vi.fn(() => null),
  fixPreviewPickAnchors: vi.fn(() => []),
  subscribeFrames: vi.fn(() => () => {}),
});
const onHide = vi.fn();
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
      onHide,
      everyPart: false,
    });
  };
  const banner = () => elements(render()).find((element) => element.type === CadFixPreviewBanner);
  /** What the banner is told the viewport shows. */
  const state = () => banner()?.props.state;
  /** The letters of the pick badges drawn over the viewport. */
  const badges = () =>
    elements(render()).flatMap((element) => {
      const letter = element.props["data-cad-fix-pick"];
      return typeof letter === "string" ? [letter] : [];
    });
  return { ref, state, banner, badges };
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

it("says the preview failed when the model's address can't be made, and can still be closed", async () => {
  const renderer = fakeRenderer();
  asset.state = { _tag: "Loading" };
  const preview = mount(renderer);
  expect(preview.state()).toBe("loading");
  asset.state = { _tag: "Failure" };
  expect(preview.state()).toBe("failed");
  await settle();
  expect(preview.state()).toBe("failed");
  expect(renderer.showFixPreview).not.toHaveBeenCalled();
  // The banner's own control ends the preview.
  expect(preview.banner()?.props.onHide).toBe(onHide);
});

it("keeps the change's label inside the viewport", () => {
  const label = { width: 60, height: 22 };
  const viewport = { width: 600, height: 400 };
  // Room above: centered over the change, clear of it.
  expect(placeFixLabel({ x: 300, y: 200 }, label, viewport)).toEqual({
    left: 270,
    top: 134,
    below: false,
    leaderX: 30,
  });
  // Near the top edge it would sit above the viewport: it goes below the change instead.
  const top = placeFixLabel({ x: 300, y: 20 }, label, viewport)!;
  expect(top).toMatchObject({ top: 64, below: true });
  // Near a side it stays inside, and its leader still meets the change.
  const left = placeFixLabel({ x: 10, y: 200 }, label, viewport)!;
  expect(left).toMatchObject({ left: 4, leaderX: 6 });
  const right = placeFixLabel({ x: 595, y: 200 }, label, viewport)!;
  expect(right.left + label.width).toBeLessThanOrEqual(viewport.width);
  expect(right.left + right.leaderX).toBe(595);
  // A change outside the viewport gets no label.
  expect(placeFixLabel({ x: 300, y: -5 }, label, viewport)).toBeNull();
  expect(placeFixLabel({ x: 700, y: 200 }, label, viewport)).toBeNull();
});

it("keeps the change's label clear of the open comments card", () => {
  const label = { width: 60, height: 22 };
  const viewport = { width: 600, height: 400 };
  // The card covers the top right down to y 150 (a short window): above the change at y 190 the
  // label would sit under it (134 to 156), so it goes below the change.
  const card = { left: 280, top: 12, right: 588, bottom: 150 };
  expect(placeFixLabel({ x: 300, y: 190 }, label, viewport, card)).toMatchObject({
    top: 234,
    below: true,
  });
  // Clear of the card, it stays above.
  expect(placeFixLabel({ x: 100, y: 190 }, label, viewport, card)).toMatchObject({ below: false });
  // Covered both ways: no label rather than one under the card.
  const tall = { left: 280, top: 12, right: 588, bottom: 390 };
  expect(placeFixLabel({ x: 300, y: 190 }, label, viewport, tall)).toBeNull();
});

/**
 * What to select in Onshape, badged on the model as it is. Failure modes: badges before the
 * renderer has the model, or for a fix without picks; the banner not told there are picks, so it
 * never names the teal; badges kept after a new option starts loading.
 */
it("badges each pick once the renderer has the model, and tells the banner", async () => {
  respond(true);
  glb.parse.mockResolvedValue({ scene: new Group() });
  const renderer = fakeRenderer();
  renderer.showFixPreview.mockReturnValue([
    { letter: "a", label: "Faces to move" },
    { letter: "b", label: "Direction" },
  ]);
  const preview = mount(renderer, false);
  expect(preview.badges()).toEqual([]);
  expect(preview.banner()?.props.picks).toBe(false);
  await settle();
  expect(preview.state()).toBe("shown");
  expect(preview.badges()).toEqual(["a", "b"]);
  expect(preview.banner()?.props.picks).toBe(true);
  hooks.reset();

  glb.parse.mockResolvedValue({ scene: new Group() });
  const none = mount(fakeRenderer(), false);
  expect(none.state()).toBe("loading");
  await settle();
  expect(none.state()).toBe("shown");
  expect(none.badges()).toEqual([]);
  expect(none.banner()?.props.picks).toBe(false);
});

it("sits a pick's badge closer to its point than the change's label", () => {
  const badge = { width: 16, height: 16 };
  const viewport = { width: 600, height: 400 };
  expect(placeFixLabel({ x: 300, y: 200 }, badge, viewport, null, 22)).toEqual({
    left: 292,
    top: 162,
    below: false,
    leaderX: 8,
  });
});
