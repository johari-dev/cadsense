import { defineConfig } from "vite-plus";

// Builds the unpacked extension into dist/. `public/` holds the manifest. The content script is
// built apart, by `vite.content.config.ts`: Chrome runs it as a classic script, which cannot import
// a chunk it would otherwise share with the pages.
export default defineConfig({
  base: "./",
  build: {
    target: "esnext",
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: [
        "panel.html",
        "app.html",
        "desktop.html",
        "viewer.html",
        "sandbox.html",
        "src/background.ts",
      ],
      output: {
        // The manifest names the service worker, so it needs a fixed path.
        entryFileNames: (chunk) =>
          chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
