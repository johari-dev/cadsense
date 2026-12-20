// End-to-end check of which release each update channel is offered, through electron-updater's
// own provider factory and GitHub provider, against a fake GitHub that serves the releases feed,
// the latest-release API, and the channel files. Covers nightly builds before and after the
// first stable release, and that the stable channel never sees nightlies.
//
//   node apps/desktop/scripts/nightly-update-feed-e2e.mjs --out .cadsense/e2e/nightly-feed-$(date +%s)
//
// Writes summary.json (each scenario's offered version, download URLs, and GitHub requests) to --out.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { updateFeedForChannel } from "../src/electron/NightlyUpdateProvider.ts";

const require = NodeModule.createRequire(import.meta.url);
const { createClient } = require("electron-updater/out/providerFactory.js");
const updaterRequire = NodeModule.createRequire(
  require.resolve("electron-updater/out/providerFactory.js"),
);
const { HttpExecutor } = updaterRequire("builder-util-runtime");
const semver = updaterRequire("semver");

const { values } = NodeUtil.parseArgs({ options: { out: { type: "string" } } });
const outDir = NodePath.resolve(values.out ?? `.cadsense/e2e/nightly-update-feed-${Date.now()}`);

// Plain Node HTTP in place of Electron's net module, which needs a running Electron app.
class NodeHttpExecutor extends HttpExecutor {
  createRequest(options, callback) {
    return NodeHttp.request(options, callback);
  }
}

const OWNER = "johari-dev";
const REPO = "cadsense";

/** A release as the fake GitHub serves it. `files` maps a channel file name to its version. */
const release = (tag, files) => ({ tag, files });
const nightlyRelease = (version) => release(`v${version}`, { "nightly-mac.yml": version });
const stableRelease = (version) => release(`v${version}`, { "latest-mac.yml": version });

const channelFile = (version) =>
  [
    `version: ${version}`,
    "files:",
    `  - url: Cadsense-${version}-arm64.zip`,
    "    sha512: AAAA",
    "    size: 1",
    `path: Cadsense-${version}-arm64.zip`,
    "sha512: AAAA",
    "releaseDate: '2026-12-20T00:00:00.000Z'",
    "",
  ].join("\n");

