// @effect-diagnostics nodeBuiltinImport:off
/**
 * Who may reach the server and who may frame its pages, through real requests to the router.
 *
 * Ways this can fail, written before the tests:
 * 1. A loopback-bound server answers a DNS-rebinding page: a request whose Host is a DNS name
 *    other than localhost reaches a route.
 * 2. The check refuses the addresses users really use: 127.0.0.1, localhost, an IP literal such as
 *    a Tailscale address.
 * 3. A server bound to another address (WSL binds 0.0.0.0 and is reached by name) gets refused.
 * 4. The app's HTML goes out without its frame-ancestors policy, or the policy admits any
 *    extension or any Onshape host.
 * 5. Non-HTML files carry the HTML policy.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BROWSER_EXTENSION_ID } from "@cadsense/contracts";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/unstable/http";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { layerTest, ServerConfig } from "./config.ts";
import { browserAccessLayer, staticAndDevRouteLayer } from "./http.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const ping = HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong"));

/** A router with `routes`, the access layer, and a test config with `overrides`. */
function handler(
  routes: typeof ping | typeof staticAndDevRouteLayer,
  overrides: Partial<Pick<ServerConfig["Service"], "host" | "staticDir">>,
) {
  const config = Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig;
      return { ...base, ...overrides };
    }),
  ).pipe(
    Layer.provide(layerTest(process.cwd(), { prefix: "cadsense-http-access-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(routes, browserAccessLayer).pipe(Layer.provideMerge(config)),
    { disableLogger: true },
  );
  disposers.push(() => app.dispose());
  return (host: string, path = "/ping") =>
    app.handler(new Request(`http://${host}${path}`, { headers: { host } }));
}

describe("loopback Host check", () => {
  it("refuses a DNS name on a loopback-bound server (1)", async () => {
    const request = handler(ping, { host: "127.0.0.1" });
    for (const host of ["attacker.example", "127.0.0.1.attacker.example"]) {
      const response = await request(host);
      expect(response.status).toBe(421);
    }
  });

  it("answers loopback names and IP literals (2)", async () => {
    const request = handler(ping, { host: "127.0.0.1" });
    for (const host of ["127.0.0.1:3773", "localhost:3773", "[::1]:3773", "100.64.0.1:3773"]) {
      const response = await request(host);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pong");
    }
  });

  it("does not check a server bound to another address (3)", async () => {
    const request = handler(ping, { host: "0.0.0.0" });
    expect((await request("my-machine.example")).status).toBe(200);
  });
});

describe("frame-ancestors on the app's pages", () => {
  it("sends the policy on HTML only, naming this extension and cad.onshape.com (4, 5)", async () => {
    const staticDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-static-"));
    NodeFS.writeFileSync(NodePath.join(staticDir, "index.html"), "<!doctype html><p>app</p>");
    NodeFS.writeFileSync(NodePath.join(staticDir, "a.js"), "export {};");
    disposers.push(async () => NodeFS.rmSync(staticDir, { recursive: true, force: true }));
    const request = handler(staticAndDevRouteLayer, { host: "127.0.0.1", staticDir });

    for (const path of ["/", "/settings/general"]) {
      const page = await request("127.0.0.1:3773", path);
      expect(page.status).toBe(200);
      const policy = page.headers.get("content-security-policy") ?? "";
      expect(policy).toBe(
        `frame-ancestors 'self' chrome-extension://${BROWSER_EXTENSION_ID} https://cad.onshape.com`,
      );
    }
    const script = await request("127.0.0.1:3773", "/a.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-security-policy")).toBeNull();
  });
});
