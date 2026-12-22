import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import packageJson from "./package.json" with { type: "json" };

// The bundle used to inline only workspace packages, leaving every third-party
// runtime dep external. External deps must exist on the real filesystem (the WSL
// backend runs plain `wsl.exe -- node`, which cannot read inside an asar), so the
// desktop build unpacked `**\/node_modules\/**` wholesale: 13,875 loose files to
// support 20 native binaries. NSIS install time tracks file count, not bytes.
//
// Inverted here — bundle everything except the packages that genuinely cannot be
// inlined. See scripts/lib/server-bundle-externals.ts for what earns an exemption.
import {
  isExternalServerDependency,
  shouldBundleServerDependency,
} from "../../scripts/lib/server-bundle-externals.ts";

export { shouldBundleServerDependency };

const serverBuildChannel = packageJson.version.includes("-nightly.") ? "nightly" : "latest";

export default mergeConfig(
  baseConfig,
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "node scripts/build.ts build",
          dependsOn: ["@cadsense/web#build"],
          cache: false,
        },
        "build:desktop-dev": {
          command: "vp pack",
          cache: false,
        },
      },
    },
    pack: {
      // FeatureScript previews and cad_checks passes run in worker threads with their own entries.
      // The FeatureScript worker reads the vendored std from dist/featurescript-std (see
      // FeatureScriptPreviews.ts).
      entry: {
        bin: "src/bin.ts",
        "featurescript-worker": "src/featurescript/FeatureScriptWorker.ts",
        "cad-checks-worker": "src/cad/CadChecksWorker.ts",
      },
      copy: [{ from: "../../packages/featurescript/std", to: "dist", rename: "featurescript-std" }],
      outDir: "dist",
      sourcemap: true,
      // V8 keeps every loaded module's source in memory, at two bytes per character when one
      // character is above U+00FF. Minifying halves the source and drops the comments, where most
      // of those characters were. Upstream T3 Code also sets `charset: "ascii"`, but the rolldown
      // in vite-plus 0.2.2 ignores it, so string literals still keep a few chunks two-byte.
      minify: true,
      clean: true,
      outputOptions: {
        // Error and service class names show up in logs and stack traces.
        keepNames: true,
      },
      deps: {
        // Both halves are required. `alwaysBundle` forces the JS dependencies in
        // (declared deps are external by default, which is what this change is
        // undoing). `neverBundle` forces the native packages out: returning
        // false from `alwaysBundle` only means "no opinion", so a transitive
        // dependency would still be bundled — which silently inlined
        // msgpackr-extract and its loader, losing native acceleration.
        alwaysBundle: shouldBundleServerDependency,
        neverBundle: (id: string) => isExternalServerDependency(id),
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: {
        __CADSENSE_BUILD_CHANNEL__: JSON.stringify(serverBuildChannel),
        // Cadsense's PostHog project key, from the release workflow's CADSENSE_POSTHOG_KEY secret.
        // Local and fork builds have none, so their bundles send no usage analytics. The key is
        // write-only, so shipping it inside the app is fine. See src/telemetry/AnalyticsService.ts.
        __CADSENSE_POSTHOG_KEY__: JSON.stringify(process.env.CADSENSE_POSTHOG_KEY ?? ""),
      },
    },
    test: {
      // The server suite exercises sqlite, temporary directories, and orchestration
      // runtimes heavily. Running files in parallel introduces load-sensitive flakes.
      fileParallelism: false,
      // Server integration tests exercise sqlite and orchestration together.
      // Under package-wide runs they can exceed the default budget on loaded CI hosts.
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
