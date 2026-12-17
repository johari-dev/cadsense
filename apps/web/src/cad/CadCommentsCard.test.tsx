import {
  EnvironmentId,
  ThreadId,
  type CadComment,
  type CadSnapshotManifest,
} from "@cadsense/contracts";
import { cadCommentModelDescriptor } from "@cadsense/shared/cadCommentIdentity";
import { isValidElement, type ReactNode, type RefObject } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../test/reactHookHarness";
import type { CadSceneRenderer } from "./CadSceneRenderer";

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { reactHookHarness: h } = await import("../test/reactHookHarness");
  return {
    ...actual,
    useRef: h.useRef,
    useState: h.useState,
    useMemo: h.useMemo,
    useEffect: h.useEffect,
  };
});
vi.mock("react/compiler-runtime", () => ({ c: hooks.useMemoCache }));
vi.mock("../state/cadPanel", () => ({ cadPanelEnvironment: { review: "review" } }));
const commands = vi.hoisted(() => ({ review: vi.fn() }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => commands.review }));
const chat = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  navigate: vi.fn(),
  seedPrompt: vi.fn(),
  composer: { readSnapshot: vi.fn(), focusAt: vi.fn(), focusAtEnd: vi.fn() },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => chat.navigate,
  useParams: ({ select }: { select: (params: Record<string, string>) => unknown }) =>
    select(chat.params),
}));
vi.mock("../composerDraftStore", () => ({
  useComposerDraftStore: { getState: () => ({ seedPrompt: chat.seedPrompt }) },
}));
vi.mock("../composerHandleContext", () => ({
  useComposerHandleContext: () => ({ current: chat.composer }),
}));

import {
  CadCommentsCard,
  CadSeverityIcon,
  CadSeverityLabel,
  SeverityBadge,
} from "./CadCommentsCard";
import { CommentBadge } from "./CadCommentBadge";

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
  commands.review.mockReset();
  chat.params = {};
  chat.navigate.mockReset();
  chat.seedPrompt.mockReset();
  chat.composer.readSnapshot.mockReset();
  chat.composer.focusAt.mockReset();
  chat.composer.focusAtEnd.mockReset();
});

function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

it.each(["Success", "Failure"] as const)(
  "guards duplicate reviews and restores controls after %s",
  async (outcome) => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    let complete!: (value: { _tag: "Success" | "Failure" }) => void;
    commands.review.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const comment = {
      id: "review-comment",
      number: 1,
      state: "open",
      snapshotId: "snapshot",
      modelDescriptor: "model",
      title: "Battery location",
      body: "Battery",
      targets: [{ kind: "part", occurrenceId: "battery", label: "Battery" }],
    } as unknown as CadComment;
    const props = {
      threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
      comments: [comment],
      captureViews: {},
      manifest: null,
      displayedSnapshotId: "snapshot",
      renderer: { current: null },
      open: true,
      setOpen() {},
      selection: { id: comment.id, target: 0, request: 1 },
      clearSelection: vi.fn(),
      choose() {},
      historical: true,
      back() {},
    };
    const render = () => {
      hooks.beginRender();
      return CadCommentsCard(props);
    };
    // Resolve and Dismiss are icon actions, found by their accessible label.
    const actions = (tree: ReactNode) =>
      elements(tree).filter(
        (element) =>
          typeof element.props.onClick === "function" &&
          (element.props.label === "Resolve" || element.props.label === "Dismiss"),
      );
    const buttons = actions(render());
    expect(buttons).toHaveLength(2);
    (buttons[0]!.props.onClick as () => void)();
    (buttons[0]!.props.onClick as () => void)();
    expect(commands.review).toHaveBeenCalledTimes(1);
    expect(actions(render()).every((button) => button.props.disabled === true)).toBe(true);
    complete({ _tag: outcome });
    await Promise.resolve();
    expect(props.clearSelection).toHaveBeenCalledTimes(outcome === "Success" ? 1 : 0);
    expect(actions(render()).every((button) => !button.props.disabled)).toBe(true);
  },
);

