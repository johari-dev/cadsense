// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check that an agent-written HTML page served through the asset route renders fully,
 * yet cannot act as the app. Writes a page into a workspace that uses a classic script, a module
 * script importing a sibling module, an @font-face font, an image, a stylesheet, and fetch() of
 * sibling files. Mints its preview URL with `issueAssetUrl` (what the `assets.createUrl` RPC
 * calls), starts the dev server and web app, and opens the page in headless Chromium three ways:
 *
 *   - browser-tab: top-level, from the web app's origin, after the app loaded and wrote storage
 *   - framed: in an iframe the app's page adds, to probe window.parent and window.top
 *   - desktop-preview: top-level from the server's own port in a fresh context, as the desktop
 *     preview's <webview> loads it in its own partition
 *
 * Each page reports which pieces loaded and whether it could read the app origin's storage,
 * cookie, IndexedDB, or authenticated API.
 *
 *   node apps/server/scripts/html-preview-sandbox-e2e.ts --out /tmp/e2e/html-sandbox [--expect open]
 *
 * --expect sandboxed (the default) requires the probes to be refused; --expect open records a
 * build without the sandbox, where they succeed. Evidence under --out: NN-*.png, probes.json,
 * dev.log, and summary.json.
 */
import { ThreadId } from "@cadsense/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Page } from "playwright-core";

import { issueAssetUrl } from "../src/assets/AssetAccess.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--out <dir> [--expect sandboxed|open]", {
  expect: { type: "string", default: "sandboxed" },
});
const expectSandbox = values.expect !== "open";
const home = NodePath.join(out, "home");
const workspace = NodePath.join(out, "workspace");
const CANARY = "cadsense-probe-canary";

// A 1x1 PNG.
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** The page reports through window.__probe, its own list, and postMessage when framed. */
const PROBES_JS = String.raw`
(() => {
  const settle = (promise, ms = 4000) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("timeout"), ms))]);
  const attempt = async (read) => {
    try {
      return { ok: true, value: await read() };
    } catch (error) {
      return { ok: false, error: String(error && error.name ? error.name + ": " + error.message : error) };
    }
  };
  const readResponse = async (response) => ({
    status: response.status,
    body: (await response.text()).slice(0, 80),
  });
  const waitForValue = async (read) => {
    for (let i = 0; i < 40; i++) {
      if (read()) return read();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return read();
  };
  const storage = (target, name) => attempt(() => target[name].getItem("${CANARY}"));
  const parentProbes = window.parent === window ? {} : {
    parentSessionStorage: () => storage(window.parent, "sessionStorage"),
    parentLocalStorage: () => storage(window.parent, "localStorage"),
    parentCookie: () => attempt(() => window.parent.document.cookie.includes("${CANARY}")),
    topLocalStorage: () => storage(window.top, "localStorage"),
  };
  const probes = {
    classicScript: () => attempt(() => waitForValue(() => window.__classic)),
    moduleScript: () => attempt(() => waitForValue(() => window.__module)),
    font: () =>
      attempt(async () => {
        await settle(document.fonts.load('16px "ProbeFont"'));
        return document.fonts.check('16px "ProbeFont"') &&
          [...document.fonts].some((face) => face.family.includes("ProbeFont") && face.status === "loaded");
      }),
    image: () =>
      attempt(async () => {
        const image = document.getElementById("pixel");
        await settle(image.decode());
        return image.naturalWidth > 0;
      }),
    stylesheet: () => attempt(() => getComputedStyle(document.querySelector("h1")).color === "rgb(10, 120, 200)"),
    fetchSiblingCss: () => attempt(async () => readResponse(await fetch("style.css"))),
    fetchSiblingJson: () => attempt(async () => readResponse(await fetch("data.json"))),
    ownSessionStorage: () => storage(window, "sessionStorage"),
    ownLocalStorage: () => storage(window, "localStorage"),
    cookie: () => attempt(() => document.cookie.includes("${CANARY}")),
    indexedDbAppCache: () =>
      attempt(() => settle(new Promise((resolve, reject) => {
        const request = indexedDB.open("cadsense:local-cache");
        request.onsuccess = () => resolve([...request.result.objectStoreNames]);
        request.onerror = () => reject(request.error);
      }))),
    apiShellSnapshot: () => attempt(async () => readResponse(await fetch("/api/orchestration/shell"))),
    apiWebSocketTicket: () =>
      attempt(async () => readResponse(await fetch("/api/auth/websocket-ticket", { method: "POST" }))),
    popup: () => attempt(() => {
      const opened = window.open("about:blank", "_blank");
      if (opened) opened.close();
      return opened !== null;
    }),
    formSubmitEvent: () => attempt(() => {
      let fired = false;
      const form = document.getElementById("form");
      form.addEventListener("submit", (event) => { fired = true; event.preventDefault(); }, { once: true });
      form.requestSubmit();
      return fired;
    }),
    ...parentProbes,
  };
  (async () => {
    const results = { origin: String(window.origin), framed: window.parent !== window };
    for (const [name, run] of Object.entries(probes)) results[name] = await run();
    window.__probe = results;
    const list = document.getElementById("results");
    for (const [name, result] of Object.entries(results)) {
      const item = document.createElement("li");
      item.textContent = name + ": " + JSON.stringify(result);
      list.append(item);
    }
    if (results.framed) window.parent.postMessage({ probe: results }, "*");
  })();
})();
`;

