import {
  CadSnapshotId,
  CadSnapshotRoot,
  CadSnapshotManifest,
  ProjectId,
  type CadGeometryAsset,
  type CadSnapshotDraft,
} from "@cadsense/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  completeSnapshotManifest,
  enrichSnapshotMetadata,
  parseAssemblySnapshotDraft,
  parsePartStudioSnapshotDraft,
  snapshotGeometryKey,
  snapshotPartStudioGroups,
  snapshotRootId,
} from "./OnshapeSnapshotManifest.ts";
import { isUnresolvedCadNode } from "@cadsense/shared/cadScene";
import deletedPart from "./testFixtures/deleted-part-assembly.json" with { type: "json" };

const doc = "111111111111111111111111";
const isCompleteManifest = Schema.is(CadSnapshotManifest);
const mid = "aaaaaaaaaaaaaaaaaaaaaaaa";
const rootElement = "bbbbbbbbbbbbbbbbbbbbbbbb";
const subElement = "cccccccccccccccccccccccc";
const partElement = "dddddddddddddddddddddddd";
const linkedDoc = "222222222222222222222222";
const linkedMid = "eeeeeeeeeeeeeeeeeeeeeeee";
const linkedVersion = "ffffffffffffffffffffffff";
const root = Schema.decodeUnknownSync(CadSnapshotRoot)({
  host: "https://cad.onshape.com",
  documentId: doc,
  elementId: rootElement,
  kind: "assembly",
  originalRevision: { kind: "w", id: "999999999999999999999999" },
  microversionId: mid,
  configuration: "default",
  tessellationProfile: "test-medium-v1",
});
const context = {
  snapshotId: CadSnapshotId.make("00000000-0000-4000-8000-000000000001"),
  projectId: ProjectId.make("project"),
  createdAt: "2026-09-05T00:00:00Z",
  root,
  rootId: snapshotRootId(root),
};
const transform = (x: number) => [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const rootRef = {
  documentId: doc,
  documentMicroversion: mid,
  elementId: rootElement,
  configuration: "default",
  fullConfiguration: "default",
};
const subRef = {
  documentId: linkedDoc,
  documentMicroversion: linkedMid,
  documentVersion: linkedVersion,
  elementId: subElement,
  configuration: "Position=Raised",
  fullConfiguration: "Position=Raised",
};
const partRef = {
  documentId: linkedDoc,
  documentMicroversion: linkedMid,
  documentVersion: linkedVersion,
  elementId: partElement,
  configuration: "Size=Large",
  fullConfiguration: "Size=Large;Width=10+mm",
  partId: "JHD",
};
const assembly = () => ({
  rootAssembly: {
    ...rootRef,
    instances: [
      { ...subRef, id: "sub-1", name: "Intake <1>", type: "Assembly", suppressed: false },
      { ...subRef, id: "sub-2", name: "Intake <2>", type: "Assembly", suppressed: false },
      {
        ...partRef,
        partId: "SUPPRESSED",
        id: "suppressed",
        name: "Suppressed part",
        type: "Part",
        suppressed: true,
      },
    ],
    occurrences: [
      { path: ["sub-1"], hidden: false, transform: transform(0.05) },
      { path: ["sub-1", "bolt"], hidden: false, transform: transform(0.08) },
      { path: ["sub-2"], hidden: true, transform: transform(0.1) },
      { path: ["sub-2", "bolt"], hidden: false, transform: transform(0.13) },
    ],
  },
  subAssemblies: [
    {
      ...subRef,
      instances: [{ ...partRef, id: "bolt", name: "Bolt", type: "Part", suppressed: false }],
    },
  ],
  parts: [partRef],
});
const metadata = [
  {
    partId: "JHD",
    name: "Configured bolt",
    elementId: partElement,
    microversionId: linkedMid,
    bodyType: "solid",
    isHidden: false,
    isMesh: false,
    appearance: { color: { red: 120, green: 130, blue: 140 }, opacity: 255 },
    material: {
      displayName: "Steel",
      id: "steel",
      libraryName: "Test",
      properties: [{ name: "density", value: "7850", units: "kg/m^3" }],
    },
  },
];
function assetsFor(draft: CadSnapshotDraft): CadGeometryAsset[] {
  return draft.parts
    .filter((part) => part.geometryRequired)
    .map((part) => ({
      geometryKey: part.geometryKey,
      sha256: "a".repeat(64),
      byteLength: 64,
      format: "glb",
      relativePath: `${"a".repeat(64)}.glb`,
    }));
}

describe("Onshape snapshot semantic normalization", () => {
  it.effect(
    "preserves suppressed empty-part-ID placeholders seen in evaluated assembly responses",
    () =>
      Effect.gen(function* () {
        const value = assembly();
        value.rootAssembly.instances[2] = {
          ...partRef,
          partId: "",
          id: "suppressed",
          name: "Suppressed part",
          type: "Part",
          suppressed: true,
        };
        value.parts.push({ ...partRef, partId: "" });
        const draft = yield* parseAssemblySnapshotDraft(context, value);
        const placeholder = draft.nodes.find((node) => node.instanceId === "suppressed")!;
        assert.isNull(placeholder.sourcePartKey);
        assert.strictEqual(placeholder.suppressed, true);
        assert.strictEqual(snapshotPartStudioGroups(draft).length, 1);
        assert.isFalse(isUnresolvedCadNode(placeholder));
      }),
  );
  it.effect(
    "keeps recursive instance identity, absolute transforms, hidden geometry and suppressed placeholders",
    () =>
      Effect.gen(function* () {
        const draft = yield* parseAssemblySnapshotDraft(context, assembly());
        assert.strictEqual(draft.nodes.length, 6);
        const bolts = draft.nodes.filter((node) => node.instanceId === "bolt");
        assert.strictEqual(bolts.length, 2);
        assert.notStrictEqual(bolts[0]!.id, bolts[1]!.id);
        assert.strictEqual(bolts[0]!.sourcePartKey, bolts[1]!.sourcePartKey);
        assert.deepStrictEqual(bolts.map((node) => node.transform[3]).sort(), [0.08, 0.13]);
        assert.strictEqual(bolts.filter((node) => node.defaultVisible).length, 1);
        assert.strictEqual(draft.parts.filter((part) => part.geometryRequired).length, 1);
        const suppressed = draft.nodes.find((node) => node.instanceId === "suppressed")!;
        assert.strictEqual(suppressed.suppressed, true);
        assert.strictEqual(suppressed.defaultVisible, false);
        const groups = snapshotPartStudioGroups(draft);
        assert.strictEqual(groups.length, 1);
        assert.strictEqual(groups[0]!.source.documentVersion, linkedVersion);
        assert.strictEqual(groups[0]!.source.documentMicroversion, linkedMid);
        assert.strictEqual(groups[0]!.source.fullConfiguration, partRef.fullConfiguration);
        assert.strictEqual(draft.dependencies.length, 3);
        const enriched = yield* enrichSnapshotMetadata(draft, [
          { source: groups[0]!.source, response: metadata },
        ]);
        const complete = yield* completeSnapshotManifest(enriched, assetsFor(enriched));
        assert.strictEqual(complete.assets.length, 1);
        assert.deepStrictEqual(
          complete.parts.find((part) => part.geometryRequired)!.metadata?.appearance,
          metadata[0]!.appearance,
        );
        assert.strictEqual(
          complete.parts.find((part) => part.geometryRequired)!.metadata?.material?.displayName,
          "Steel",
        );
      }),
  );
  it.effect(
    "geometry identity includes configured dependency and tessellation without depending on occurrence path",
    () =>
      Effect.gen(function* () {
        const draft = yield* parseAssemblySnapshotDraft(context, assembly());
        const part = draft.parts.find((item) => item.geometryRequired)!;
        assert.notStrictEqual(
          snapshotGeometryKey({ ...part.source, fullConfiguration: "Size=Small" }),
          part.geometryKey,
        );
        assert.notStrictEqual(
          snapshotGeometryKey({ ...part.source, tessellationProfile: "test-fine" }),
          part.geometryKey,
        );
        assert.strictEqual(
          snapshotGeometryKey({ ...part.source, documentVersion: null }),
          part.geometryKey,
        );
      }),
  );
  it.effect("normalizes a multi-part Part Studio with optional metadata and hidden parts", () =>
    Effect.gen(function* () {
      const studioRoot = { ...root, kind: "part-studio" as const, elementId: root.elementId };
      const draft = yield* parsePartStudioSnapshotDraft(
        { ...context, root: studioRoot, rootId: snapshotRootId(studioRoot) },
        [
          { partId: "A", name: "Body", bodyType: "solid" },
          { partId: "B", name: "Surface", bodyType: "sheet", isHidden: true, isMesh: true },
        ],
      );
      assert.strictEqual(draft.nodes.length, 3);
      assert.deepStrictEqual(draft.nodes[1]!.transform, transform(0));
      assert.strictEqual(draft.nodes[2]!.defaultVisible, false);
      assert.strictEqual(draft.parts[1]!.geometryRequired, true);
      assert.isNull(draft.parts[0]!.metadata?.material);
      assert.strictEqual(
        (yield* completeSnapshotManifest(draft, assetsFor(draft))).assets.length,
        2,
      );
    }),
  );
  it.effect.each([
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.occurrences.push(value.rootAssembly.occurrences[0]!);
    },
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.occurrences[0]!.transform[0] = Number.NaN;
    },
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.occurrences[0]!.transform[15] = 0;
    },
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.occurrences[0]!.transform[0] = 0;
    },
    (value: ReturnType<typeof assembly>) => {
      value.subAssemblies = [];
    },
    (value: ReturnType<typeof assembly>) => {
      value.parts = [];
    },
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.occurrences[0]!.path = ["orphan"];
    },
    (value: ReturnType<typeof assembly>) => {
      value.rootAssembly.instances.push(value.rootAssembly.instances[0]!);
    },
  ])("rejects ambiguous or invalid source topology %#", (mutate) =>
    Effect.gen(function* () {
      const value = assembly();
      mutate(value);
      const failure = yield* Effect.flip(parseAssemblySnapshotDraft(context, value));
      assert.strictEqual(failure._tag, "OnshapeSnapshotManifestError");
      assert.notProperty(failure, "cause");
    }),
  );
  it.effect("rejects missing metadata, mismatched revision and incomplete/extraneous assets", () =>
    Effect.gen(function* () {
      const draft = yield* parseAssemblySnapshotDraft(context, assembly());
      const group = snapshotPartStudioGroups(draft)[0]!;
      assert.strictEqual(
        (yield* Effect.flip(enrichSnapshotMetadata(draft, []))).reason,
        "missing-reference",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          enrichSnapshotMetadata(draft, [
            { source: group.source, response: [{ ...metadata[0], microversionId: mid }] },
          ]),
        )).reason,
        "missing-reference",
      );
      const enriched = yield* enrichSnapshotMetadata(draft, [
        { source: group.source, response: metadata },
      ]);
      assert.isFalse(isCompleteManifest({ ...enriched, assets: [] }));
      assert.strictEqual(
        (yield* Effect.flip(completeSnapshotManifest(enriched, []))).reason,
        "incomplete-assets",
      );
      const assets = assetsFor(enriched);
      assert.strictEqual(
        (yield* Effect.flip(completeSnapshotManifest(enriched, [...assets, assets[0]!]))).reason,
        "incomplete-assets",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          completeSnapshotManifest(enriched, [{ ...assets[0]!, relativePath: "../escape.glb" }]),
        )).reason,
        "invalid-response",
      );
    }),
  );
  it.effect(
    "rejects forged completion with orphan paths, hidden-state contradictions and changed root identity",
    () =>
      Effect.gen(function* () {
        const draft = yield* parseAssemblySnapshotDraft(context, assembly());
        const enriched = yield* enrichSnapshotMetadata(draft, [
          { source: snapshotPartStudioGroups(draft)[0]!.source, response: metadata },
        ]);
        const assets = assetsFor(enriched);
        const nodes = enriched.nodes.map((node) =>
          node.suppressed ? { ...node, defaultVisible: true } : node,
        );
        assert.strictEqual(
          (yield* Effect.flip(completeSnapshotManifest({ ...enriched, nodes }, assets))).reason,
          "invalid-topology",
        );
        const orphan = enriched.nodes.map((node, index) =>
          index === 1 ? { ...node, parentId: "b".repeat(64) } : node,
        );
        assert.strictEqual(
          (yield* Effect.flip(completeSnapshotManifest({ ...enriched, nodes: orphan }, assets)))
            .reason,
          "invalid-topology",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            completeSnapshotManifest({ ...enriched, rootId: "c".repeat(64) }, assets),
          )).reason,
          "invalid-response",
        );
      }),
  );
});

