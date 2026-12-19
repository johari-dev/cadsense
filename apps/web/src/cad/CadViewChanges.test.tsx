import { CadSnapshotManifest, type CadViewState } from "@cadsense/contracts";
import * as Schema from "effect/Schema";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { CadViewChanges } from "./CadViewChanges";

const decodeManifest = Schema.decodeUnknownSync(CadSnapshotManifest);
const manifestWithParts = (count: number) =>
  decodeManifest({
    schemaVersion: 1,
    snapshotId: "00000000-0000-4000-8000-000000000001",
    rootId: "1".repeat(64),
    projectId: "project",
    createdAt: "2026-09-05T00:00:00Z",
    root: {
      host: "https://cad.onshape.com",
      documentId: "1".repeat(24),
      elementId: "2".repeat(24),
      kind: "assembly",
      originalRevision: { kind: "m", id: "3".repeat(24) },
      microversionId: "3".repeat(24),
      configuration: "default",
      tessellationProfile: "test",
    },
    nodes: Array.from({ length: count }, (_, index) => ({
      id: String(index + 1).repeat(64),
      parentId: null,
      occurrencePath: [],
      instanceId: null,
      name: `Part ${index + 1}`,
      kind: "part",
      suppressed: false,
      defaultVisible: true,
      sourcePartKey: String(index + 1).repeat(64),
      transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    })),
    parts: [],
    assets: [],
    dependencies: [],
  });

const chip = (count: number) => {
  const manifest = manifestWithParts(count);
  const view: CadViewState = {
    rootId: manifest.rootId,
    snapshotId: manifest.snapshotId,
    revision: 0,
    camera: { kind: "preset", preset: "isometric", fit: [] },
    visibility: {},
    isolatedOccurrenceIds: [],
    explosion: 0,
  };
  return renderToStaticMarkup(
    <CadViewChanges
      manifest={manifest}
      view={view}
      disabled={false}
      onChange={() => undefined}
      belowRevisionNotice={false}
    />,
  );
};

it.each([
  [0, "0 parts"],
  [1, "1 part"],
  [2, "2 parts"],
])("labels a model of %i parts as %s", (count, label) => {
  expect(chip(count)).toContain(`<span class="whitespace-nowrap">${label}</span>`);
});