// Serves `releases` (newest first) the way github.com and its API do for these requests.
async function startFakeGitHub({ releases, failingFiles = [] }) {
  const requests = [];
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    requests.push({ path: url.pathname, updaterHeader: request.headers["x-updater-test"] ?? null });
    const send = (status, body, type = "text/plain") => {
      response.writeHead(status, { "content-type": type });
      response.end(body);
    };

    if (url.pathname === `/${OWNER}/${REPO}/releases.atom`) {
      const entries = releases
        .map(
          ({ tag }) =>
            `<entry><id>${tag}</id><updated>2026-12-20T00:00:00Z</updated>` +
            `<link rel="alternate" type="text/html" href="https://github.com/${OWNER}/${REPO}/releases/tag/${tag}"/>` +
            `<title>${tag}</title><content type="html">notes for ${tag}</content></entry>`,
        )
        .join("");
      return send(
        200,
        `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`,
      );
    }

    if (url.pathname === `/api/v3/repos/${OWNER}/${REPO}/releases/latest`) {
      // GitHub's latest release skips prereleases, and every release with a hyphen is one here.
      const stable = releases.find(({ tag }) => /^v\d+\.\d+\.\d+$/.test(tag));
      return stable
        ? send(200, JSON.stringify({ tag_name: stable.tag }), "application/json")
        : send(404, JSON.stringify({ message: "Not Found" }), "application/json");
    }

    const download = new RegExp(`^/${OWNER}/${REPO}/releases/download/([^/]+)/([^/]+)$`).exec(
      url.pathname,
    );
    if (download) {
      const [, tag, file] = download;
      if (failingFiles.includes(`${tag}/${file}`)) return send(500, "server error");
      const version = releases.find((entry) => entry.tag === tag)?.files[file];
      return version ? send(200, channelFile(version)) : send(404, "Not Found");
    }
    send(404, "Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { port, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

// Asks the feed for `channel`, as an app at `currentVersion` would, and reports what it offers.
async function offeredRelease({ channel, currentVersion, github }) {
  const feed = updateFeedForChannel(
    { owner: OWNER, repo: REPO, host: `127.0.0.1:${github.port}`, protocol: "http" },
    channel,
  );
  // The fields electron-updater's GitHub provider reads from its AppUpdater.
  const updater = {
    channel,
    allowPrerelease: channel === "nightly",
    currentVersion: semver.parse(currentVersion),
    fullChangelog: channel === "nightly",
  };
  const provider = createClient(feed, updater, {
    isUseMultipleRangeRequest: false,
    platform: "darwin",
    executor: new NodeHttpExecutor(),
  });
  // electron-updater sets headers on the provider it holds before every check.
  provider.setRequestHeaders({ "x-updater-test": "1" });
  try {
    const info = await provider.getLatestVersion();
    return {
      multiRangeRequests: provider.isUseMultipleRangeRequest,
      version: info.version,
      downloads: provider.resolveFiles(info).map((file) => file.url.href),
    };
  } catch (error) {
    return { error: `${error.code ?? error.name}: ${String(error.message).split("\n")[0]}` };
  }
}

const n19 = "0.0.1-nightly.20261220.19";
const n20 = "0.0.1-nightly.20261221.20";
const n21 = "0.1.1-nightly.20261223.21";

const scenarios = [
  {
    name: "before the first stable release, nightly builds get the newest nightly",
    releases: [release("desktop-preview", {}), nightlyRelease(n20), nightlyRelease(n19)],
    channel: "nightly",
    currentVersion: n19,
    expect: { version: n20, downloadTag: `v${n20}` },
  },
  {
    name: "the first stable release reaches nightly builds",
    releases: [stableRelease("0.1.0"), nightlyRelease(n20), nightlyRelease(n19)],
    channel: "nightly",
    currentVersion: n20,
    expect: { version: "0.1.0", downloadTag: "v0.1.0" },
  },
  {
    name: "a pinned nightly user on the stable build gets the next nightly",
    releases: [nightlyRelease(n21), stableRelease("0.1.0"), nightlyRelease(n20)],
    channel: "nightly",
    currentVersion: "0.1.0",
    expect: { version: n21, downloadTag: `v${n21}` },
  },
  {
    name: "an older nightly never replaces a newer stable on the nightly channel",
    releases: [stableRelease("0.1.0"), nightlyRelease(n20)],
    channel: "nightly",
    currentVersion: "0.1.0",
    expect: { version: "0.1.0", downloadTag: "v0.1.0" },
  },
  {
    name: "a failed nightly lookup is an error, not a fallback to an older stable",
    releases: [nightlyRelease(n21), stableRelease("0.1.0")],
    failingFiles: [`v${n21}/nightly-mac.yml`],
    channel: "nightly",
    currentVersion: n21,
    expect: { error: true },
  },
  {
    name: "the stable channel ignores nightlies",
    releases: [nightlyRelease(n21), stableRelease("0.1.0"), nightlyRelease(n20)],
    channel: "latest",
    currentVersion: "0.0.9",
    expect: { version: "0.1.0", downloadTag: "v0.1.0" },
  },
];

const results = [];
for (const scenario of scenarios) {
  const github = await startFakeGitHub(scenario);
  const offered = await offeredRelease({ ...scenario, github });
  await github.close();
  const everyRequestHadHeaders = github.requests.every((entry) => entry.updaterHeader === "1");
  const pass = scenario.expect.error
    ? offered.error !== undefined
    : everyRequestHadHeaders &&
      offered.multiRangeRequests === false &&
      offered.version === scenario.expect.version &&
      offered.downloads.length > 0 &&
      offered.downloads.every((url) =>
        url.includes(`/releases/download/${scenario.expect.downloadTag}/`),
      );
  results.push({
    name: scenario.name,
    pass,
    expect: scenario.expect,
    offered,
    requests: github.requests,
  });
  console.log(
    `${pass ? "PASS" : "FAIL"} ${scenario.name}${pass ? "" : ` -> ${JSON.stringify(offered)}`}`,
  );
}

NodeFS.mkdirSync(outDir, { recursive: true });
const ok = results.every((result) => result.pass);
NodeFS.writeFileSync(
  NodePath.join(outDir, "summary.json"),
  `${JSON.stringify({ ok, results }, null, 2)}\n`,
);
console.log(
  `${ok ? "Passed" : "Failed"} ${results.filter((r) => r.pass).length}/${results.length}. Evidence in ${outDir}`,
);
process.exitCode = ok ? 0 : 1;
