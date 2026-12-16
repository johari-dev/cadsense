import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@cadsense/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter, HttpServerResponse } from "effect/unstable/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { assetRouteLayer, browserApiCorsLayer } from "../http.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { issueAssetUrl } from "./AssetAccess.ts";

const configLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "cadsense-asset-route-test-",
});
const servicesLayer = Layer.mergeAll(
  configLayer,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(Layer.provide(WorkspacePaths.layer)),
  ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
).pipe(Layer.provideMerge(NodeServices.layer));

/** A stand-in API route, to see what CORS the API answers a sandboxed page with. */
const API_PROBE_PATH = "/api/orchestration/shell";

/** The asset route as the server mounts it, with its CORS layer, answering real requests. */
const makeAssetApp = Effect.gen(function* () {
  const services = yield* Effect.context<
    ServerConfig.ServerConfig | ServerSecretStore.ServerSecretStore
  >();
  return HttpRouter.toWebHandler(
    Layer.mergeAll(
      assetRouteLayer,
      HttpRouter.add("GET", API_PROBE_PATH, HttpServerResponse.text("ok")),
    ).pipe(
      Layer.provideMerge(browserApiCorsLayer),
      Layer.provideMerge(Layer.succeedContext(services)),
      Layer.provideMerge(NodeHttpPlatform.layer.pipe(Layer.provide(NodeServices.layer))),
      Layer.provideMerge(servicesLayer),
    ),
    { disableLogger: true },
  );
});

/**
 * The file panel downloads a model after every preview, through the asset route. Failure modes:
 * models sent uncompressed (megabytes per edit over a remote link); a client that didn't ask for
 * gzip getting it anyway; already-compressed files (PNGs) compressed again; the decoded body
 * differing from the file.
 */