const REASON_PLACEHOLDER = "Why? (optional, becomes a review learning)";
it("asks for a dismiss reason, sends it trimmed once, and cancels on Escape", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  commands.review.mockResolvedValue({ _tag: "Success" });
  const comment = {
    id: "dismiss-comment",
    number: 2,
    state: "open",
    version: 0,
    snapshotId: "snapshot",
    modelDescriptor: "model",
    title: "Vent hole",
    body: "Open hole",
    targets: [{ kind: "part", occurrenceId: "plate", label: "Plate" }],
  } as unknown as CadComment;
  const props = {
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment],
    captureViews: {},
    manifest: null,
    displayedSnapshotId: "snapshot",
    renderer: { current: null },
    open: true,
    setOpen() {},
    selection: { id: comment.id, target: 0, request: 1 },
    clearSelection: vi.fn(),
    choose() {},
    historical: true,
    back() {},
  };
  const render = (current = props) => {
    hooks.beginRender();
    return CadCommentsCard(current);
  };
  const byLabel = (tree: ReactNode, label: string) =>
    elements(tree).find((element) => element.props.label === label);
  const reasonInput = (tree: ReactNode) =>
    elements(tree).find((element) => element.props.placeholder === REASON_PLACEHOLDER);
  expect(reasonInput(render())).toBeUndefined();
  (byLabel(render(), "Dismiss")!.props.onClick as () => void)();
  expect(commands.review).not.toHaveBeenCalled();
  const input = reasonInput(render())!;
  (input.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: "  Vent holes are intentional  " },
  });
  const form = elements(render()).find((element) => typeof element.props.onSubmit === "function")!;
  const submit = form.props.onSubmit as (event: { preventDefault: () => void }) => void;
  submit({ preventDefault: vi.fn() });
  submit({ preventDefault: vi.fn() });
  expect(commands.review).toHaveBeenCalledTimes(1);
  expect(commands.review.mock.calls[0]![0]).toMatchObject({
    environmentId: "test",
    input: { commentId: comment.id, state: "dismissed", reason: "Vent holes are intentional" },
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(props.clearSelection).toHaveBeenCalledWith(comment.id);
  expect(reasonInput(render())).toBeUndefined();
  // Escape closes the input without reviewing; an empty reason is simply omitted.
  (byLabel(render(), "Dismiss")!.props.onClick as () => void)();
  (reasonInput(render())!.props.onKeyDown as (event: unknown) => void)({
    key: "Escape",
    preventDefault: vi.fn(),
  });
  expect(reasonInput(render())).toBeUndefined();
  expect(commands.review).toHaveBeenCalledTimes(1);
  // A dismissed finding shows the reason that was kept with it.
  const dismissed: CadComment = {
    ...comment,
    state: "dismissed",
    reviewReason: "Intentional vent",
  };
  expect(
    elements(render({ ...props, comments: [dismissed] })).some(
      (element) =>
        Array.isArray(element.props.children) &&
        element.props.children.join("") === "Dismissed: Intentional vent",
    ),
  ).toBe(true);
});

it("updates comment markers after scene changes without repeating idle projections", async () => {
  const manifest = {
    rootId: "root",
    root: {},
    nodes: [],
    parts: [],
    assets: [],
    dependencies: [],
  } as unknown as CadSnapshotManifest;
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++sequence, callback);
    return sequence;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const tick = () => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback(0));
  };
  const listeners = new Set<() => void>();
  const project = vi.fn(() => ({ x: 10, y: 20, visible: true }));
  const graphics = {
    commentProjection: project,
    endCommentReview() {},
    subscribeFrames(callback: () => void) {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  } as unknown as CadSceneRenderer;
  const comment = {
    id: "comment",
    number: 1,
    state: "open",
    snapshotId: "snapshot",
    modelDescriptor: cadCommentModelDescriptor(manifest),
    targets: [{ kind: "part", occurrenceId: "part", label: "Part" }],
  } as unknown as CadComment;
  const marker = { dataset: { comment: comment.id, target: "0" }, style: {} };
  const props = {
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment],
    captureViews: {},
    manifest,
    displayedSnapshotId: "snapshot",
    renderer: { current: graphics },
    open: false,
    setOpen() {},
    selection: null,
    clearSelection() {},
    choose() {},
    historical: false,
    back() {},
  };
  hooks.beginRender();
  const tree = CadCommentsCard(props);
  const attach = (node: ReactNode): void => {
    if (Array.isArray(node)) {
      node.forEach(attach);
      return;
    }
    if (
      !isValidElement<{ ref?: RefObject<unknown>; children?: ReactNode; className?: string }>(node)
    )
      return;
    if (node.props.className === "absolute inset-0 overflow-hidden" && node.props.ref)
      node.props.ref.current = { querySelectorAll: () => [marker] };
    attach(node.props.children);
  };
  attach(tree);
  for (let i = 0; i < 60; i++) tick();
  expect(project).toHaveBeenCalledTimes(1);
  // Multiple renders in one browser frame coalesce into one marker update, applied before the
  // frame paints (a microtask, not the next animation frame).
  for (let i = 0; i < 3; i++) for (const listener of listeners) listener();
  expect(project).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(project).toHaveBeenCalledTimes(2);
  tick();
  expect(project).toHaveBeenCalledTimes(2);
  hooks.beginRender();
  attach(CadCommentsCard({ ...props, comments: [{ ...comment, state: "resolved" }] }));
  tick();
  expect(project).toHaveBeenCalledTimes(2);
  hooks.beginRender();
  const loadingTree = CadCommentsCard({ ...props, manifest: null });
  attach(loadingTree);
  expect(
    elements(loadingTree).some((element) => element.props["data-comment"] === comment.id),
  ).toBe(false);
  tick();
  expect(project).toHaveBeenCalledTimes(2);
  hooks.reset();
  expect(frames.size).toBe(0);
  expect(listeners.size).toBe(0);
});

