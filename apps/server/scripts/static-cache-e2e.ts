// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off globalFetch:off
/**
 * End-to-end check and measurement of how the built server serves the web app's static files.
 * Starts a built server (`apps/server/dist/bin.mjs` by default, run `node apps/server/scripts/build.ts build`
 * first) on a fresh data directory and a free port, then:
 *
 *   1. checks the caching contract: index.html and SPA fallbacks revalidate (`no-cache` with an
 *      ETag that answers 304), hashed build assets listed in the Vite manifest are `immutable`,
 *      other files revalidate, content types and lengths are right, and `..` paths never reach
 *      files outside the static root
 *   2. records server memory (VmRSS from /proc, sampled every 5 ms) while 32 clients download the
 *      largest static file at once, uncompressed and with brotli
 *   3. loads the app three times in headless Chromium, over loopback and over a link throttled to
 *      20 Mbps with 40 ms latency (a remote browser on a LAN or tailnet): a first load in a fresh
 *      browser profile, then a repeat load in a new tab of that profile. It records bytes
 *      transferred, requests that reached the server (cache hits excluded, revalidations
 *      included), and the load event time.
 *
 * Point --server at another build to compare, for example a copy of the build before a change:
 *
 *   node apps/server/scripts/static-cache-e2e.ts --out .cadsense/e2e/static-cache-$(date +%s)
 *   node apps/server/scripts/static-cache-e2e.ts --server apps/server/.cadsense/static-before/bin.mjs --out ...
 *
 * Evidence goes under --out: summary.json (the checks), measurements.json (memory and each load),
 * server.log, and a screenshot of each load. The server gets empty CLI config folders under --out, so
 * no account on this machine is read.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type { CDPSession, Page } from "playwright-core";
import { isolatedCliEnv, parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { values, out } = parseE2eArgs("--out <dir> [--server <bin.mjs>]", {
  server: { type: "string" },
});
const serverBin = NodePath.resolve(
  values.server ?? NodePath.join(repo, "apps/server/dist/bin.mjs"),
);
const clientDir = NodePath.join(NodePath.dirname(serverBin), "client");
if (!NodeFS.existsSync(NodePath.join(clientDir, "index.html")))
  throw new Error(`${clientDir} has no index.html. Build the server and web app first.`);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const median = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address !== null && typeof address !== "string" ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

/** A GET or HEAD whose path goes on the wire as written; fetch would normalize `..` away. */
const rawRequest = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
) =>
  new Promise<{ status: number; headers: NodeHttp.IncomingHttpHeaders; bytes: number }>(
    (resolve, reject) => {
      const request = NodeHttp.request(
        { host: "127.0.0.1", port, path, method, headers, agent: false },
        (response) => {
          let bytes = 0;
          response.on("data", (chunk: Buffer) => (bytes += chunk.length));
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, bytes }),
          );
          response.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end();
    },
  );

const rssKiB = (pid: number) => {
  const status = NodeFS.readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? Number.NaN);
};

interface LoadMetrics {
  readonly requests: number;
  readonly networkRequests: number;
  readonly transferredBytes: number;
  readonly loadEventMs: number;
  /** "<status> <path>" for each request that reached the server. */
  readonly network: readonly string[];
}

/** Navigates `page` to `url` and sums what Chromium's network layer reports for that load. */
const measureLoad = async (page: Page, cdp: CDPSession, url: string): Promise<LoadMetrics> => {
  const requests = new Map<
    string,
    { path: string; fromCache: boolean; status: number; bytes: number }
  >();
  const entry = (id: string) => {
    let value = requests.get(id);
    if (!value) requests.set(id, (value = { path: "", fromCache: false, status: 0, bytes: 0 }));
    return value;
  };
  const origin = new URL(url).origin;
  const ours = new Set<string>();
  cdp.on("Network.requestWillBeSent", (event) => {
    if (!event.request.url.startsWith(origin)) return;
    ours.add(event.requestId);
    entry(event.requestId).path = new URL(event.request.url).pathname;
  });
  cdp.on("Network.requestServedFromCache", (event) => (entry(event.requestId).fromCache = true));
  cdp.on("Network.responseReceived", (event) => {
    const value = entry(event.requestId);
    value.status = event.response.status;
    if (event.response.fromDiskCache || event.response.fromPrefetchCache) value.fromCache = true;
  });
  cdp.on("Network.loadingFinished", (event) => {
    entry(event.requestId).bytes = event.encodedDataLength;
  });
  await page.goto(url, { waitUntil: "load" });
  // Lazy chunks start after the load event; give them time to settle.
  await page.waitForLoadState("networkidle").catch(() => {});
  // A string, because the server's tsconfig has no DOM types for the page's `performance`.
  const loadEventMs = Number(
    await page.evaluate<unknown>(`performance.getEntriesByType("navigation")[0]?.loadEventEnd`),
  );
  const own = [...requests].filter(([id]) => ours.has(id)).map(([, value]) => value);
  const network = own.filter((value) => !value.fromCache);
  return {
    requests: own.length,
    networkRequests: network.length,
    transferredBytes: network.reduce((sum, value) => sum + value.bytes, 0),
    loadEventMs: Math.round(loadEventMs),
    network: network.map((value) => `${value.status} ${value.path}`),
  };
};

