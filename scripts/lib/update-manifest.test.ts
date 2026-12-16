import { assert, describe, it } from "@effect/vitest";

import {
  mergeUpdateManifests,
  parseUpdateManifest,
  serializeUpdateManifest,
  type UpdateManifest,
} from "./update-manifest.ts";

const parse = (raw: string) => parseUpdateManifest(raw, "latest.yml", "Windows");

const manifest = (overrides: Partial<UpdateManifest> = {}): UpdateManifest => ({
  version: "1.2.3",
  releaseDate: "2026-03-07T10:32:14.587Z",
  files: [{ url: "Cadsense-1.2.3-x64.exe", sha512: "x64hash", size: 10 }],
  extras: {},
  ...overrides,
});

describe("parseUpdateManifest", () => {
  it("reads CRLF manifests, quoted file fields and typed extras", () => {
    const parsed = parse(
      [
        "version: 1.2.3",
        "files:",
        "  - url: 'Cadsense Setup 1.2.3.exe'",
        "    sha512: 'ab+/cd=='",
        "    size: 42",
        "path: Cadsense Setup 1.2.3.exe",
        "sha512: ab+/cd==",
        "stagingPercentage: 25",
        "isAdminRightsRequired: true",
        "minimumSystemVersion: '10.10'",
        "releaseDate: '2026-03-07T10:32:14.587Z'",
        "",
      ].join("\r\n"),
    );

    assert.deepStrictEqual(parsed, {
      version: "1.2.3",
      releaseDate: "2026-03-07T10:32:14.587Z",
      files: [{ url: "Cadsense Setup 1.2.3.exe", sha512: "ab+/cd==", size: 42 }],
      extras: {
        stagingPercentage: 25,
        isAdminRightsRequired: true,
        minimumSystemVersion: "10.10",
      },
    });
  });

  it("reports the line of an incomplete file entry", () => {
    assert.throws(
      () =>
        parse(
          [
            "version: 1.2.3",
            "files:",
            "  - url: a.exe",
            "    sha512: hash",
            "  - url: b.exe",
            "    sha512: hash",
            "    size: 1",
            "releaseDate: '2026-03-07T10:32:14.587Z'",
          ].join("\n"),
        ),
      "latest.yml:5: incomplete file entry",
    );
  });

  it("rejects file fields that appear before any file entry", () => {
    assert.throws(
      () => parse("version: 1.2.3\nfiles:\n    size: 3\n"),
      "latest.yml:3: size without a file entry",
    );
    assert.throws(
      () => parse("version: 1.2.3\nfiles:\n    sha512: abc\n"),
      "latest.yml:3: sha512 without a file entry",
    );
  });

  it("rejects manifests that lack a version, a release date or files", () => {
    const file = "files:\n  - url: a.exe\n    sha512: hash\n    size: 1\n";
    assert.throws(() => parse(`${file}releaseDate: 2026-03-07\n`), "missing version");
    assert.throws(() => parse(`version: 1.2.3\n${file}`), "missing releaseDate");
    assert.throws(
      () => parse("version: 1.2.3\nreleaseDate: '2026-03-07T10:32:14.587Z'\n"),
      "missing files",
    );
  });

  it("rejects lines it does not understand instead of dropping them", () => {
    assert.throws(
      () => parse("version: 1.2.3\nreleaseNotes:\n  - note\n"),
      "latest.yml:2: unsupported line 'releaseNotes:'",
    );
  });
});

describe("mergeUpdateManifests", () => {
  it("keeps the later release date regardless of argument order", () => {
    const early = manifest({ releaseDate: "2026-03-07T10:32:14.587Z" });
    const late = manifest({
      releaseDate: "2026-03-07T10:36:07.540Z",
      files: [{ url: "Cadsense-1.2.3-arm64.exe", sha512: "arm64hash", size: 11 }],
    });

    assert.equal(mergeUpdateManifests(early, late, "Windows").releaseDate, late.releaseDate);
    assert.equal(mergeUpdateManifests(late, early, "Windows").releaseDate, late.releaseDate);
  });

  it("deduplicates an identical file entry present in both manifests", () => {
    const merged = mergeUpdateManifests(manifest(), manifest(), "Windows");
    assert.deepStrictEqual(merged.files, manifest().files);
  });

  it("rejects the same file url with a different hash or size", () => {
    const base = manifest();
    const differentHash = manifest({
      files: [{ url: "Cadsense-1.2.3-x64.exe", sha512: "other", size: 10 }],
    });
    const differentSize = manifest({
      files: [{ url: "Cadsense-1.2.3-x64.exe", sha512: "x64hash", size: 11 }],
    });

    assert.throws(
      () => mergeUpdateManifests(base, differentHash, "Windows"),
      "conflicting file entry for Cadsense-1.2.3-x64.exe",
    );
    assert.throws(
      () => mergeUpdateManifests(base, differentSize, "Windows"),
      "conflicting file entry for Cadsense-1.2.3-x64.exe",
    );
  });

  it("unions extras and rejects conflicting values, including false against true", () => {
    const merged = mergeUpdateManifests(
      manifest({ extras: { stagingPercentage: 25, isAdminRightsRequired: false } }),
      manifest({ extras: { isAdminRightsRequired: false, minimumSystemVersion: "10.15" } }),
      "Windows",
    );
    assert.deepStrictEqual(merged.extras, {
      stagingPercentage: 25,
      isAdminRightsRequired: false,
      minimumSystemVersion: "10.15",
    });

    assert.throws(
      () =>
        mergeUpdateManifests(
          manifest({ extras: { isAdminRightsRequired: false } }),
          manifest({ extras: { isAdminRightsRequired: true } }),
          "Windows",
        ),
      "conflicting 'isAdminRightsRequired' values ('false' vs 'true')",
    );
  });
});

describe("serializeUpdateManifest", () => {
  it("writes a manifest that parses back to the same value", () => {
    const original = manifest({
      version: "1.10",
      files: [
        { url: "Cadsense-1.10-x64.exe", sha512: "ab+/cd==", size: 10 },
        { url: "Cadsense-1.10-arm64.exe", sha512: "ef+/gh==", size: 11 },
      ],
      extras: {
        stagingPercentage: 25,
        isAdminRightsRequired: true,
        minimumSystemVersion: "10.10",
        note: "it's quoted",
      },
    });

    const serialized = serializeUpdateManifest(original, { platformLabel: "Windows" });

    assert.deepStrictEqual(parse(serialized), original);
    assert.isTrue(serialized.endsWith("\n"));
  });
});
