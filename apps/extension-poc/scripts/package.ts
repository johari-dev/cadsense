/**
 * Packages the built extension (`dist/`, from `vp run build`) for a release: one zip per target,
 * with the release's version stamped into its manifest.
 *
 *   node scripts/package.ts --release 1.2.3 [--out release] [--target store] [--target sideload]
 *
 * Targets:
 * - `store`: what the Chrome Web Store takes. It has no `key`: the store refuses an upload with
 *   one, and gives the item its own ID.
 * - `sideload`: what "Load unpacked" takes after unzipping. It keeps `key`, so its ID is the one
 *   the native host allows (`BROWSER_EXTENSION_ID` in `@cadsense/contracts`).
 *
 * The release workflow runs this with the same version as the desktop build, so one release has
 * one extension. `scripts/verify-package.ts` then loads a zip in Chromium. It prints one JSON line
 * per zip: its path, SHA-256, version and files.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import { zipSync } from "fflate";

export const PACKAGE_TARGETS = ["store", "sideload"] as const;
export type PackageTarget = (typeof PACKAGE_TARGETS)[number];

/** The highest integer Chrome takes as one part of a version. */
const MAX_VERSION_PART = 65535;
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const NIGHTLY_TAIL = /^nightly\.\d{8}\.(\d+)$/;

/**
 * The manifest `version` and `version_name` for a Cadsense release version. Chrome takes one to
 * four integers, so a stable `1.2.3` stays, a nightly `1.2.3-nightly.<date>.<run>` becomes
 * `1.2.3.<run>` (later nightlies sort higher), and any other prerelease keeps `1.2.3`. The name
 * is the release version as written.
 */
export function extensionVersion(release: string): {
  readonly version: string;
  readonly versionName: string;
} {
  const refuse = (why: string) =>
    new Error(`"${release}" is not a release version the extension can carry: ${why}`);
  const match = RELEASE_VERSION.exec(release);
  if (!match) throw refuse("expected 1.2.3, 1.2.3-nightly.<date>.<run> or 1.2.3-<tag>.");
  const [, major = "", minor = "", patch = "", tail] = match;
  const parts = [major, minor, patch];
  if (tail?.startsWith("nightly")) {
    const run = NIGHTLY_TAIL.exec(tail)?.[1];
    if (run === undefined) throw refuse("a nightly needs its date and run number.");
    parts.push(run);
  }
  for (const part of parts) {
    if (String(Number(part)) !== part) throw refuse(`"${part}" has a leading zero.`);
    if (Number(part) > MAX_VERSION_PART)
      throw refuse(`"${part}" is over ${MAX_VERSION_PART}, the most Chrome takes.`);
  }
  return { version: parts.join("."), versionName: release };
}

type Manifest = Readonly<Record<string, unknown>>;

/**
 * The manifest a package ships: `manifest` with the release's version and name, and for the
 * store without its `key`.
 */
export function packagedManifest(
  manifest: Manifest,
  options: { readonly release: string; readonly target: PackageTarget },
): Manifest {
  const { version, versionName } = extensionVersion(options.release);
  const { key, ...withoutKey } = manifest;
  if (options.target === "sideload" && typeof key !== "string")
    throw new Error("A sideload package needs the manifest's key: it fixes the extension's ID.");
  return {
    ...(options.target === "sideload" ? manifest : withoutKey),
    version,
    version_name: versionName,
  };
}