const measurements: Record<string, unknown> = { server: serverBin };
const record = (name: string, value: unknown) => {
  measurements[name] = value;
  NodeFS.writeFileSync(
    NodePath.join(out, "measurements.json"),
    `${JSON.stringify(measurements, null, 2)}\n`,
  );
  console.log(name, value);
};

await runE2e(out, async (run) => {
  const port = await freePort();
  const logPath = NodePath.join(out, "server.log");
  const log = NodeFS.createWriteStream(logPath);
  const child = NodeChildProcess.spawn(
    process.execPath,
    [serverBin, "--port", String(port), "--base-dir", NodePath.join(out, "base")],
    { env: isolatedCliEnv(out), stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const capture = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    log.write(chunk);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  run.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(15_000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await new Promise<void>((resolve) => log.end(resolve));
  });
  await waitFor(
    `the server to listen (see ${logPath})`,
    () => {
      if (child.exitCode !== null) throw new Error(`The server exited. See ${logPath}`);
      return output.includes("Listening on") ? true : undefined;
    },
    60_000,
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error("The server has no pid");
  const url = `http://127.0.0.1:${port}/`;

  // 1. The caching contract.
  const indexHtml = NodeFS.readFileSync(NodePath.join(clientDir, "index.html"), "utf8");
  const entryScript = /src="\/(assets\/[^"]+\.js)"/.exec(indexHtml)?.[1];
  if (!entryScript) throw new Error("index.html names no entry script");
  const entrySize = NodeFS.statSync(NodePath.join(clientDir, entryScript)).size;
  const identity = { "accept-encoding": "identity" };

  const index = await rawRequest(port, "/", identity);
  run.check("index.html revalidates on every load", index.headers["cache-control"] === "no-cache", {
    status: index.status,
    cacheControl: index.headers["cache-control"],
    contentType: index.headers["content-type"],
  });
  run.check(
    "index.html keeps its HTML content type",
    index.status === 200 && index.headers["content-type"] === "text/html; charset=utf-8",
    { contentType: index.headers["content-type"] },
  );
  const etag = index.headers.etag;
  const revalidated = etag
    ? await rawRequest(port, "/", { ...identity, "if-none-match": etag })
    : undefined;
  run.check(
    "an unchanged index.html answers 304 with no body",
    revalidated?.status === 304 && revalidated.bytes === 0,
    {
      etag,
      status: revalidated?.status,
      bytes: revalidated?.bytes,
    },
  );

  const asset = await rawRequest(port, `/${entryScript}`, identity);
  run.check(
    "the hashed entry script is cached as immutable",
    asset.headers["cache-control"] === "public, max-age=31536000, immutable",
    { path: entryScript, cacheControl: asset.headers["cache-control"] },
  );
  run.check(
    "the entry script keeps its JavaScript content type and length",
    asset.status === 200 &&
      /javascript/.test(asset.headers["content-type"] ?? "") &&
      asset.bytes === entrySize,
    { contentType: asset.headers["content-type"], bytes: asset.bytes, size: entrySize },
  );
  const head = await rawRequest(port, `/${entryScript}`, identity, "HEAD");
  run.check(
    "HEAD on the entry script sends its length and no body",
    head.status === 200 && head.headers["content-length"] === String(entrySize) && head.bytes === 0,
    { status: head.status, contentLength: head.headers["content-length"], bytes: head.bytes },
  );

  for (const path of ["/favicon.ico", "/threads/example"]) {
    const response = await rawRequest(port, path, identity);
    run.check(
      `${path} is served and revalidates`,
      response.status === 200 && response.headers["cache-control"] === "no-cache",
      {
        status: response.status,
        cacheControl: response.headers["cache-control"],
        contentType: response.headers["content-type"],
      },
    );
  }

  // bin.mjs sits next to the static root. The URL parser drops plain `..` segments, so those
  // fall back to index.html; encoded ones reach the handler's own path checks and get 400.
  const outsideBytes = NodeFS.statSync(serverBin).size;
  for (const path of ["/../bin.mjs", "/assets/../../bin.mjs", "/..%2fbin.mjs", "/%2e%2e/bin.mjs"]) {
    const response = await rawRequest(port, path, identity);
    run.check(
      `${path} does not serve a file outside the static root`,
      response.status === 400 ||
        (response.status === 200 &&
          response.headers["content-type"]?.startsWith("text/html") === true &&
          response.bytes !== outsideBytes),
      {
        status: response.status,
        contentType: response.headers["content-type"],
        bytes: response.bytes,
      },
    );
  }

  // Time to download the entry script alone, the largest file on the page's critical path.
  for (const encoding of ["identity", "br"]) {
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const started = performance.now();
      await rawRequest(port, `/${entryScript}`, { "accept-encoding": encoding });
      times.push(performance.now() - started);
    }
    record(`entry-download-${encoding}`, {
      file: entryScript,
      fileBytes: entrySize,
      medianMs: Math.round(median(times) * 10) / 10,
    });
  }

  // 2. Server memory while it serves the largest static file to many clients at once.
  const assetsDir = NodePath.join(clientDir, "assets");
  const largest = NodeFS.readdirSync(assetsDir)
    .map((name) => ({ name, size: NodeFS.statSync(NodePath.join(assetsDir, name)).size }))
    .toSorted((a, b) => b.size - a.size)[0];
  if (!largest) throw new Error("No static assets to download");
  for (const encoding of ["identity", "br"]) {
    await sleep(1_000);
    const before = rssKiB(pid);
    let peak = before;
    const sampler = setInterval(() => (peak = Math.max(peak, rssKiB(pid))), 5);
    const started = Date.now();
    const downloads = await Promise.all(
      Array.from({ length: 32 }, () =>
        rawRequest(port, `/assets/${largest.name}`, { "accept-encoding": encoding }),
      ),
    );
    const ms = Date.now() - started;
    clearInterval(sampler);
    peak = Math.max(peak, rssKiB(pid));
    run.check(
      `32 ${encoding} downloads of the largest file all succeed`,
      downloads.every((response) => response.status === 200),
      { statuses: [...new Set(downloads.map((response) => response.status))] },
    );
    const observed = {
      file: largest.name,
      fileBytes: largest.size,
      concurrent: 32,
      rssBeforeMiB: Math.round(before / 1024),
      rssPeakMiB: Math.round(peak / 1024),
      rssGrowthMiB: Math.round((peak - before) / 1024),
      ms,
    };
    record(`memory-${encoding}`, observed);
  }

  // 3. First and repeat loads in headless Chromium.
  const browser = await run.launchChromium();
  const profiles = {
    loopback: undefined,
    "20mbps-40ms": { latency: 40, downloadThroughput: 2_500_000, uploadThroughput: 1_250_000 },
  } as const;
  const summarize = (results: readonly LoadMetrics[]) => ({
    requests: median(results.map((result) => result.requests)),
    networkRequests: median(results.map((result) => result.networkRequests)),
    transferredBytes: median(results.map((result) => result.transferredBytes)),
    loadEventMs: median(results.map((result) => result.loadEventMs)),
  });
  let firstRequests = 0;
  for (const [profile, conditions] of Object.entries(profiles)) {
    const first: LoadMetrics[] = [];
    const repeat: LoadMetrics[] = [];
    for (let round = 1; round <= 3; round++) {
      const context = await browser.newContext();
      for (const [label, results] of [
        ["first", first],
        ["repeat", repeat],
      ] as const) {
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        if (conditions)
          await cdp.send("Network.emulateNetworkConditions", { offline: false, ...conditions });
        const metrics = await measureLoad(page, cdp, url);
        results.push(metrics);
        const name = `${profile}-round${round}-${label}`;
        await page.screenshot({ path: NodePath.join(out, `${name}.png`) });
        record(name, metrics);
      }
      await context.close();
    }
    record(`${profile}-median-first`, summarize(first));
    record(`${profile}-median-repeat`, summarize(repeat));
    firstRequests = first[0]?.requests ?? 0;
  }
  run.check("the app loaded and requested its assets", firstRequests > 1, {
    requests: firstRequests,
  });
});