it("seeds the active thread's composer at its cursor for a point finding", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  chat.params = { environmentId: "test", threadId: "thread" };
  chat.composer.readSnapshot.mockReturnValue({ value: "why is", cursor: 3, expandedCursor: 3 });
  chat.seedPrompt.mockReturnValue(42);
  const comment = {
    id: "point-comment",
    number: 7,
    state: "open",
    snapshotId: "snapshot",
    modelDescriptor: "model",
    title: "Missing screw",
    body: "No screw in the rim hole.",
    targets: [
      { kind: "point", occurrenceId: "rim", label: "Rim hole A" },
      { kind: "point", occurrenceId: "rim", label: "Rim hole B" },
    ],
  } as unknown as CadComment;
  const setOpen = vi.fn();
  hooks.beginRender();
  const tree = CadCommentsCard({
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment],
    captureViews: {},
    manifest: null,
    displayedSnapshotId: "snapshot",
    renderer: { current: null },
    open: true,
    setOpen,
    selection: { id: comment.id, target: 1, request: 1 },
    clearSelection() {},
    choose() {},
    historical: true,
    back() {},
  });
  const discuss = elements(tree).find((element) => element.props.label === "Discuss");
  (discuss!.props.onClick as () => void)();
  expect(chat.seedPrompt).toHaveBeenCalledWith(
    { environmentId: "test", threadId: "thread" },
    'About CAD comment #7 "Missing screw" (Rim hole A): ',
    3,
  );
  expect(chat.navigate).not.toHaveBeenCalled();
  expect(setOpen).not.toHaveBeenCalled();
  frames.forEach((callback) => callback(0));
  expect(chat.composer.focusAt).toHaveBeenCalledWith(42);
});

it("opens the finding's thread from the floating card for a whole-part finding", () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  chat.params = { environmentId: "test", threadId: "other-thread" };
  chat.seedPrompt.mockReturnValue(null);
  const comment = {
    id: "part-comment",
    number: 2,
    state: "resolved",
    snapshotId: "snapshot",
    modelDescriptor: "model",
    title: "Battery location",
    body: "Battery",
    targets: [
      { kind: "part", occurrenceId: "battery", label: "Battery", preciseLocationLimitation: "x" },
    ],
  } as unknown as CadComment;
  const setOpen = vi.fn();
  hooks.beginRender();
  const tree = CadCommentsCard({
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment],
    captureViews: {},
    manifest: null,
    displayedSnapshotId: "snapshot",
    renderer: { current: null },
    open: true,
    setOpen,
    selection: { id: comment.id, target: 0, request: 1 },
    clearSelection() {},
    choose() {},
    historical: true,
    back() {},
    floating: true,
  });
  const discuss = elements(tree).find((element) => element.props.label === "Discuss");
  (discuss!.props.onClick as () => void)();
  expect(chat.composer.readSnapshot).not.toHaveBeenCalled();
  expect(chat.seedPrompt).toHaveBeenCalledWith(
    { environmentId: "test", threadId: "thread" },
    'About CAD comment #2 "Battery location" (Battery): ',
    null,
  );
  expect(chat.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "test", threadId: "thread" },
  });
  expect(setOpen).toHaveBeenCalledWith(false);
  expect(chat.composer.focusAt).not.toHaveBeenCalled();
});

