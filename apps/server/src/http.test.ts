import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpRouter } from "effect/unstable/http";
import { describe } from "vite-plus/test";

import * as ServerConfig from "./config.ts";

import {
  assetResponseHeaders,
  downloadContentDisposition,
  isLoopbackHostname,
  resolveDevRedirectUrl,
  staticAndDevRouteLayer,
} from "./http.ts";

describe("http dev routing", () => {
  it("treats localhost and loopback addresses as local", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
  });

  it("does not treat LAN addresses as local", () => {
    expect(isLoopbackHostname("192.168.86.35")).toBe(false);
    expect(isLoopbackHostname("10.0.0.24")).toBe(false);
    expect(isLoopbackHostname("example.local")).toBe(false);
  });

  it("preserves path and query when redirecting to the dev server", () => {
    const devUrl = new URL("http://127.0.0.1:5173/");
    const requestUrl = new URL("http://127.0.0.1:3774/settings/general?section=updates");

    expect(resolveDevRedirectUrl(devUrl, requestUrl)).toBe(
      "http://127.0.0.1:5173/settings/general?section=updates",
    );
  });
});

describe("assetResponseHeaders", () => {
  it("sandboxes SVG assets", () => {
    expect(assetResponseHeaders("/attachments/user-image.svg")).toMatchObject({
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
    expect(assetResponseHeaders("/attachments/user-image.SVG")).toHaveProperty(
      "Content-Security-Policy",
    );
  });

  it("does not apply document policy to raster images", () => {
    expect(assetResponseHeaders("/attachments/user-image.png")).toEqual({
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
  });

  it("serves inline videos with their declared mime type", () => {
    expect(
      assetResponseHeaders("/attachments/demo.bin", {
        mimeType: 'video/mp4; codecs="avc1.42E01E"',
      }),
    ).toEqual({
      "Cache-Control": "private, max-age=3600",
      "Content-Type": "video/mp4",
      "X-Content-Type-Options": "nosniff",
    });
  });
  it("serves glTF models with their declared type, so they can be compressed", () => {
    expect(
      assetResponseHeaders("/attachments/fspanel-1-model.bin", { mimeType: "model/gltf-binary" }),
    ).toEqual({
      "Cache-Control": "private, max-age=3600",
      "Content-Type": "model/gltf-binary",
      "X-Content-Type-Options": "nosniff",
    });
    // Only that type: other declared types still fall back to the file's own.
    expect(
      assetResponseHeaders("/attachments/page.bin", { mimeType: "text/html" })["Content-Type"],
    ).toBeUndefined();
  });

  it("declares utf-8 for HTML assets so non-ASCII content renders correctly", () => {
    expect(assetResponseHeaders("/workspace/page.html")).toHaveProperty(
      "Content-Type",
      "text/html; charset=utf-8",
    );
    expect(assetResponseHeaders("/workspace/PAGE.HTM")).toHaveProperty(
      "Content-Type",
      "text/html; charset=utf-8",
    );
  });

  it("downloads uploaded documents without executing their content", () => {
    expect(assetResponseHeaders("/attachments/upload.html", { download: true })).toMatchObject({
      "Content-Disposition": "attachment",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/octet-stream",
    });
  });

  it("serves the real filename and mime type when the claims carry them", () => {
    expect(
      assetResponseHeaders("/attachments/thread-1-abc-pdf.pdf", {
        download: true,
        fileName: "Q3 report.pdf",
        mimeType: "application/pdf",
      }),
    ).toMatchObject({
      "Content-Disposition": 'attachment; filename="Q3 report.pdf"',
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/pdf",
    });
  });

  it("keeps renderable mime types as octet-stream downloads", () => {
    for (const mimeType of [
      "text/html",
      "text/xml",
      "image/svg+xml",
      "application/xhtml+xml",
      "application/rss+xml",
      "APPLICATION/XML",
      "IMAGE/SVG+XML",
      "application/xml-dtd",
      "application/xml-external-parsed-entity",
      "not a mime",
    ]) {
      expect(
        assetResponseHeaders("/attachments/upload.bin", { download: true, mimeType }),
      ).toHaveProperty("Content-Type", "application/octet-stream");
    }
  });

  it("preserves official Office Open XML mime types", () => {
    for (const mimeType of [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ]) {
      expect(
        assetResponseHeaders("/attachments/upload.bin", { download: true, mimeType }),
      ).toHaveProperty("Content-Type", mimeType);
    }
  });
});

describe("downloadContentDisposition", () => {
  it("quotes plain names and strips quotes and control characters", () => {
    expect(downloadContentDisposition("report.pdf")).toBe('attachment; filename="report.pdf"');
    expect(downloadContentDisposition('we"ird\n.pdf')).toBe('attachment; filename="we_ird_.pdf"');
  });

  it("adds an RFC 5987 encoded name for non-ASCII filenames", () => {
    expect(downloadContentDisposition("répört.pdf")).toBe(
      `attachment; filename="r_p_rt.pdf"; filename*=UTF-8''r%C3%A9p%C3%B6rt.pdf`,
    );
    expect(downloadContentDisposition("résumé'(*).pdf")).toBe(
      `attachment; filename="r_sum_'(*).pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%27%28%2A%29.pdf`,
    );
  });

  it("does not throw on unpaired surrogates in the filename", () => {
    expect(downloadContentDisposition("bad\ud800name.pdf")).toBe(
      `attachment; filename="bad_name.pdf"; filename*=UTF-8''bad%EF%BF%BDname.pdf`,
    );
  });
});

describe("static file route", () => {
  /** A static dir holding the app shell, with a file beside it that must stay unreachable. */
  const withStaticApp = <A, E>(
    use: (get: (pathname: string) => Effect.Effect<Response>) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cadsense-static-" });
      const staticDir = path.join(root, "client");
      yield* fileSystem.makeDirectory(path.join(staticDir, "assets"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(staticDir, "index.html"), "<p>shell</p>");
      yield* fileSystem.writeFileString(path.join(staticDir, "assets", "app.js"), "app()");
      yield* fileSystem.writeFileString(path.join(staticDir, "release notes.txt"), "notes");
      yield* fileSystem.writeFileString(path.join(root, "secret.txt"), "secret");
      const config = { ...(yield* ServerConfig.ServerConfig), staticDir };
      const app = HttpRouter.toWebHandler(
        staticAndDevRouteLayer.pipe(
          Layer.provideMerge(ServerConfig.layer(config)),
          Layer.provideMerge(NodeHttpPlatform.layer.pipe(Layer.provide(NodeServices.layer))),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      );
      return yield* use((pathname) =>
        Effect.promise(() => app.handler(new Request(`http://app.test${pathname}`))),
      ).pipe(Effect.ensuring(Effect.promise(() => app.dispose())));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "cadsense-static-route-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.scoped,
    );
  const text = (response: Response) => Effect.promise(() => response.text());

  it.effect("serves files and falls back to the app shell for client routes", () =>
    withStaticApp((get) =>
      Effect.gen(function* () {
        const script = yield* get("/assets/app.js");
        expect(script.headers.get("content-type")).toContain("javascript");
        expect(yield* text(script)).toBe("app()");
        expect(yield* text(yield* get("/"))).toBe("<p>shell</p>");
        expect(yield* text(yield* get("/projects/42"))).toBe("<p>shell</p>");
      }),
    ),
  );

  it.effect("serves a file whose name is percent-encoded in the URL", () =>
    withStaticApp((get) =>
      Effect.gen(function* () {
        const response = yield* get("/release%20notes.txt");
        expect(response.status).toBe(200);
        expect(yield* text(response)).toBe("notes");
      }),
    ),
  );

  it.effect("rejects encoded traversal instead of resolving it", () =>
    withStaticApp((get) =>
      Effect.gen(function* () {
        for (const pathname of [
          "/%2e%2e%2fsecret.txt",
          "/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
          "/..%5c..%5csecret.txt",
          "/assets/%00.js",
        ]) {
          const response = yield* get(pathname);
          expect(yield* text(response), pathname).not.toBe("secret");
          expect(response.status, pathname).toBe(400);
        }
        // The router refuses a malformed escape before the route runs.
        const malformed = yield* get("/assets/%E0%A4%A.js");
        expect(malformed.status).toBeGreaterThanOrEqual(400);
        expect(malformed.status).toBeLessThan(500);
      }),
    ),
  );
});
