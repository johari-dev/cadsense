import * as NodeFS from "node:fs";

import { defineConfig } from "vite-plus";

/**
 * The desktop app's color tokens (`--app-theme-*`), read from the UI kit's theme as CSS
 * declarations. The extension's own pages and its content script style their shells with them, as
 * `__CADSENSE_THEME_TOKENS__`. They cannot import `theme.css` itself: it needs Tailwind, and the
 * content script's styles go into the Onshape page.
 */
export const themeTokens = (
  NodeFS.readFileSync(new URL("../../packages/ui/src/theme.css", import.meta.url), "utf8").match(
    /--app-theme-[\w-]+:[^;]+;/g,
  ) ?? []
).join("");

export default defineConfig({
  base: "./",
  /**
   * The native host as one self-contained ES module, `dist-host/extension-host.mjs`
   * (`BROWSER_EXTENSION_HOST_BUNDLE` in contracts), written by `pnpm build:host`. The desktop
   * build ships it in the app's resources, and the app runs it with its own runtime
   * (`scripts/build-desktop-artifact.ts`, `NativeHostRegistration.ts` in the desktop app).
   */
  pack: {
    entry: { "extension-host": "host/host.ts" },
    outDir: "dist-host",
    format: "esm",
    platform: "node",
    outExtensions: () => ({ js: ".mjs" }),
    dts: false,
    clean: true,
    // Every package goes in: a browser starts the host from the app's resources, where no
    // node_modules is.
    deps: { alwaysBundle: () => true, onlyBundle: false },
    // The shipped host obeys none of the end-to-end runs' variables (see `e2eHooks` in host.ts).
    define: { __CADSENSE_HOST_E2E_HOOKS__: "false" },
    outputOptions: { keepNames: true },
  },
  define: { __CADSENSE_THEME_TOKENS__: JSON.stringify(themeTokens) },
  build: {
    target: "esnext",
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: ["desktop.html", "src/background.ts"],
      output: {
        // The manifest names the service worker, so it needs a fixed path.
        entryFileNames: (chunk) =>
          chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