it("lists open findings by number and carries severity in each badge", () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const comment = (number: number, severity: CadComment["severity"], state = "open") =>
    ({
      id: `c${number}`,
      number,
      state,
      severity,
      category: severity === null ? null : "access",
      snapshotId: "snapshot",
      modelDescriptor: "model",
      title: `Finding ${number}`,
      body: "Body",
      targets: [{ kind: "part", occurrenceId: "part", label: "Part" }],
    }) as unknown as CadComment;
  const comments = [
    comment(1, "nit"),
    comment(2, "blocker"),
    comment(3, null),
    comment(4, "concern"),
    comment(5, "blocker"),
    comment(6, "blocker", "resolved"),
  ];
  const props = {
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments,
    captureViews: {},
    manifest: null,
    displayedSnapshotId: "snapshot",
    renderer: { current: null },
    open: true,
    setOpen() {},
    selection: { id: "c2", target: 0, request: 1 },
    clearSelection() {},
    choose() {},
    historical: false,
    back() {},
  };
  hooks.beginRender();
  const tree = CadCommentsCard(props);
  const listed = elements(tree).filter((element) => element.type === "article");
  // Numbers are the IDs the agent cites in chat, so the list keeps them in order.
  expect(listed.map((element) => element.key)).toEqual(["c1", "c2", "c3", "c4", "c5"]);
  // Each listed finding's badge is filled with its severity color and names it for tooltips
  // and screen readers; one without a severity shows a plain badge.
  const badges = elements(tree)
    .filter((element) => element.type === SeverityBadge)
    .map((element) => SeverityBadge({ comment: element.props.comment as CadComment }));
  const badgeParts = badges.flatMap((badge) => [
    ...elements(badge),
    ...elements(badge).flatMap((element) => elements(element.props.render as ReactNode)),
  ]);
  const fills = badgeParts
    .filter((element) => element.type === CommentBadge)
    .map(
      (element) =>
        elements(CommentBadge(element.props as Parameters<typeof CommentBadge>[0]))[0]!.props
          .className,
    );
  expect(fills).toEqual([
    expect.stringContaining("bg-[#262626]"),
    expect.stringContaining("bg-red-300"),
    expect.stringContaining("bg-amber-200"),
    expect.stringContaining("bg-amber-200"),
    expect.stringContaining("bg-red-300"),
  ]);
  const severities = badgeParts
    .map((element) => element.props["data-severity"])
    .filter((severity) => severity !== undefined);
  expect(severities).toEqual(["nit", "blocker", "concern", "blocker"]);
  expect(CadSeverityIcon({ severity: null, category: null })).toBeNull();
  expect(CadSeverityLabel({ severity: "blocker" })?.props.className).toContain("text-foreground");
  expect(CadSeverityLabel({ severity: "nit" })?.props.className).toContain(
    "text-muted-foreground/60",
  );
  expect(CadSeverityLabel({ severity: null })).toBeNull();
  hooks.reset();
  hooks.beginRender();
  const closed = elements(CadCommentsCard({ ...props, open: false, selection: null }));
  // The collapsed toggle is the tooltip trigger's rendered button.
  const toggle = closed
    .flatMap((element) => elements(element.props.render as ReactNode))
    .find((element) => element.props["aria-expanded"] === false);
  // Its accessible name is its visible label; the tooltip adds what the count means.
  expect(toggle?.props["aria-label"]).toBe("5 comments");
  expect(
    closed.some((element) => element.props.children === "Comments (5 unresolved, 2 blocking)"),
  ).toBe(true);
});