describe("asset route", () => {
  it.effect("gzips models for clients that accept it, and nothing else", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      // Repetitive like mesh data, and well over the compression threshold.
      const model = new Uint8Array(256 * 1024).map((_, i) => (i * 7) % 13);
      const modelId = "fspanel-1-00000000-0000-4000-8000-000000000001";
      yield* fileSystem.writeFile(path.join(config.attachmentsDir, `${modelId}.bin`), model);
      const imageId = "thread-1-00000000-0000-4000-8000-000000000002";
      yield* fileSystem.writeFile(path.join(config.attachmentsDir, `${imageId}.png`), model);
      const modelUrl = (yield* issueAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: modelId,
          fileName: "preview.glb",
          mimeType: "model/gltf-binary",
        },
      })).relativeUrl;
      const imageUrl = (yield* issueAssetUrl({
        resource: { _tag: "attachment", attachmentId: imageId },
      })).relativeUrl;

      const app = yield* makeAssetApp;
      const get = (url: string, encoding?: string) =>
        Effect.promise(() =>
          app.handler(
            new Request(`http://localhost${url}`, {
              headers: encoding ? { "accept-encoding": encoding } : {},
            }),
          ),
        );
      const bytes = (response: Response) =>
        Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));
      try {
        const gzipped = yield* get(modelUrl, "gzip, deflate, br");
        expect(gzipped.status).toBe(200);
        expect(gzipped.headers.get("content-encoding")).toBe("gzip");
        const packed = yield* bytes(gzipped);
        expect(packed.byteLength).toBeLessThan(model.byteLength / 10);
        const decoded = yield* Effect.promise(
          async () =>
            new Uint8Array(
              await new Response(
                new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
              ).arrayBuffer(),
            ),
        );
        expect(decoded).toEqual(model);

        const plain = yield* get(modelUrl);
        expect(plain.headers.get("content-encoding")).toBeNull();
        expect(yield* bytes(plain)).toEqual(model);

        const image = yield* get(imageUrl, "gzip");
        expect(image.headers.get("content-encoding")).toBeNull();
        expect(yield* bytes(image)).toEqual(model);
      } finally {
        yield* Effect.promise(() => app.dispose());
      }
    }).pipe(Effect.provide(servicesLayer)),
  );

  /**
   * Agent-written pages open from the server's own origin, which in the browser build is also the
   * web app's. Failure modes:
   *   - an HTML page served with no sandbox, or with `allow-same-origin`, so its script reads the
   *     app origin's storage and calls the API as the app
   *   - a sandbox that drops `allow-scripts` (previews go blank), or that lets the page or its
   *     popups escape (`allow-top-navigation`, `allow-popups-to-escape-sandbox`)
   *   - an uppercase or `.htm` name slipping past the check
   *   - the page's module, font, or fetched sibling sent without CORS, so the sandboxed page
   *     cannot load it
   *   - CORS that reflects `null` or the caller next to the credentials flag, so any sandboxed
   *     frame could make credentialed reads; or no `Vary: Origin`, so a cache hands one caller's
   *     answer to another
   *   - CORS leaking onto downloads, chat attachments, single-image tokens, or the API
   *   - an SVG, which can also carry script, losing its stricter policy
   *   - a stylesheet, module, font, or PDF picking up the page policy (Chrome's PDF viewer does
   *     not run in a sandboxed document)
   */
  it.effect("serves workspace HTML in an opaque origin that can still load its files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-asset-html-" });
      const page = "<script>document.title = sessionStorage.length</script>";
      const siblings = ["OLD.HTM", "app.mjs", "font.woff2", "report.css", "drawing.svg", "doc.pdf"];
      for (const name of ["report.html", "photo.png", ...siblings])
        yield* fileSystem.writeFileString(path.join(root, name), page);
      const workspaceUrl = (file: string) =>
        issueAssetUrl({
          resource: {
            _tag: "workspace-file",
            threadId: ThreadId.make("thread-1"),
            path: path.join(root, file),
          },
          workspaceRoot: root,
        }).pipe(Effect.map((issued) => issued.relativeUrl));
      const pageUrl = yield* workspaceUrl("report.html");
      const sibling = (name: string) => pageUrl.replace(/[^/]+$/, name);
      // A sandboxed page never loads single-image previews or chat attachments.
      const imageUrl = yield* workspaceUrl("photo.png");
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      const imageId = "thread-1-00000000-0000-4000-8000-000000000003";
      const uploadId = "thread-1-00000000-0000-4000-8000-000000000004-html";
      yield* fileSystem.writeFileString(path.join(config.attachmentsDir, `${imageId}.png`), page);
      yield* fileSystem.writeFileString(path.join(config.attachmentsDir, `${uploadId}.html`), page);
      const attachmentImageUrl = (yield* issueAssetUrl({
        resource: { _tag: "attachment", attachmentId: imageId },
      })).relativeUrl;
      const downloadUrl = (yield* issueAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId: uploadId,
          fileName: "upload.html",
          mimeType: "text/html",
        },
      })).relativeUrl;

      const app = yield* makeAssetApp;
      // A sandboxed page's requests carry `Origin: null`.
      const get = (url: string) =>
        Effect.promise(() =>
          app.handler(new Request(`http://localhost${url}`, { headers: { origin: "null" } })),
        );
      const sandboxFlags = (response: Response) =>
        response.headers
          .get("content-security-policy")
          ?.split(";")
          .map((directive) => directive.trim().split(/\s+/))
          .find(([name]) => name === "sandbox");
      try {
        for (const url of [pageUrl, sibling("OLD.HTM")]) {
          const html = yield* get(url);
          expect(html.status).toBe(200);
          expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(yield* Effect.promise(() => html.text())).toBe(page);
          // Scripts run; no flag hands back the server's origin or lets anything leave the sandbox.
          expect(sandboxFlags(html)).toEqual([
            "sandbox",
            "allow-scripts",
            "allow-forms",
            "allow-popups",
            "allow-modals",
            "allow-downloads",
          ]);
        }

        // What the page loads cross-origin: readable from the opaque origin, never with
        // credentials, and cached per Origin.
        for (const name of ["report.html", ...siblings]) {
          const response = yield* get(sibling(name));
          expect(response.status, name).toBe(200);
          expect(response.headers.get("access-control-allow-origin"), name).toBe("*");
          const vary = response.headers
            .get("vary")
            ?.toLowerCase()
            .split(/\s*,\s*/);
          expect(vary, name).toContain("origin");
        }

        const svg = yield* get(sibling("drawing.svg"));
        expect(svg.headers.get("content-security-policy")).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        for (const name of ["report.css", "app.mjs", "font.woff2", "doc.pdf"]) {
          const response = yield* get(sibling(name));
          expect(response.headers.get("content-security-policy"), name).toBeNull();
        }

        for (const url of [imageUrl, attachmentImageUrl, downloadUrl]) {
          const response = yield* get(url);
          expect(response.status, url).toBe(200);
          expect(response.headers.get("access-control-allow-origin"), url).toBeNull();
        }
        const download = yield* get(downloadUrl);
        expect(download.headers.get("content-disposition")).toBe(
          'attachment; filename="upload.html"',
        );
        expect(download.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

        // The API does not answer the sandboxed page's origin.
        const api = yield* get(API_PROBE_PATH);
        expect(api.status).toBe(200);
        expect(api.headers.get("access-control-allow-origin")).toBeNull();
      } finally {
        yield* Effect.promise(() => app.dispose());
      }
    }).pipe(Effect.provide(servicesLayer)),
  );
});
