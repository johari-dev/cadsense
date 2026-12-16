import { defineConfig } from "vite-plus";

// The content script, built into dist/content.js after the main build as one self-contained file:
// Chrome runs content scripts as classic scripts, which cannot import anything.
export default defineConfig({
  publicDir: false,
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