it("shows why a comment is outdated and the proposed resolution beside the Resolve control", () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const comment = {
    id: "stale",
    number: 1,
    state: "open",
    snapshotId: "snapshot",
    modelDescriptor: "model",
    title: "Battery location",
    body: "Battery",
    targets: [{ kind: "part", occurrenceId: "battery", label: "Battery" }],
    outdated: { snapshotId: "newer", reason: "geometry-changed" },
    proposal: { snapshotId: "newer", explanation: "The new revision adds the bracket." },
  } as unknown as CadComment;
  hooks.beginRender();
  const tree = CadCommentsCard({
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment],
    captureViews: {},
    manifest: null,
    displayedSnapshotId: "snapshot",
    renderer: { current: null },
    open: true,
    setOpen() {},
    selection: { id: comment.id, target: 0, request: 1 },
    clearSelection() {},
    choose() {},
    historical: true,
    back() {},
  });
  const text = (node: ReactNode): string =>
    Array.isArray(node)
      ? node.map(text).join("")
      : isValidElement<Record<string, unknown>>(node)
        ? text(node.props.children as ReactNode)
        : typeof node === "string" || typeof node === "number"
          ? String(node)
          : "";
  expect(text(tree)).toContain("Outdated: geometry changed in a newer revision");
  expect(text(tree)).toContain("Proposed resolution: The new revision adds the bracket.");
  expect(elements(tree).some((element) => element.props.label === "Resolve")).toBe(true);
});

/**
 * The fix option the card shows and previews. Failure modes: the chosen option kept by its place
 * in the list, so after the agent replaces the fix with fewer options Preview points past them and
 * silently does nothing; a replaced fix whose chosen option is gone starting to preview by itself;
 * a preview drawn on an exploded view, where the fix's parts sit where the file has them, or
 * drawn again with no click when Explode turns off; the banner unable to end the preview; nothing said while the view hides parts the
 * preview shows.
 */
it("keeps the previewed fix option valid when the fix is replaced, and off an exploded view", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const { CadCommentFix } = await import("./CadCommentFix");
  const { CadFixPreview } = await import("./CadFixPreview");
  const revision = "0123456789abcdef01234567";
  const manifest = {
    rootId: "root",
    root: { microversionId: revision },
    nodes: [],
    parts: [],
    assets: [],
    dependencies: [],
  } as unknown as CadSnapshotManifest;
  const option = (runId: string) => ({
    runId,
    title: `Option ${runId}`,
    tradeoff: null,
    steps: [],
    base: { path: "plate.step", sha256: "f".repeat(64), revision },
    status: "OK",
    checks: [],
    changes: { volumeMm3: 0, createdFaces: 0 },
    image: null,
    model: `model-${runId}`,
  });
  const comment = (runIds: string[]) =>
    ({
      id: "fix-comment",
      number: 1,
      state: "open",
      severity: "nit",
      snapshotId: "snapshot",
      modelDescriptor: cadCommentModelDescriptor(manifest),
      title: "Sharp edge",
      body: "Body",
      targets: [{ kind: "part", occurrenceId: "part", label: "Part" }],
      fix: { options: runIds.map(option), question: null, turnId: "turn", createdAt: "" },
    }) as unknown as CadComment;
  const view = { exploded: false, partial: false };
  const frames = new Set<() => void>();
  const graphics = new Proxy(
    {
      fixPreviewView: () => ({ ...view }),
      subscribeFrames(listener: () => void) {
        frames.add(listener);
        return () => frames.delete(listener);
      },
      commentProjection: () => null,
    } as Record<string, unknown>,
    // Everything else the open card asks of the renderer (framing a comment) does nothing here.
    { get: (target, key: string) => target[key] ?? (() => null) },
  ) as unknown as CadSceneRenderer;
  const props = {
    threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
    comments: [comment(["a", "b"])],
    captureViews: {},
    manifest,
    displayedSnapshotId: "snapshot",
    renderer: { current: graphics },
    open: true,
    setOpen() {},
    selection: { id: "fix-comment", target: 0, request: 1 },
    clearSelection() {},
    choose() {},
    historical: false,
    back() {},
  };
  const render = (comments = props.comments) => {
    hooks.beginRender();
    const tree = elements(CadCommentsCard({ ...props, comments }));
    return {
      fix: tree.find((element) => element.type === CadCommentFix)?.props as
        | Parameters<typeof CadCommentFix>[0]
        | undefined,
      preview: tree.find((element) => element.type === CadFixPreview)?.props as
        | Parameters<typeof CadFixPreview>[0]
        | undefined,
    };
  };
  render().fix!.onSelect(1);
  render().fix!.onPreview(true);
  expect(render().preview?.model).toBe("model-b");

  // The agent replaces the fix with one option: the card shows that one, and doesn't start
  // previewing a fix nobody asked to see.
  const replaced = render([comment(["c"])]);
  expect(replaced.fix?.selected).toBe(0);
  expect(replaced.fix?.previewing).toBe(false);
  expect(replaced.preview).toBeUndefined();
  expect(render([comment(["c"])]).preview).toBeUndefined();
  // Pressing Preview from there turns it on, for the option that exists.
  render([comment(["c"])]).fix!.onPreview(true);
  expect(render([comment(["c"])]).preview?.model).toBe("model-c");
  // The options reordered: the chosen run is still the one shown.
  render().fix!.onPreview(true);
  render().fix!.onSelect(1);
  expect(render([comment(["b", "a"])]).fix?.selected).toBe(0);
  expect(render([comment(["b", "a"])]).preview?.model).toBe("model-b");

  // Parts hidden in the view: the banner is told the preview shows them all.
  expect(render().preview?.everyPart).toBe(false);
  view.partial = true;
  frames.forEach((listener) => listener());
  expect(render().preview?.everyPart).toBe(true);
  // Exploded: no preview drawn, and the card says why.
  view.exploded = true;
  frames.forEach((listener) => listener());
  const exploded = render();
  expect(exploded.preview).toBeUndefined();
  expect(exploded.fix?.previewing).toBe(false);
  expect(exploded.fix?.previewBlocked).toContain("Turn off Explode");
  // Explode off again: the preview stays off until someone asks for it.
  view.exploded = false;
  frames.forEach((listener) => listener());
  const unexploded = render();
  expect(unexploded.fix?.previewBlocked).toBeNull();
  expect(unexploded.fix?.previewing).toBe(false);
  expect(unexploded.preview).toBeUndefined();
  expect(render().preview).toBeUndefined();

  // The banner's own control ends the preview.
  render().fix!.onPreview(true);
  render().preview!.onHide();
  const hidden = render();
  expect(hidden.preview).toBeUndefined();
  expect(hidden.fix?.previewing).toBe(false);
});

