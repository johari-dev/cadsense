import { defineConfig } from "vite-plus";

import { themeTokens } from "./vite.config.ts";

// The content script, built into dist/content.js after the main build as one self-contained file:
// Chrome runs content scripts as classic scripts, which cannot import anything.
export default defineConfig({
  publicDir: false,
  define: { __CADSENSE_THEME_TOKENS__: JSON.stringify(themeTokens) },
  build: {
    target: "esnext",
    emptyOutDir: false,
    lib: {
      entry: "src/content.ts",
      formats: ["iife"],
      name: "cadsenseContent",
      fileName: () => "content.js",
    },
  },
});