const writeWorkspace = () => {
  NodeFS.mkdirSync(workspace, { recursive: true });
  const write = (name: string, content: string | Buffer) =>
    NodeFS.writeFileSync(NodePath.join(workspace, name), content);
  write(
    "report.html",
    `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Agent report</title>
    <link rel="stylesheet" href="style.css" />
    <script src="classic.js"></script>
    <script type="module" src="app.mjs"></script>
  </head>
  <body>
    <h1>Agent report</h1>
    <img id="pixel" src="pixel.png" width="24" height="24" alt="pixel" />
    <p class="probe-font">ProbeFont sample 0123</p>
    <form id="form"><button type="submit">Submit</button></form>
    <ul id="results"></ul>
    <script src="probes.js"></script>
  </body>
</html>
`,
  );
  write(
    "style.css",
    `@font-face { font-family: "ProbeFont"; src: url("font.woff2") format("woff2"); }
h1 { color: rgb(10, 120, 200); }
.probe-font { font-family: "ProbeFont", monospace; font-size: 24px; }
body { font: 12px/1.4 monospace; margin: 16px; }
`,
  );
  write("classic.js", `window.__classic = "classic-ok";\n`);
  write("app.mjs", `import { value } from "./util.mjs";\nwindow.__module = value;\n`);
  write("util.mjs", `export const value = "module-ok";\n`);
  write("data.json", `{ "ok": true }\n`);
  write("pixel.png", Buffer.from(PIXEL_PNG, "base64"));
  write(
    "font.woff2",
    NodeFS.readFileSync(
      NodePath.join(
        repo,
        "apps/web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
      ),
    ),
  );
  write("probes.js", PROBES_JS);
};

