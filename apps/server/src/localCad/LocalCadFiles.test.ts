// @effect-diagnostics nodeBuiltinImport:off - builds folders on disk for the scan.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  localCadCatalog,
  localCadElementId,
  localCadFilesMicroversionId,
  localCadFormat,
  localCadMicroversionId,
  scanLocalCadFiles,
} from "./LocalCadFiles.ts";

describe("localCadFormat", () => {
  // Ways this can fail: an upper-case extension from Windows is refused; a file that only
  // mentions an extension in its name is imported; an IGES file is handed to the STEP reader.
  it("reads the format from the extension, whatever its case", () => {
    assert.deepStrictEqual(
      ["arm.STEP", "arm.stp", "arm.IGS", "arm.iges", "Arm.SLDASM", "plate.sldprt"].map(
        localCadFormat,
      ),
      ["step", "step", "iges", "iges", "sldasm", "sldprt"],
    );
  });

  it("refuses files that are not CAD, even with an extension inside the name", () => {
    for (const name of ["arm.step.bak", "step", "arm.stl", "notes.sldprt.txt", ""])
      assert.isNull(localCadFormat(name), name);
  });
});

describe("localCadFilesMicroversionId", () => {
  // Ways this can fail: a file imported alone gets another revision than before assemblies had
  // file lists, so every STEP root loses its comments' revision; the revision depends on the
  // order the folder scan returned; a changed or renamed part leaves the assembly's revision as
  // it was, so Sync says nothing changed.
  const file = (path: string, ...bytes: number[]) => ({ path, bytes: Uint8Array.from(bytes) });
  const assembly = file("arm/Arm.SLDASM", 1);
  const plate = file("arm/Plate.SLDPRT", 2);
  const shaft = file("arm/Shaft.SLDPRT", 3);

  it("gives a lone file the revision of its bytes, whatever its path", () => {
    assert.strictEqual(
      localCadFilesMicroversionId([file("renamed.step", 1, 2, 3)]),
      localCadMicroversionId(Uint8Array.from([1, 2, 3])),
    );
  });

  it("gives an assembly one revision for any order of its files", () => {
    assert.strictEqual(
      localCadFilesMicroversionId([assembly, plate, shaft]),
      localCadFilesMicroversionId([assembly, shaft, plate]),
    );
  });

  it("changes when a part's bytes or path change", () => {
    const revision = localCadFilesMicroversionId([assembly, plate, shaft]);
    assert.notStrictEqual(
      localCadFilesMicroversionId([assembly, file(plate.path, 9), shaft]),
      revision,
    );
    assert.notStrictEqual(
      localCadFilesMicroversionId([assembly, file("arm/old/Plate.SLDPRT", 2), shaft]),
      revision,
    );
    assert.notStrictEqual(localCadFilesMicroversionId([assembly, plate]), revision);
  });
});

describe("localCadCatalog", () => {
  // Ways this can fail: the project's file is reported present after it was deleted, so the panel
  // offers a Sync that cannot work; a rewritten file leaves the catalog's revision unchanged; a
  // root's element is not the one a sync of that path uses.
  const entry = (path: string, byteLength = 10, modifiedAt = "2026-10-15T00:00:00.000Z") => ({
    path,
    byteLength,
    modifiedAt,
  });

  it("lists one root per file under the element a sync of that path uses", () => {
    const catalog = localCadCatalog([entry("a.step"), entry("sub/b.sldasm")], "sub/b.sldasm");
    assert.deepStrictEqual(catalog.roots, [
      { elementId: localCadElementId("a.step"), name: "a.step", kind: "assembly" },
      { elementId: localCadElementId("sub/b.sldasm"), name: "sub/b.sldasm", kind: "assembly" },
    ]);
    assert.deepStrictEqual(catalog.sourceElement, {
      elementId: localCadElementId("sub/b.sldasm"),
      status: "available",
    });
  });

  it("says the project's file is missing once it leaves the folder", () => {
    assert.deepStrictEqual(localCadCatalog([entry("a.step")], "gone.step").sourceElement, {
      elementId: localCadElementId("gone.step"),
      status: "missing",
    });
    assert.strictEqual(localCadCatalog([], "gone.step").sourceElement?.status, "missing");
  });

  it("changes its revision when a file is added, resized, or rewritten", () => {
    const revision = localCadCatalog([entry("a.step")], "a.step").microversionId;
    for (const files of [
      [entry("a.step"), entry("b.step")],
      [entry("a.step", 11)],
      [entry("a.step", 10, "2026-10-16T00:00:00.000Z")],
      [],
    ])
      assert.notStrictEqual(localCadCatalog(files, "a.step").microversionId, revision);
    assert.strictEqual(localCadCatalog([entry("a.step")], "b.step").microversionId, revision);
  });
});

describe("scanLocalCadFiles", () => {
  // Ways this can fail: files come back in directory order, which differs between file systems,
  // so the catalog's revision changes without a change on disk; a folder past the depth limit is
  // dropped without saying the list is incomplete, or its files are listed anyway.
  const scan = (files: readonly string[]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cadsense-local-cad-scan-" });
      for (const file of files) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, file), "x");
      }
      const result = yield* scanLocalCadFiles(root);
      return { paths: result.files.map((entry) => entry.path), truncated: result.truncated };
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  const deepest = "1/2/3/4/5/6/7/8";

  it.effect("sorts by path across folders and reports each file's size", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* scan(["z.step", "b/a.igs", "a/z.STP", "a/b.sldprt", "a/readme.md"]),
        { paths: ["a/b.sldprt", "a/z.STP", "b/a.igs", "z.step"], truncated: false },
      );
    }),
  );

  it.effect("reads folders down to the depth limit", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* scan([`${deepest}/arm.step`]), {
        paths: [`${deepest}/arm.step`],
        truncated: false,
      });
    }),
  );

  it.effect("says the list is incomplete when a folder lies past the depth limit", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* scan([`${deepest}/arm.step`, `${deepest}/9/deeper.step`]), {
        paths: [`${deepest}/arm.step`],
        truncated: true,
      });
    }),
  );

  it.effect("fails for a folder that does not exist", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        scanLocalCadFiles(NodePath.join(process.cwd(), "no-such-cad-folder")),
      );
      assert.strictEqual(error.reason, "folder-not-found");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