/**
 * Which fix option the card opens on, and the fix after a newer revision. Failure modes: the card
 * opening on the first option over the recommended one, or over the one the new revision shows
 * landed; the revision block on a comment already resolved; Resolve in the block not reviewing the
 * comment; Keep open not closing the block; Check it not handing the agent a request it can act on.
 */
it("opens a fix on its recommended option, and on the one a new revision shows landed", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  chat.params = { environmentId: "test", threadId: "thread" };
  chat.seedPrompt.mockReturnValue(null);
  commands.review.mockResolvedValue({ _tag: "Success" });
  const { CadCommentFix } = await import("./CadCommentFix");
  const check = { label: "Hole to edge", before: "2.1 mm", after: "10.1 mm" };
  const option = (runId: string, recommended: boolean) => ({
    runId,
    title: `Option ${runId}`,
    tradeoff: "Costs something",
    recommended,
    steps: [],
    base: null,
    status: "OK",
    checks: [{ ...check, passedBefore: false, passed: true, failure: null }],
    measures: [],
    changes: null,
    image: null,
    model: null,
  });
  const comment = (overrides: Partial<CadComment>) =>
    ({
      id: "fix-comment",
      number: 4,
      state: "open",
      version: 0,
      severity: "concern",
      snapshotId: "snapshot",
      modelDescriptor: "model",
      title: "Hole too close to the end",
      body: "Body",
      targets: [{ kind: "part", occurrenceId: "part", label: "Bracket" }],
      fix: {
        options: [option("a", false), option("b", true)],
        question: "Can the mating hole move?",
        turnId: "turn",
        createdAt: "",
      },
      ...overrides,
    }) as unknown as CadComment;
  const render = (c: CadComment) => {
    hooks.beginRender();
    const tree = CadCommentsCard({
      threadRef: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
      comments: [c],
      captureViews: {},
      manifest: null,
      displayedSnapshotId: "snapshot",
      renderer: { current: null },
      open: true,
      setOpen() {},
      selection: { id: c.id, target: 0, request: 1 },
      clearSelection() {},
      choose() {},
      historical: true,
      back() {},
    });
    return elements(tree).find((element) => element.type === CadCommentFix)!.props as Parameters<
      typeof CadCommentFix
    >[0];
  };
  // No newer revision: the recommended option, and no revision block.
  const fresh = render(comment({}));
  expect(fresh.selected).toBe(1);
  expect(fresh.revision).toBeFalsy();
  // The new revision passes every check of option A: the card opens on A, with the proof.
  const landed = comment({
    outdated: {
      snapshotId: "newer",
      reason: "geometry-changed",
      rechecks: [
        { runId: "a", checks: [{ label: "Hole to edge", reading: "10.1 mm", passed: true }] },
      ],
    },
  } as never);
  const proof = render(landed);
  expect(proof.selected).toBe(0);
  expect(proof.revision?.outcome).toEqual({
    kind: "landed",
    index: 0,
    proofs: [{ label: "Hole to edge", before: "2.1 mm", reading: "10.1 mm" }],
  });
  proof.revision!.onResolve();
  expect(commands.review.mock.calls[0]![0]).toMatchObject({
    input: { commentId: "fix-comment", state: "resolved" },
  });
  // Keep open closes the block for the session.
  render(landed).revision!.onKeepOpen();
  expect(render(landed).revision).toBeFalsy();
  // Resolved already: nothing to ask.
  hooks.reset();
  expect(render(comment({ ...landed, state: "resolved" })).revision).toBeFalsy();
  // Nothing measured the new revision: Check it asks the agent in chat.
  hooks.reset();
  const unmeasured = render(
    comment({
      outdated: { snapshotId: "newer", reason: "geometry-changed", rechecks: [] },
    } as never),
  );
  expect(unmeasured.selected).toBe(1);
  expect(unmeasured.revision?.outcome).toEqual({ kind: "unmeasured" });
  unmeasured.revision!.onCheck();
  expect(chat.seedPrompt).toHaveBeenCalledWith(
    { environmentId: "test", threadId: "thread" },
    "Check whether the fix for comment #4 worked on the current model.",
    null,
  );
  expect(chat.composer.focusAtEnd).toHaveBeenCalled();
});