const Paths = Schema.Array(Schema.String);
const Icons = Schema.Record(Schema.String, Schema.String);
/** The parts of a manifest that name files in the package. */
const ManifestFiles = Schema.Struct({
  background: Schema.optional(Schema.Struct({ service_worker: Schema.String })),
  content_scripts: Schema.optional(
    Schema.Array(Schema.Struct({ js: Schema.optional(Paths), css: Schema.optional(Paths) })),
  ),
  action: Schema.optional(Schema.Struct({ default_icon: Schema.optional(Icons) })),
  icons: Schema.optional(Icons),
  web_accessible_resources: Schema.optional(Schema.Array(Schema.Struct({ resources: Paths }))),
});
const decodeManifestFiles = Schema.decodeUnknownSync(ManifestFiles);
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Every file `manifest` names. Patterns such as `assets/*` name no one file. */
function manifestFiles(manifest: Manifest): ReadonlyArray<string> {
  const named = decodeManifestFiles(manifest);
  return [
    ...(named.background ? [named.background.service_worker] : []),
    ...(named.content_scripts ?? []).flatMap((script) => [
      ...(script.js ?? []),
      ...(script.css ?? []),
    ]),
    ...Object.values(named.action?.default_icon ?? {}),
    ...Object.values(named.icons ?? {}),
    ...(named.web_accessible_resources ?? []).flatMap((entry) => entry.resources),
  ].filter((path) => !path.includes("*"));
}

/** Every file under `directory`, as paths from it with forward slashes, sorted. */
function filesUnder(directory: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      NodePath.relative(directory, NodePath.join(entry.parentPath, entry.name))
        .split(NodePath.sep)
        .join("/"),
    )
    .toSorted();
}

/**
 * Every entry's time in the zip, so one build always gives the same bytes. Written in local
 * time, as the zip format stores it, so the bytes do not depend on the machine's time zone.
 */
const ZIP_ENTRY_TIME = new Date(1980, 0, 1);

/**
 * Writes `<outDir>/cadsense-extension-<release>-<target>.zip` from the built extension in
 * `distDir`: every built file at the zip's root, with the manifest stamped for the release. It
 * refuses a build that lacks a file its manifest names, and writes nothing then.
 */
export function packageExtension(options: {
  readonly distDir: string;
  readonly outDir: string;
  readonly release: string;
  readonly target: PackageTarget;
}) {
  const { distDir, outDir, release, target } = options;
  const manifest = packagedManifest(
    decodeManifest(NodeFS.readFileSync(NodePath.join(distDir, "manifest.json"), "utf8")),
    { release, target },
  );
  const files = filesUnder(distDir);
  const missing = manifestFiles(manifest).filter((path) => !files.includes(path));
  if (missing.length > 0)
    throw new Error(
      `The build in ${distDir} lacks files its manifest names: ${missing.join(", ")}. Run the build first.`,
    );

  const zip = zipSync(
    Object.fromEntries(
      files.map((path) => [
        path,
        path === "manifest.json"
          ? new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`)
          : NodeFS.readFileSync(NodePath.join(distDir, ...path.split("/"))),
      ]),
    ),
    { level: 9, mtime: ZIP_ENTRY_TIME },
  );
  NodeFS.mkdirSync(outDir, { recursive: true });
  const zipPath = NodePath.join(outDir, `cadsense-extension-${release}-${target}.zip`);
  NodeFS.writeFileSync(zipPath, zip);
  const { version, versionName } = extensionVersion(release);
  return {
    zipPath,
    sha256: NodeCrypto.createHash("sha256").update(zip).digest("hex"),
    target,
    version,
    versionName,
    files,
  };
}

if (import.meta.main) {
  const packageDir = NodePath.resolve(import.meta.dirname, "..");
  const { values } = NodeUtil.parseArgs({
    options: {
      release: { type: "string" },
      out: { type: "string", default: NodePath.join(packageDir, "release") },
      target: { type: "string", multiple: true, default: [...PACKAGE_TARGETS] },
    },
  });
  if (!values.release) throw new Error("Pass --release <version>, such as --release 1.2.3.");
  for (const name of values.target) {
    const target = PACKAGE_TARGETS.find((known) => known === name);
    if (!target) throw new Error(`Unknown --target ${name}. Use ${PACKAGE_TARGETS.join(" or ")}.`);
    console.log(
      JSON.stringify(
        packageExtension({
          distDir: NodePath.join(packageDir, "dist"),
          outDir: NodePath.resolve(values.out),
          release: values.release,
          target,
        }),
      ),
    );
  }
}
