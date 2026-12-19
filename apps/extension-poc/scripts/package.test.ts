/**
 * Ways packaging the extension for a release could fail, written before the code.
 *
 * The version (`extensionVersion`). Chrome takes one to four integers from 0 to 65535, with no
 * leading zeros, and the Web Store only accepts a version higher than the last one.
 *
 *  1. A stable release `1.2.3` does not become exactly `1.2.3`.
 *  2. A nightly `1.2.3-nightly.20261218.412` keeps its date (too big for Chrome) or loses its run
 *     number, so two nightlies of one base get the same version or go backwards.
 *  3. Another prerelease (`1.2.3-rc.1`) leaks letters into the version.
 *  4. A part over 65535, a leading zero, or text that is not a release version is accepted, and
 *     Chrome or the store refuses the package later.
 *  5. The readable name is lost, so nobody can tell which nightly is installed.
 *
 * The manifest (`packagedManifest`).
 *
 *  6. The store package keeps `key`. The Web Store refuses an upload with one.
 *  7. The sideload package loses `key`. Its ID then comes from its folder, and the native host,
 *     which allows one ID, refuses it.
 *  8. Any other field changes, or the manifest given in is changed in place.
 *
 * The files (`packageExtension`).
 *
 *  9. The zip lacks a file the manifest names (the worker, a content script, an icon, a page), and
 *     the broken package still ships.
 * 10. `manifest.json` is not at the zip's root, or paths use backslashes. The store refuses both.
 * 11. The zip carries the built manifest, not the stamped one.
 * 12. A file in the build is left out.
 * 13. The same build gives different bytes each time, so a checksum proves nothing.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";

import { extensionVersion, packageExtension, packagedManifest } from "./package.ts";

describe("extensionVersion", () => {
  it("1: keeps a stable version as it is", () => {
    expect(extensionVersion("1.2.3")).toEqual({ version: "1.2.3", versionName: "1.2.3" });
    expect(extensionVersion("0.0.0")).toEqual({ version: "0.0.0", versionName: "0.0.0" });
  });

  it("2, 5: gives a nightly its run number as the fourth part, and keeps its name", () => {
    expect(extensionVersion("1.2.3-nightly.20261218.412")).toEqual({
      version: "1.2.3.412",
      versionName: "1.2.3-nightly.20261218.412",
    });
  });

  it("3, 5: drops the tail of any other prerelease from the version only", () => {
    expect(extensionVersion("1.2.3-rc.1")).toEqual({ version: "1.2.3", versionName: "1.2.3-rc.1" });
  });

  it.each([
    "v1.2.3",
    "1.2",
    "1.2.3.4",
    "1.02.3",
    "1.2.65536",
    "1.2.3-nightly.20261218.65536",
    "1.2.3-nightly.20261218.012",
    "1.2.3-nightly.20261218",
    "latest",
    "",
  ])("4: refuses %j", (release) => {
    expect(() => extensionVersion(release)).toThrow(/release version/);
  });
});

const manifest = {
  manifest_version: 3,
  name: "Cadsense",
  version: "0.0.1",
  key: "PUBLICKEY",
  permissions: ["nativeMessaging", "storage"],
  action: { default_icon: { "16": "icons/icon-16.png" } },
  background: { service_worker: "background.js", type: "module" },
  content_scripts: [{ matches: ["https://cad.onshape.com/*"], js: ["content.js"] }],
  web_accessible_resources: [
    { resources: ["desktop.html", "assets/*"], matches: ["https://cad.onshape.com/*"] },
  ],
  icons: { "16": "icons/icon-16.png" },
};

describe("packagedManifest", () => {
  it("6: takes the key out of the store package", () => {
    const packed = packagedManifest(manifest, { release: "1.2.3", target: "store" });
    expect(packed).not.toHaveProperty("key");
  });

  it("7: keeps the key in the sideload package", () => {
    expect(packagedManifest(manifest, { release: "1.2.3", target: "sideload" })).toHaveProperty(
      "key",
      "PUBLICKEY",
    );
  });

  it("7: refuses a sideload package of a manifest with no key", () => {
    const { key: _key, ...keyless } = manifest;
    expect(() => packagedManifest(keyless, { release: "1.2.3", target: "sideload" })).toThrow(
      /needs the manifest's key/,
    );
  });

  it("5, 8: stamps the version and name, and changes nothing else", () => {
    const before = structuredClone(manifest);
    const packed = packagedManifest(manifest, {
      release: "1.2.3-nightly.20261218.412",
      target: "sideload",
    });
    expect(packed).toEqual({
      ...manifest,
      version: "1.2.3.412",
      version_name: "1.2.3-nightly.20261218.412",
    });
    expect(manifest).toEqual(before);
  });
});

/** A built extension in a new folder: `files` plus the manifest above. */
function build(files: Readonly<Record<string, string>>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-package-"));
  const distDir = NodePath.join(root, "dist");
  for (const [path, text] of Object.entries({
    "manifest.json": JSON.stringify(manifest),
    ...files,
  })) {
    const file = NodePath.join(distDir, ...path.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
  return { distDir, outDir: NodePath.join(root, "out") };
}

const complete = {
  "background.js": "// worker",
  "content.js": "// content",
  "desktop.html": "<!doctype html>",
  "icons/icon-16.png": "png",
  "assets/desktop-abc123.js": "// page",
};

describe("packageExtension", () => {
  it("10, 11, 12: zips every built file from the root, with the stamped manifest", () => {
    const { distDir, outDir } = build(complete);
    const result = packageExtension({ distDir, outDir, release: "1.2.3", target: "store" });

    expect(NodePath.basename(result.zipPath)).toBe("cadsense-extension-1.2.3-store.zip");
    const entries = unzipSync(NodeFS.readFileSync(result.zipPath));
    expect(Object.keys(entries).toSorted()).toEqual(
      ["manifest.json", ...Object.keys(complete)].toSorted(),
    );
    const packed: unknown = JSON.parse(strFromU8(entries["manifest.json"]!));
    expect(packed).toEqual(packagedManifest(manifest, { release: "1.2.3", target: "store" }));
    expect(strFromU8(entries["assets/desktop-abc123.js"]!)).toBe("// page");
    expect(result.files).toEqual(Object.keys(entries).toSorted());
  });

  it.each(["background.js", "content.js", "desktop.html", "icons/icon-16.png"])(
    "9: refuses a build without %s",
    (missing) => {
      const { [missing]: _left, ...files } = complete as Record<string, string>;
      const { distDir, outDir } = build(files);
      expect(() =>
        packageExtension({ distDir, outDir, release: "1.2.3", target: "store" }),
      ).toThrow(new RegExp(missing.replace(".", "\\.")));
      expect(NodeFS.existsSync(outDir) ? NodeFS.readdirSync(outDir) : []).toEqual([]);
    },
  );

  it("13: gives the same bytes for the same build", () => {
    const { distDir, outDir } = build(complete);
    const first = packageExtension({ distDir, outDir, release: "1.2.3", target: "sideload" });
    const bytes = NodeFS.readFileSync(first.zipPath);
    // A later write, with new file times on disk.
    for (const path of Object.keys(complete))
      NodeFS.utimesSync(NodePath.join(distDir, ...path.split("/")), new Date(), new Date());
    const second = packageExtension({ distDir, outDir, release: "1.2.3", target: "sideload" });
    expect(NodeFS.readFileSync(second.zipPath).equals(bytes)).toBe(true);
    expect(second.sha256).toBe(first.sha256);
    expect(second.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
