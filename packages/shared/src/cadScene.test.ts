import type { CadSnapshotManifest, CadSnapshotNode, CadViewState } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cadCommentModelDescriptor, canonicalCadJson } from "./cadCommentIdentity.ts";
import { indexCadSnapshot, revealCadOccurrences } from "./cadScene.ts";

const node = (
  id: string,
  parentId: string | null,
  overrides: Partial<CadSnapshotNode> = {},
): CadSnapshotNode => ({
  id,
  parentId,
  occurrencePath: [id],
  instanceId: id,
  name: id,
  kind: "assembly",
  suppressed: false,
  defaultVisible: true,
  transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  sourcePartKey: null,
  ...overrides,
});

// root ─ arm ─ plate, bolt        root ─ base ─ foot        root ─ ghost (hidden by default)
const nodes = [
  node("root", null),
  node("arm", "root"),
  node("plate", "arm", { kind: "part" }),
  node("bolt", "arm", { kind: "part" }),
  node("base", "root"),
  node("foot", "base", { kind: "part" }),
  node("ghost", "root", { kind: "part", defaultVisible: false }),
];
const snapshot = { nodes, parts: [] } as unknown as CadSnapshotManifest;
const view = (state: Partial<CadViewState> = {}) =>
  ({ visibility: {}, isolatedOccurrenceIds: [], ...state }) as CadViewState;
const shown = (index: ReturnType<typeof indexCadSnapshot>, state: CadViewState) =>
  [...index.visible(state)]
    .filter(([, visible]) => visible)
    .map(([id]) => id)
    .sort();

describe("indexCadSnapshot", () => {
  const index = indexCadSnapshot(snapshot);

  it("collects a subtree once even when the ids overlap", () => {
    expect([...index.subtree(["arm", "plate"])].sort()).toEqual(["arm", "bolt", "plate"]);
    expect([...index.subtree(["missing"])]).toEqual(["missing"]);
  });

  it("starts from each node's default visibility", () => {
    expect(shown(index, view())).toEqual(["arm", "base", "bolt", "foot", "plate", "root"]);
  });

  it("hides everything under a hidden or suppressed assembly, whatever the children say", () => {
    expect(shown(index, view({ visibility: { arm: false, plate: true } }))).toEqual([
      "base",
      "foot",
      "root",
    ]);
    const suppressed = indexCadSnapshot({
      nodes: nodes.map((n) => (n.id === "arm" ? { ...n, suppressed: true } : n)),
      parts: [],
    } as unknown as CadSnapshotManifest);
    expect(shown(suppressed, view({ visibility: { arm: true } }))).toEqual([
      "base",
      "foot",
      "root",
    ]);
  });

  it("isolates a subtree together with the ancestors that hold it", () => {
    expect(shown(index, view({ isolatedOccurrenceIds: ["arm"] }))).toEqual([
      "arm",
      "bolt",
      "plate",
      "root",
    ]);
    expect(shown(index, view({ isolatedOccurrenceIds: ["plate"] }))).toEqual([
      "arm",
      "plate",
      "root",
    ]);
  });

  it("does not let isolation show a part that is hidden", () => {
    expect(
      shown(index, view({ isolatedOccurrenceIds: ["arm"], visibility: { plate: false } })),
    ).toEqual(["arm", "bolt", "root"]);
  });
});

describe("revealCadOccurrences", () => {
  const index = indexCadSnapshot(snapshot);

  it("shows the subtree and its ancestors and keeps sibling overrides", () => {
    const state = view({ visibility: { arm: false, bolt: false, base: false } });
    const visibility = revealCadOccurrences(index, state, ["plate"]);
    expect(visibility).toEqual({ arm: true, bolt: false, base: false, plate: true, root: true });
    expect(state.visibility).toEqual({ arm: false, bolt: false, base: false });
    expect(shown(index, view({ visibility }))).toEqual(["arm", "plate", "root"]);
  });

  it("reveals every descendant of a revealed assembly", () => {
    const state = view({ visibility: { arm: false, bolt: false } });
    expect(revealCadOccurrences(index, state, ["arm"])).toEqual({
      arm: true,
      bolt: true,
      plate: true,
      root: true,
    });
  });
});

describe("canonicalCadJson", () => {
  it("orders keys at every depth and keeps array order", () => {
    expect(canonicalCadJson({ b: [{ z: 1, a: 2 }, 3], a: "x" })).toBe(
      '{"a":"x","b":[{"a":2,"z":1},3]}',
    );
  });

  it("drops undefined keys and keeps null, like JSON.stringify", () => {
    expect(canonicalCadJson({ a: undefined, b: null })).toBe('{"b":null}');
  });

  it("orders keys by code unit, not by locale", () => {
    expect(canonicalCadJson({ a: 1, B: 2, _: 3 })).toBe('{"B":2,"_":3,"a":1}');
  });

  it("escapes keys and strings", () => {
    expect(canonicalCadJson({ 'a"b': "c\nd" })).toBe('{"a\\"b":"c\\nd"}');
  });
});

describe("cadCommentModelDescriptor", () => {
  const manifest = (order: "forward" | "reverse") => {
    const arrange = <T>(items: T[]) => (order === "forward" ? items : items.toReversed());
    return {
      rootId: "r",
      root: {
        host: "h",
        documentId: "d",
        elementId: "e",
        kind: "assembly",
        microversionId: "m",
        configuration: "",
        tessellationProfile: "p",
        originalRevision: { kind: "w", id: "w" },
      },
      snapshotId: order,
      createdAt: order,
      nodes: arrange([node("a", null), node("b", "a")]),
      parts: arrange([{ geometryKey: "k1" }, { geometryKey: "k2" }]),
      dependencies: arrange([{ elementId: "e1" }, { elementId: "e2" }]),
      assets: arrange([
        { geometryKey: "k1", sha256: "s1", format: "glb", relativePath: "s1.glb", byteLength: 1 },
        { geometryKey: "k2", sha256: "s2", format: "glb", relativePath: "s2.glb", byteLength: 2 },
      ]),
    } as unknown as CadSnapshotManifest;
  };

  it("is the same for the same model whatever the list order or snapshot id", () => {
    expect(cadCommentModelDescriptor(manifest("forward"))).toBe(
      cadCommentModelDescriptor(manifest("reverse")),
    );
  });

  it("changes when the geometry changes", () => {
    const changed = manifest("forward");
    const withNewMesh = {
      ...changed,
      assets: changed.assets.map((asset, i) => (i === 0 ? { ...asset, sha256: "other" } : asset)),
    };
    expect(cadCommentModelDescriptor(withNewMesh)).not.toBe(
      cadCommentModelDescriptor(manifest("forward")),
    );
  });
});