describe("an assembly instance Cadsense cannot resolve", () => {
  const broken = { id: "broken", name: "Chassis Rail Left <1>", suppressed: false };
  const at = (path: string[]) => ({ path, hidden: false, transform: transform(0.2) });
  /** `assembly()` with one more top-level instance, its occurrence rows, and `parts[]` as given. */
  const withBroken = (instance: object, occurrences: ReturnType<typeof at>[]) => {
    const value = assembly();
    value.rootAssembly.instances.push({ ...broken, ...instance } as never);
    value.rootAssembly.occurrences.push(...occurrences);
    return value;
  };
  // One variant per way an unsuppressed instance can fail to resolve.
  const variants = {
    "has no occurrence row": withBroken({ ...partRef, type: "Part" }, []),
    "has a Part source that cannot be decoded": withBroken(
      { ...partRef, partId: "", type: "Part" },
      [at(["broken"])],
    ),
    // In the same Part Studio as the resolved bolt, which must stay.
    "names a part missing from parts[]": withBroken({ ...partRef, partId: "GONE", type: "Part" }, [
      at(["broken"]),
    ]),
    "is neither a Part nor an Assembly": withBroken({ ...partRef, type: "Unknown" }, [
      at(["broken"]),
    ]),
    // Onshape's fields for a broken instance are unknown, so none of them may fail the response.
    "has source fields of the wrong shape": withBroken(
      { ...partRef, partId: null, elementId: "", documentMicroversion: null, type: "Part" },
      [at(["broken"])],
    ),
    // Its children's rows are claimed by it, not reported as rows no instance claims.
    "is a sub-assembly with no definition": withBroken(
      { ...subRef, elementId: "f".repeat(24), type: "Assembly" },
      [at(["broken"]), at(["broken", "child"])],
    ),
  };
  for (const [branch, definition] of Object.entries(variants))
    it.effect(`imports without an instance that ${branch}`, () =>
      Effect.gen(function* () {
        const control = yield* parseAssemblySnapshotDraft(context, assembly());
        const draft = yield* parseAssemblySnapshotDraft(context, definition);
        const skipped = draft.nodes.filter(isUnresolvedCadNode);
        assert.strictEqual(skipped.length, 1);
        const node = skipped[0]!;
        assert.strictEqual(node.instanceId, "broken");
        assert.strictEqual(node.name, broken.name);
        assert.strictEqual(node.kind, "unsupported");
        assert.isFalse(node.suppressed);
        assert.isFalse(node.defaultVisible);
        assert.isNull(node.sourcePartKey);
        assert.isFalse(draft.nodes.some((child) => child.parentId === node.id));
        // Every other node and part is what the assembly gives without the broken instance.
        assert.deepStrictEqual(
          draft.nodes.filter((other) => other !== node),
          control.nodes,
        );
        assert.deepStrictEqual(draft.parts, control.parts);
        const enriched = yield* enrichSnapshotMetadata(draft, [
          { source: snapshotPartStudioGroups(draft)[0]!.source, response: metadata },
        ]);
        const complete = yield* completeSnapshotManifest(enriched, assetsFor(enriched));
        assert.strictEqual(complete.nodes.filter(isUnresolvedCadNode).length, 1);
      }),
    );
  it.effect("imports Onshape's own response for a part deleted from its Part Studio", () =>
    Effect.gen(function* () {
      // The instance, its occurrence row and a `parts[]` row all stay, each with an empty part ID.
      const draft = yield* parseAssemblySnapshotDraft(context, deletedPart);
      assert.deepStrictEqual(
        draft.nodes.filter(isUnresolvedCadNode).map((node) => node.name),
        ["Part 2 <1>"],
      );
      assert.deepStrictEqual(
        draft.nodes.filter((node) => node.sourcePartKey !== null).map((node) => node.name),
        ["Part 1 <1>"],
      );
    }),
  );
  it.effect("still rejects a response that is wrong beyond one instance", () =>
    Effect.gen(function* () {
      const unclaimed = assembly();
      unclaimed.rootAssembly.occurrences.push(at(["nobody"]));
      const unclaimedError = yield* Effect.flip(parseAssemblySnapshotDraft(context, unclaimed));
      assert.strictEqual(unclaimedError.reason, "invalid-topology");
      assert.isUndefined(unclaimedError.instance);
      // A row below a skipped instance is claimed only when that instance is a sub-assembly.
      const underPart = withBroken({ ...partRef, partId: "GONE", type: "Part" }, [
        at(["broken"]),
        at(["broken", "child"]),
      ]);
      assert.strictEqual(
        (yield* Effect.flip(parseAssemblySnapshotDraft(context, underPart))).reason,
        "invalid-topology",
      );
      const duplicate = assembly();
      duplicate.rootAssembly.instances.push({ ...duplicate.rootAssembly.instances[0]! });
      assert.strictEqual(
        (yield* Effect.flip(parseAssemblySnapshotDraft(context, duplicate))).reason,
        "invalid-topology",
      );
      const elsewhere = assembly();
      elsewhere.rootAssembly.documentId = linkedDoc;
      assert.strictEqual(
        (yield* Effect.flip(parseAssemblySnapshotDraft(context, elsewhere))).reason,
        "missing-reference",
      );
    }),
  );
  it.effect("fails, naming an instance, when nothing left has geometry", () =>
    Effect.gen(function* () {
      const value = withBroken({ ...partRef, partId: "GONE", type: "Part" }, [at(["broken"])]);
      value.rootAssembly.instances = value.rootAssembly.instances.filter(
        (instance) => instance.id === "broken" || instance.suppressed,
      );
      value.rootAssembly.occurrences = [at(["broken"])];
      const error = yield* Effect.flip(parseAssemblySnapshotDraft(context, value));
      assert.strictEqual(error.reason, "missing-reference");
      assert.strictEqual(error.instance, broken.name);
    }),
  );
});