/**
 * An earlier revision's comment whose fix the revision on screen re-measured. Failure modes: it
 * sits in History while Open reads 0, so the student never sees the fix landed; it shows in Open
 * and History both; selecting it jumps the view back to the previous revision, away from the
 * model it was measured on; its row names parts that aren't on the model shown, or draws pins
 * there; resolving it leaves the Open count where it was; Keep open on one revision hiding the
 * outcome a later revision measures.
 */
it("carries a fix re-measured on the revision shown into Open, and keeps the view there", async () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const { CadCommentFix, carriedOnto } = await import("./CadCommentFix");
  const manifest = {
    rootId: "root",
    root: { microversionId: "bbbbbbbbbbbbbbbbbbbbbbbb" },
    nodes: [],
    parts: [],
    assets: [],
    dependencies: [],
  } as unknown as CadSnapshotManifest;
  const threadRef = {
    environmentId: EnvironmentId.make("test"),
    threadId: ThreadId.make("thread"),
  };
  const remeasured = (snapshotId: string) => ({
    snapshotId,
    reason: "geometry-changed",
    rechecks: [{ runId: "a", checks: [{ label: "Hole wall", reading: "11 mm", passed: true }] }],
  });
  const comment = (id: string, number: number, overrides: Record<string, unknown> = {}) =>
    ({
      id,
      number,
      state: "open",
      version: 0,
      severity: "concern",
      snapshotId: "snap-1",
      modelDescriptor: "old-model",
      title: `Finding ${number}`,
      body: "Body",
      targets: [{ kind: "part", occurrenceId: "plate", label: "Plate <1>" }],
      ...overrides,
    }) as unknown as CadComment;
  const fix = {
    options: [
      {
        runId: "a",
        title: "Move the hole",
        tradeoff: null,
        recommended: false,
        steps: [],
        base: { path: "plate.step", sha256: "f".repeat(64), revision: "a".repeat(24) },
        status: "OK",
        checks: [
          {
            label: "Hole wall",
            before: "3 mm",
            after: "11 mm",
            passedBefore: false,
            passed: true,
            failure: null,
          },
        ],
        measures: [],
        changes: null,
        image: null,
        model: "model-a",
      },
    ],
    question: null,
    turnId: "turn",
    createdAt: "",
  };
  const current = comment("current", 1, {
    snapshotId: "snap-2",
    modelDescriptor: cadCommentModelDescriptor(manifest),
  });
  const carried = comment("carried", 2, { fix, outdated: remeasured("snap-2") });
  const comments = [
    current,
    carried,
    // No fix, or outdated by another revision: these stay in History.
    comment("old", 3, { outdated: remeasured("snap-2") }),
    comment("elsewhere", 4, { fix, outdated: remeasured("snap-3") }),
  ];
  const choose = vi.fn();
  const props = {
    threadRef,
    comments,
    captureViews: {},
    manifest,
    displayedSnapshotId: "snap-2",
    renderer: { current: null },
    open: true,
    setOpen() {},
    selection: null as { id: string; target: "all"; request: number } | null,
    clearSelection() {},
    choose,
    historical: false,
    back() {},
  };
  const render = (overrides: Partial<typeof props> = {}) => {
    hooks.beginRender();
    return elements(CadCommentsCard({ ...props, ...overrides }));
  };
  const rows = (tree: ReturnType<typeof render>) =>
    tree.filter((element) => element.type === "article").map((element) => element.key);
  // A filter tab: its trigger's children are the label and the count; its button is `render`.
  const tab = (tree: ReturnType<typeof render>, label: string) => {
    const trigger = tree.find(
      (element) => Array.isArray(element.props.children) && element.props.children[0] === label,
    )!;
    const [, count] = trigger.props.children as [string, React.ReactElement<{ children: number }>];
    const button = trigger.props.render as React.ReactElement<{ onClick: () => void }>;
    return { count: count.props.children, press: button.props.onClick };
  };
  // Open lists it beside the current revision's comment, and counts it.
  const opened = render();
  expect(rows(opened)).toEqual(["current", "carried"]);
  expect(tab(opened, "Open").count).toBe(2);
  expect(tab(opened, "History").count).toBe(2);
  // Its row says where it's from instead of naming a part on another model.
  const carriedRow = opened.find((element) => element.key === "carried")!;
  const rowText = elements(carriedRow.props.children as ReactNode)
    .map((element) => element.props.children)
    .filter((child) => typeof child === "string");
  expect(rowText).toContain("From the previous revision");
  expect(rowText).not.toContain("Plate");
  // No pins: its targets are on the old geometry.
  expect(opened.some((element) => element.props["data-comment"] === "carried")).toBe(false);
  // History holds the rest, without it.
  tab(opened, "History").press();
  expect(rows(render())).toEqual(["old", "elsewhere"]);
  tab(render(), "Open").press();

  // Selecting goes through the panel's `choose`, which keeps a carried comment on the revision
  // on screen (`carriedOnto`), as it does for the current revision's comments.
  const row = (tree: ReturnType<typeof render>, id: string) =>
    elements(tree.find((element) => element.key === id)!.props.children as ReactNode).find(
      (element) => element.props["aria-expanded"] !== undefined,
    )!;
  (row(render(), "carried").props.onClick as () => void)();
  expect(choose).toHaveBeenLastCalledWith(carried, "all");
  expect(carriedOnto(carried, "snap-2")).toBe(true);
  expect(carriedOnto(comments[2]!, "snap-2")).toBe(false);
  (row(render(), "current").props.onClick as () => void)();
  expect(choose).toHaveBeenLastCalledWith(current, "all");

  // Expanded, it shows whether the fix landed, in Open.
  const shown = render({ selection: { id: "carried", target: "all", request: 2 } });
  expect(rows(shown)).toContain("carried");
  const fixProps = shown.find((element) => element.type === CadCommentFix)!.props as Parameters<
    typeof CadCommentFix
  >[0];
  expect(fixProps.revision?.outcome.kind).toBe("landed");

  // Keep open hides it for this revision only: a later revision that re-measures asks again.
  fixProps.revision!.onKeepOpen();
  const kept = render({ selection: { id: "carried", target: "all", request: 2 } });
  expect(
    (kept.find((element) => element.type === CadCommentFix)!.props as typeof fixProps).revision,
  ).toBeFalsy();
  const later = render({
    comments: [comment("carried", 2, { fix, outdated: remeasured("snap-3") })],
    displayedSnapshotId: "snap-3",
    selection: { id: "carried", target: "all", request: 2 },
  });
  expect(
    (later.find((element) => element.type === CadCommentFix)!.props as typeof fixProps).revision
      ?.outcome.kind,
  ).toBe("landed");

  // Resolved, it leaves Open and is found in History.
  hooks.reset();
  const resolved = render({
    comments: comments.map((c) => (c === carried ? { ...c, state: "resolved" } : c)),
  });
  expect(rows(resolved)).toEqual(["current"]);
  expect(tab(resolved, "Open").count).toBe(1);
  expect(tab(resolved, "History").count).toBe(3);
});