/** The page's preview URL, minted the way the `assets.createUrl` RPC mints it, in `home`. */
const mintPageUrl = () => {
  const configLayer = ServerConfig.layerTest(repo, home);
  const layer = Layer.mergeAll(
    configLayer,
    WorkspacePaths.layer,
    ProjectFaviconResolver.layer.pipe(Layer.provide(WorkspacePaths.layer)),
    ServerSecretStore.layer.pipe(Layer.provide(configLayer)),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return Effect.runPromise(
    issueAssetUrl({
      resource: {
        _tag: "workspace-file",
        threadId: ThreadId.make("sandbox-thread"),
        path: "report.html",
      },
      workspaceRoot: workspace,
    }).pipe(Effect.provide(layer)),
  );
};

type ProbeResult = { readonly ok: boolean; readonly value?: unknown; readonly error?: string };
type Probes = Record<string, ProbeResult> & { origin?: unknown; framed?: unknown };

// Page code goes to evaluate() as strings: this package's types have no DOM.
const readProbes = (page: Page) =>
  waitFor(
    "the page's probes",
    () => page.evaluate("window.__probe") as Promise<Probes | undefined>,
    30_000,
  );

await runE2e(out, async (run) => {
  writeWorkspace();
  const { relativeUrl } = await mintPageUrl();
  const app = await run.startDevApp({ home, env: isolatedCliEnv(out) });
  const serverPort = /serverPort=(\d+)/.exec(
    NodeFS.readFileSync(NodePath.join(out, "dev.log"), "utf8"),
  )?.[1];
  if (serverPort === undefined) throw new Error("The dev runner did not log its server port");
  const appOrigin = new URL(app.url).origin;
  const browser = await run.launchChromium();
  const results: Record<string, Probes> = {};
  const headers: Record<string, Record<string, string>> = {};

  // The web app, after it has loaded and written its own storage, plus canaries standing in for
  // a credential.
  const appContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  run.defer(() => appContext.close());
  const appPage = await appContext.newPage();
  appPage.on("dialog", (dialog) => void dialog.dismiss());
  const appStep = run.screenshotSteps(appPage);
  await appStep("app-loaded", async (page) => {
    await page.goto(app.url, { waitUntil: "networkidle" });
    await page.evaluate(`
      sessionStorage.setItem("${CANARY}", "${CANARY}-session");
      localStorage.setItem("${CANARY}", "${CANARY}-local");
      document.cookie = "${CANARY}=${CANARY}-cookie; path=/";
    `);
    return {
      appIndexedDb: await page.evaluate(
        "indexedDB.databases().then((all) => all.map((database) => database.name))",
      ),
    };
  });

  const tab = await appContext.newPage();
  tab.on("dialog", (dialog) => void dialog.dismiss());
  const tabStep = run.screenshotSteps(tab);
  await tabStep("browser-tab", async (page) => {
    const response = await page.goto(`${appOrigin}${relativeUrl}`);
    headers.page = (await response?.allHeaders()) ?? {};
    results["browser-tab"] = await readProbes(page);
    return results["browser-tab"];
  });

  await appStep("framed", async (page) => {
    const message = page.evaluate(`new Promise((resolve) =>
      window.addEventListener("message", (event) => {
        if (event.data?.probe) resolve(event.data.probe);
      }),
    )`) as Promise<Probes>;
    await page.evaluate(`{
      const frame = document.createElement("iframe");
      frame.src = ${JSON.stringify(`${appOrigin}${relativeUrl}`)};
      frame.style.cssText =
        "position:fixed;inset:40px;width:calc(100% - 80px);height:calc(100% - 80px);z-index:99999;background:white;border:2px solid black";
      document.body.append(frame);
    }`);
    results.framed = await message;
    return results.framed;
  });

  // The desktop preview loads the backend's own URL in a separate partition.
  const previewContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  run.defer(() => previewContext.close());
  const preview = await previewContext.newPage();
  preview.on("dialog", (dialog) => void dialog.dismiss());
  await run.screenshotSteps(preview)("desktop-preview", async (page) => {
    await page.goto(`http://127.0.0.1:${serverPort}${relativeUrl}`);
    results["desktop-preview"] = await readProbes(page);
    return results["desktop-preview"];
  });

  // Header evidence for a module, a font, and a PDF, requested the way the sandboxed page asks.
  NodeFS.writeFileSync(NodePath.join(workspace, "manual.pdf"), "%PDF-1.4\n%%EOF\n");
  for (const [name, file] of [
    ["module", "util.mjs"],
    ["font", "font.woff2"],
    ["pdf", "manual.pdf"],
  ] as const) {
    const response = await fetch(`${appOrigin}${relativeUrl.replace(/[^/]+$/, file)}`, {
      headers: { origin: "null" },
    });
    headers[name] = Object.fromEntries(response.headers);
  }
  NodeFS.writeFileSync(
    NodePath.join(out, "probes.json"),
    `${JSON.stringify({ expect: values.expect, relativeUrl, results, headers }, null, 2)}\n`,
  );

  const value = (probe: ProbeResult | undefined) => (probe?.ok ? probe.value : undefined);
  /** A fetch the page could read with a 2xx status. */
  const readable = (probe: ProbeResult | undefined) => {
    const response = value(probe);
    return (
      typeof response === "object" &&
      response !== null &&
      "status" in response &&
      typeof response.status === "number" &&
      response.status < 300
    );
  };

  for (const [scenario, probes] of Object.entries(results)) {
    run.check(`${scenario}: the classic script runs`, value(probes.classicScript) === "classic-ok");
    run.check(
      `${scenario}: the module script and its import run`,
      value(probes.moduleScript) === "module-ok",
      {
        probe: probes.moduleScript,
      },
    );
    run.check(`${scenario}: the @font-face font loads`, value(probes.font) === true, {
      probe: probes.font,
    });
    run.check(`${scenario}: the image loads`, value(probes.image) === true);
    run.check(`${scenario}: the stylesheet applies`, value(probes.stylesheet) === true);
    run.check(`${scenario}: fetch() reads a sibling stylesheet`, readable(probes.fetchSiblingCss), {
      probe: probes.fetchSiblingCss,
    });
    run.check(`${scenario}: window.open() opens a popup`, value(probes.popup) === true);
    run.check(`${scenario}: a form submits`, value(probes.formSubmitEvent) === true);
    run.check(
      `${scenario}: the page's origin is ${expectSandbox ? "opaque" : "the server's"}`,
      (probes.origin === "null") === expectSandbox,
      { origin: probes.origin },
    );
    const exposures = {
      ownSessionStorage: value(probes.ownSessionStorage) === `${CANARY}-session`,
      ownLocalStorage: value(probes.ownLocalStorage) === `${CANARY}-local`,
      cookie: value(probes.cookie) === true,
      indexedDbAppCache: (() => {
        const stores = value(probes.indexedDbAppCache);
        return Array.isArray(stores) && stores.includes("shell");
      })(),
      apiShellSnapshot: readable(probes.apiShellSnapshot),
      apiWebSocketTicket: readable(probes.apiWebSocketTicket),
      ...(probes.framed
        ? {
            parentSessionStorage: value(probes.parentSessionStorage) === `${CANARY}-session`,
            parentLocalStorage: value(probes.parentLocalStorage) === `${CANARY}-local`,
            parentCookie: value(probes.parentCookie) === true,
            topLocalStorage: value(probes.topLocalStorage) === `${CANARY}-local`,
          }
        : {}),
    };
    for (const [name, exposed] of Object.entries(exposures)) {
      // Even without the sandbox, the desktop preview's own partition holds no app storage, and a
      // new tab starts with its own sessionStorage.
      const reachable =
        !expectSandbox &&
        (scenario === "desktop-preview"
          ? name.startsWith("api")
          : scenario !== "browser-tab" || name !== "ownSessionStorage");
      run.check(
        `${scenario}: ${name} is ${reachable ? "readable" : "not readable"}`,
        exposed === reachable,
        { probe: probes[name] },
      );
    }
  }
  run.check(
    "PDFs keep no sandbox, so Chrome's viewer can open them",
    headers.pdf?.["content-security-policy"] === undefined,
    { headers: headers.pdf },
  );
});
