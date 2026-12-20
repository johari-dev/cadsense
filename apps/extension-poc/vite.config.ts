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
