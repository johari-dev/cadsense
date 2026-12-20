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
import type { CadSceneRenderer } from "@cadsense/cad-viewer/CadSceneRenderer";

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
  CadCommentsList,
  type CadCommentsListProps,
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

// The card's list is its own component. It runs once per rendered tree, in that render's hooks.
const expandedLists = new WeakMap<object, ReactNode>();
function childrenOf(node: React.ReactElement<Record<string, unknown>>): ReactNode {
  if (node.type !== CadCommentsList) return node.props.children as ReactNode;
  if (!expandedLists.has(node))
    expandedLists.set(node, CadCommentsList(node.props as unknown as CadCommentsListProps));
  return expandedLists.get(node);
}
function elements(node: ReactNode): Array<React.ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(childrenOf(node))];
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
        ? text(childrenOf(node))
        : typeof node === "string" || typeof node === "number"
          ? String(node)
          : "";
  expect(text(tree)).toContain("Outdated: geometry changed in a newer revision");
  expect(text(tree)).toContain("Proposed resolution: The new revision adds the bracket.");
  expect(elements(tree).some((element) => element.props.label === "Resolve")).toBe(true);
});
