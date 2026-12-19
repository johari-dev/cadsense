/**
 * PROTOTYPE. End-to-end run of the host's attach mode: the extension and the Cadsense desktop
 * app on one server and one database. Chromium loads the built extension with the native host
 * registered the way the desktop app registers it (`--runtime-file`, no data folder of its own),
 * and this script stands in for the desktop app. Run `pnpm build` here and
 * `pnpm --filter @cadsense/web build` first. `e2e-desktop.ts` is the run of the host's other
 * mode, standalone.
 *
 *   node scripts/e2e-attach.ts --onshape-url <public Onshape tab url>
 *                              [--onshape-configuration <a configuration of that tab>]
 *                              [--out <dir>] [--file <cad file>] [--only turn-sync|host-upgrade]
 *
 * `pnpm e2e:attach` passes a public document. Without `--onshape-url` the run stops at once: the
 * relay is half of what attach mode is for, and a run that skipped it would pass without it.
 * `--onshape-configuration` is a second configuration of that tab, as Onshape writes one in a
 * link's `configuration` parameter. Its default is one of `pnpm e2e:attach`'s document.
 * `--only turn-sync` runs steps 9 and 10 alone, which have a browser and a base dir of their own,
 * and `--only host-upgrade` step 11 alone, likewise.
 *
 * The real desktop app is Electron and needs a display, so the stand-in does what the desktop
 * does for its server and nothing else: it starts `apps/server/src/bin.ts` with the desktop's
 * bootstrap envelope on file descriptor 3 (`DesktopBackendConfiguration.ts`: port, base dir,
 * host, token, and no relay), on a new base dir under --out, and once the server answers it
 * publishes `<base dir>/runtime/server.json` as `DesktopServerRuntimeFile.ts` does. Stopping the
 * stand-in removes the file and stops the server, as closing the desktop does. Everything else is
 * real: the server, the web app, the host, the extension, the Onshape page.
 *
 * What it proves, in this order:
 *
 * 0. The browser's relay, in a browser and a base dir of their own, with no toolbar page and no
 *    sidebar. The host starts with the browser, with no tab open and no desktop running. The
 *    desktop starts after it and gets the relay from that host, which watched its runtime file.
 *    The browser then opens an Onshape document tab. A model for the document, made in a plain
 *    tab on the server's address as the desktop app makes it, is read through the relay, and the
 *    extension's background makes the read, not the tab. Then the reads the server makes for that
 *    model keep working (`regressions` below):
 *    - with the Onshape tab frozen, as Chromium freezes a hidden tab,
 *    - while the Onshape tab reloads: the host neither exits nor takes its relay back,
 *    - with no Onshape tab open at all: the host stays, with its relay.
 *    When the browser closes, the host takes its relay back and exits.
 *
 *    Failure modes these checks are for, written before the code:
 *    - A call goes to an Onshape tab that is frozen, and never comes back: the server waits out
 *      its deadline, and the sync fails with "The Onshape tab in your browser did not answer".
 *    - A call that names no document goes to the oldest Onshape tab, which is frozen, though the
 *      right tab is in front.
 *    - With no Onshape tab open, the browser has nothing to make the call with, and the server
 *      is told `no-tab`.
 *    - The host is let go when the last tab goes, so a reload, or a moment with no tab, takes the
 *      relay from the server for seconds, and a sync in that gap fails.
 *    - The host starts only for a tab or a page, so a desktop that starts with only a browser
 *      open never gets a relay.
 *    - The host never exits, and its relay stays at the server after the browser has closed.
 * 1. With no desktop running, the toolbar page and the Onshape sidebar show the "Cadsense desktop
 *    isn't running" card. After the stand-in starts, Try again reaches the app.
 *    The page runs on a credential the server issued for it, not the runtime file's token, and
 *    the relay route refuses that credential.
 * 2. A model and a thread made in a plain browser tab on the server's own address (the "desktop")
 *    show in the extension's toolbar page and in the Onshape sidebar's Threads tab. The
 *    extension's API calls go to the runtime file's address.
 * 3. The attached server reads the Onshape document through the browser's relay. The host's log
 *    names the relayed call, so the relay it registered with the server works. The model the
 *    sidebar makes for the document shows in the "desktop" tab, too. That model reads Onshape
 *    through the browser only (`onshapeProjectAccess`), and its operations ran through the
 *    browser, on no key.
 * 4. The desktop's server stops and starts again on the same port with the same token, as the
 *    desktop restarts a server process that crashed. No page asks the host anything, the host
 *    gives the new server its relay because the desktop wrote its file, and the new server's
 *    read of the document goes through the relay. The new server has forgotten the page's
 *    credential, and the page gets a new one that works.
 *    Then this script holds a read in the background until the server's deadline of a minute
 *    has passed: the host hears that the server stopped waiting, and the background's fetch is
 *    aborted. Then the host is killed while a read is held in the background. That fetch is
 *    aborted too, and no host gets an answer to it. The background starts a new host, which
 *    gives the server its relay, and the next read goes through the new host, under another id.
 * 5. The desktop closes: an open page ends on the card, and so does a page whose frame never got
 *    the app. It starts again on another port with another token: Try again reaches the new
 *    server, with the same models, and that server's read of the document goes through the relay.
 *    From start to end the host has started no process: every server here is the stand-in's.
 * 6. The extension's own page asks the server nothing, idle or not. It learns that the server is
 *    gone from the app it frames. An open page left alone for 20 seconds sends no request that
 *    asks whether the server is there. And no token a stand-in desktop ran with reached the
 *    browser: none is in what the hosts sent it (their e2e wire log) or in any request of its
 *    pages, but for the plain tabs that stand in for the desktop's own window.
 * 7. Two configurations of one Onshape tab are two models. The tab is opened by a link to each
 *    configuration, and the Cadsense button is pressed after Onshape has taken the configuration
 *    out of the address. The sidebar shows a model of its own for each, the server holds one for
 *    each, and each is the same model again after the page is loaded again and after the sidebar
 *    is closed and opened.
 *    The sidebar's header says "Opened in" and the configuration: none for the default, Onshape's
 *    names for the other ("EffectiveLength = 30 in", which this public document gives a
 *    signed-out tab), still after Onshape took the configuration out of the address. The page
 *    reads the names once per load. A stand-in Onshape that refuses the read, or never answers
 *    it, leaves the address's own text ("EffectiveLength = 0.762 meter") at once, and no error.
 *    At the mock's 420 px, with a thread open, the three lines fit the 52 px header, and four
 *    parameters are one line cut with an ellipsis, whole in the tooltip.
 * 8. The extension and a desktop of another release, each in a browser of its own (the
 *    handshake). A host from before the handshake (`host-without-handshake.ts`, a stand-in that
 *    says no hello) answers the page with the desktop's token: the token reaches no page, and
 *    the page ends on "Cadsense desktop needs an update", frames nothing, and
 *    names no desktop version. A host that needs a newer extension ends the page on "The Cadsense
 *    extension needs an update", with both versions. A host that lacks a feature the extension
 *    has runs the sidebar, which says "Update Cadsense desktop for every feature." until that is
 *    dismissed, and stays dismissed after a reload.
 * 9. The sidebar's check before a message (`TurnSyncGate` in apps/web), with a desktop, browser
 *    and base dir of its own. The signed-out tab cannot download the model, so this step gives
 *    the sidebar's model a snapshot record: with the server stopped, it writes a root into that
 *    model's row of its own database (`projection_projects.cad_json` under `--out`), with
 *    Onshape's current revision of the document, as the tab reads it. A message sent then shows
 *    no question. Then it writes another revision there, as if Onshape had changed since: a
 *    message asks "Do you want to sync the CAD?" with Yes and No only. Yes starts a sync through
 *    the tab (refused, signed out), and the message sends after it, with the drawer saying the
 *    sync failed. The
 *    same message from the desktop layout, a plain tab on the server, is never held and asks
 *    nothing. The browser holds back each turn it sends, so no agent runs: this script rewrites
 *    the turn's command, on its way to the server, to name a thread that does not exist, and the
 *    server refuses it.
 *    The drawer's layout, with `layout-shifts.ts` recording the sidebar's app: the step writes a
 *    chat of ten messages into the model's read tables, which the sidebar opens. The flows above
 *    run at 420 px; at 360 px, over that chat, Escape closes the question, Yes starts a sync whose
 *    Onshape reads this script holds past 10 seconds ("Send now" shows), Retry syncs again, and No
 *    sends from the failed note. The check's read is held 1.5 seconds, so "Checking" shows. The
 *    drawer must keep one height through each flow and never close and reopen within one, the
 *    chat must glide, not jump, as the drawer closes on Escape, and the sidebar's total layout
 *    shift must stay under `TURN_SYNC_SHIFT_LIMIT`.
 * 10. On step 9's sidebar, after its layout checks (`sendJourneys`): a message sends as it stood
 *    at Send, and text typed after stays a draft; a message whose thread is left before it sends
 *    never sends and stays that thread's draft; No, Yes (by Enter), and Yes followed by the next
 *    change, each against an Onshape revision of its own, with what the server recorded: no sync
 *    for No, a sync that ended before the message for Yes, and a question again, with no sync
 *    before the click, at the change after a Yes. `--only turn-sync` runs it with step 9.
 *
 * The profile is signed out of Onshape, and the run never signs in. No agent runs, so it spends
 * nothing of a Claude or Codex plan.
 *
 * Keeps under --out (default `.cadsense/e2e-attach/<timestamp>`):
 *
 *   cold-onshape-tab.png      the Onshape tab of the first step: no Cadsense sidebar
 *   cold-desktop-tab.png      the plain tab on the server, after it read the document
 *   cold-reader-tab.png       the plain tab whose Try again made the first step's later reads
 *   cold-base/                that step's base dir, with its server log and host log
 *   not-running-toolbar.png   the toolbar page with no desktop running
 *   not-running-sidebar.png   the Onshape sidebar with no desktop running
 *   try-again-toolbar.png     the toolbar page after the desktop started and Try again
 *   desktop-tab.png           the plain tab on the server, with the model and thread made there
 *   toolbar-shared.png        the extension's toolbar page listing that model and thread
 *   onshape-threads.png       the sidebar's Threads tab listing them
 *   onshape-sidebar.png       the sidebar after the server read the document
 *   desktop-tab-onshape.png   the "desktop" tab listing the document's model
 *   closed-toolbar.png        the toolbar page after the desktop closed
 *   closed-stuck.png          a page whose frame never got the app, after the desktop closed
 *   restarted-toolbar.png     the toolbar page on the restarted server
 *   configuration-default.png the Onshape tab in its default configuration, with its model
 *   configuration-other.png   the same tab in the other configuration, with that one's model
 *   header-one-parameter.png  the sidebar's header at 420 px: name, "Opened in", thread
 *   header-four-parameters.png  the same with four parameters, cut with an ellipsis
 *   header-*-hover.png        the sidebar with the line's tooltip, the whole list
 *   version-old-host.png      the toolbar page with a host from before the handshake
 *   version-extension-too-old.png  the toolbar page with a host that needs a newer extension
 *   version-desktop-older.png, version-desktop-older-row.png  the sidebar layout with a host that
 *                             lacks a feature, and its row that says to update the desktop
 *   turn-sync-up-to-date.png  step 9: the sidebar after a message sent with the model up to date
 *   turn-sync-asking.png      the sidebar asking "Do you want to sync the CAD?", the message held
 *   turn-sync-syncing.png     the drawer while the sync runs, when the run catches it
 *   turn-sync-failed.png      the drawer after the sync failed and the message went out
 *   turn-sync-desktop.png     the desktop layout after the same kind of message, with no question
 *   turn-sync-asking-360.png  the question at 360 px, over the written chat
 *   turn-sync-slow-360.png    the sync past 10 seconds, with "Send now"
 *   turn-sync-failed-360.png  the failed note at 360 px
 *   journey-taken-360.png     step 10: after No, the composer holding the text typed after Send
 *   journey-yes-360.png      step 10: the drawer after Enter's sync failed and the message went
 *   journey-asks-again-360.png  step 10: the question again at the change after a Yes
 *   layout-shifts-turn-sync.json  step 9's layout shifts and composer samples, raw
 *   layout-shifts-turn-sync.txt   the same, ranked by element, with the chat's moves
 *   turn-sync-base/           step 9's base dir, with its server log, host log and database
 *   upgrade-before.png        step 11: the toolbar page on the desktop's card, its host too old
 *   upgrade-after.png         the same page after the desktop's update and Try again
 *   upgrade-base/             step 11's base dir, with its server log and host log
 *   failed-N.png              each open tab, when the run stopped early
 *   summary.json              pass or fail for each check, and what the run saw
 *   host-to-browser.ndjson    each message the main browser's hosts sent it, one per line
 *   base/                     the stand-in desktop's base dir: the server's data, its log
 *                             (`desktop-server.log`), and `runtime/extension-host.log`
 *
 * Exits non-zero when a check fails.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS,
  type DesktopServerRuntimeFile,
} from "@cadsense/contracts/browserExtension";
import { onshapeProjectAccess } from "@cadsense/contracts";
import { onshapeSourceKey, parseOnshapeTabUrl } from "@cadsense/contracts/onshapeUrls";
import { embeddedAppUrl, sidebarEmbedSearch } from "@cadsense/contracts/sidebarEmbed";
import type { BrowserContext, FrameLocator, Page, Route } from "playwright-core";

import { chromium } from "playwright-core";

import { findChromium, launchWithExtension } from "./chromium.ts";
import { extensionId, type HostLaunch, installForUserDataDir } from "./install-host.ts";
import {
  chatMoves,
  dragSidebar,
  drawerFlows,
  rankShiftSources,
  recordLayoutShifts,
  totalShift,
  type LayoutShiftRecording,
} from "./layout-shifts.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    /** "turn-sync" runs steps 9 and 10 alone, "host-upgrade" step 11. */
    only: { type: "string" },
    file: { type: "string", default: "../server/src/localCad/testFixtures/dm1-id-214.stp" },
    /** A public Onshape tab to open the sidebar on, and to read through. Required. */
    "onshape-url": { type: "string" },
    /**
     * Another configuration of that tab than its default: the value of a link's `configuration`
     * parameter. This one sets the Effective Length of the public document's roller to 30 in.
     */
    "onshape-configuration": {
      type: "string",
      default: "EffectiveLength=0.7620000000000001+meter",
    },
  },
});
const onshapeUrl = values["onshape-url"];
if (!onshapeUrl) {
  console.error(
    "FAIL no --onshape-url. The run needs a public Onshape tab to prove the relay. `pnpm e2e:attach` passes one.",
  );
  process.exit(1);
}
const out = NodePath.resolve(
  values.out ??
    NodePath.join(
      packageDir,
      ".cadsense",
      "e2e-attach",
      new Date().toISOString().replaceAll(":", "-"),
    ),
);
NodeFS.mkdirSync(out, { recursive: true });
/** A stand-in desktop's base dir, with the runtime file it publishes and its host's log. */
const baseAt = (dir: string) => {
  const runtimeFile = NodePath.join(dir, ...DESKTOP_SERVER_RUNTIME_FILE_SEGMENTS);
  return {
    dir,
    runtimeFile,
    hostLog: NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"),
  };
};
type Base = ReturnType<typeof baseAt>;
const mainBase = baseAt(NodePath.join(out, "base"));
/** The desktop-first step's own base dir: its model must not show in the steps after it. */
const coldBase = baseAt(NodePath.join(out, "cold-base"));
const { dir: baseDir, runtimeFile, hostLog } = mainBase;
const toolbarUrl = `chrome-extension://${extensionId}/desktop.html`;

// The model's folder holds only the one file, so the setup screen lists only it.
const modelDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-attach-model-"));
const modelFile = NodePath.join(modelDir, NodePath.basename(values.file));
NodeFS.copyFileSync(NodePath.resolve(packageDir, values.file), modelFile);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The thread sidebar fades its rows in. A screenshot waits for that, so it shows them. */
const LIST_FADE_MS = 1_000;
/** How long an open page is left alone to see that it sends its server nothing. */
const IDLE_MS = 20_000;
/** How long step 9 holds Onshape's answer to the check: past the drawer's half second. */
const CHECK_ANSWER_MS = 1_500;
/** How long step 9 holds Onshape's answers during a slow sync: past "Send now"'s 10 seconds. */
const SLOW_SYNC_MS = 13_000;
/**
 * The longest move between two frames the chat may make while the drawer closes over it. The
 * drawer is about 93 px tall: closing at once moved the chat that far in one frame.
 */
const CHAT_STEP_LIMIT_PX = 30;
/**
 * The most layout shift step 9's sidebar may add up. A run measured 1.08 once the drawer kept
 * one height, against 1.32 before; the limit leaves a margin for timing. Most of what is left
 * comes from this run itself: the error banner of each refused turn, and the server's restarts.
 */
const TURN_SYNC_SHIFT_LIMIT = 1.25;
/** The chat step 9 writes into the sidebar model's read tables, to check the drawer over. */
const SEEDED_THREAD = {
  id: NodeCrypto.randomUUID(),
  title: "Roller layout check",
  messages: Array.from({ length: 10 }, (_, index) =>
    index % 2 === 0
      ? `Question ${index / 2 + 1}: how thick is the roller's wall at the bearing seat, and does it clear the frame?`
      : `Answer ${(index + 1) / 2}: the wall is 3 mm at the bearing seat. It clears the frame by 4 mm on each side. The bearing sits flush with the end face, and the shaft runs the full length. Nothing here needs a change.`,
  ),
};

// --- The stand-in desktop -----------------------------------------------------------------------

/**
 * A host of a desktop from before the handshake: it says no `hello` and answers `open_backend`
 * with the runtime file's own token (`host-without-handshake.ts`).
 */
const hostWithoutHandshake = NodePath.join(import.meta.dirname, "host-without-handshake.ts");

/** The version the built extension says it is, as its background reads it. */
function readExtensionVersion() {
  const manifest: unknown = JSON.parse(
    NodeFS.readFileSync(NodePath.join(packageDir, "dist", "manifest.json"), "utf8"),
  );
  if (typeof manifest !== "object" || manifest === null) return "";
  if ("version_name" in manifest && typeof manifest.version_name === "string")
    return manifest.version_name;
  return "version" in manifest && typeof manifest.version === "string" ? manifest.version : "";
}

/** Every token a stand-in desktop's server ran with. None may reach the browser. */
const desktopTokens = new Set<string>();
/** Each message the main browser's hosts sent it, one per line (`CADSENSE_POC_E2E_WIRE_LOG`). */
const wireLog = NodePath.join(out, "host-to-browser.ndjson");

/** A loopback port free right now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("No free port.")),
      );
    });
  });

/** What the server at `httpUrl` says of `token`: whether it authenticates it, or null. */
const authenticates = (httpUrl: string, token: string) =>
  fetch(new URL("api/auth/session", httpUrl), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  }).then(
    async (response) =>
      response.ok ? ((await response.json()) as { authenticated?: boolean }).authenticated : null,
    () => null,
  );

/**
 * Starts the server as the desktop app starts its own, on `base`, and publishes its runtime
 * file once it answers. `close` is the desktop closing, or its server process stopping: the file
 * goes, then the server. With `place`, the server starts where an earlier one was, as the desktop
 * starts a server process again: it keeps its port and its token for as long as the app runs
 * (`DesktopBackendConfiguration.ts`).
 */
async function startDesktop(
  { dir: baseDir, runtimeFile }: Base,
  place?: { readonly port: number; readonly token: string },
) {
  const port = place?.port ?? (await freePort());
  const token = place?.token ?? NodeCrypto.randomBytes(32).toString("base64url");
  const httpUrl = `http://127.0.0.1:${port}/`;
  NodeFS.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const log = NodeFS.openSync(NodePath.join(baseDir, "desktop-server.log"), "a", 0o600);
  // The desktop's own data folder, wherever this script was started from.
  const {
    CADSENSE_HOME: _home,
    CADSENSE_POC_HOME: _pocHome,
    CADSENSE_PORT: _port,
    ...environment
  } = process.env;
  const server = NodeChildProcess.spawn(
    process.execPath,
    [NodePath.resolve(packageDir, "../server/src/bin.ts"), "--bootstrap-fd", "3"],
    {
      cwd: NodePath.resolve(packageDir, "../server"),
      env: { ...environment, CADSENSE_TELEMETRY_ENABLED: "false" },
      stdio: ["ignore", log, log, "pipe"],
    },
  );
  NodeFS.closeSync(log);
  const bootstrap = server.stdio[3];
  if (!bootstrap || !("end" in bootstrap)) throw new Error("The server has no bootstrap pipe.");
  // The desktop's envelope for its primary server, without the telemetry pipes. No relay: the
  // host gives this server one when it attaches.
  bootstrap.end(
    `${JSON.stringify({ port, cadsenseHome: baseDir, host: "127.0.0.1", desktopBootstrapToken: token })}\n`,
  );
  const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
  for (let waited = 0; (await authenticates(httpUrl, token)) !== true; waited += 250) {
    if (server.exitCode !== null || waited > 120_000)
      throw new Error(`The stand-in desktop's server did not start. See ${baseDir}.`);
    await sleep(250);
  }
  desktopTokens.add(token);
  // As `DesktopServerRuntimeFile.publish` does: only this user can read it, replaced in one step.
  // This script is the "desktop app" that owns the server, so the file names its process.
  const file: DesktopServerRuntimeFile = { httpUrl, token, pid: process.pid };
  NodeFS.mkdirSync(NodePath.dirname(runtimeFile), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(`${runtimeFile}.tmp`, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  NodeFS.renameSync(`${runtimeFile}.tmp`, runtimeFile);
  return {
    httpUrl,
    port,
    token,
    close: async () => {
      NodeFS.rmSync(runtimeFile, { force: true });
      // Only the process this script started.
      server.kill("SIGTERM");
      const forced = setTimeout(() => server.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(forced);
    },
  };
}
type Desktop = Awaited<ReturnType<typeof startDesktop>>;

/** One call to the server's own API, as the desktop app's window makes them, with its token. */
const api = async (desktop: Desktop, path: string) => {
  const response = await fetch(new URL(path, desktop.httpUrl), {
    headers: { authorization: `Bearer ${desktop.token}` },
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}.`);
  return (await response.json()) as unknown;
};

/** The server's models and threads: what both the desktop app and the extension list. */
const shell = async (desktop: Desktop) =>
  (await api(desktop, "api/orchestration/shell")) as {
    readonly projects: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly onshapeSource?: Parameters<typeof onshapeProjectAccess>[0] & {
        readonly documentId: string;
        readonly workspaceType: string;
        readonly workspaceId: string;
        readonly elementId?: string;
        readonly configuration: string;
      };
      readonly cad?: {
        readonly lastOutcome?: {
          readonly apiCalls?: { readonly route?: string };
          readonly kind?: string;
          readonly status?: string;
          readonly completedAt?: string;
        } | null;
      };
    }>;
    readonly threads: ReadonlyArray<{ readonly id: string; readonly projectId: string }>;
  };

// --- What a page shows ------------------------------------------------------------------------

/** The extension page's state once it has settled: the app, or the card and why. */
async function settled(page: Page | FrameLocator, timeout = 120_000) {
  const body = page.locator("body[data-backend]");
  await body.waitFor({ timeout });
  return {
    state: await body.getAttribute("data-backend"),
    reason: await body.getAttribute("data-backend-reason"),
    title: (await page.locator("#status .card h1").allInnerTexts()).join(""),
    line: (await page.locator("#status .card p").allInnerTexts()).join(""),
    buttons: await page.locator("#status .card button").allInnerTexts(),
  };
}
const isNotRunningCard = (shown: Awaited<ReturnType<typeof settled>>) =>
  shown.state === "error" &&
  shown.reason === "desktop_not_running" &&
  shown.title === "Cadsense desktop isn't running" &&
  shown.line === "Open Cadsense on this computer, then try again.";

/** Where an extension page's framed app is served from. */
const appOrigin = async (page: Page) =>
  new URL((await (await page.$("#app"))?.contentFrame())?.url() ?? "about:blank").origin;

/**
 * The bearer token the app in an extension page's frame keeps for its server, in that frame's
 * session storage (`desktopAuth.ts` in the web app), or "" without one.
 */
const pageCredentialOf = async (page: Page) => {
  const frame = await (await page.$("#app"))?.contentFrame();
  const kept = await frame?.evaluate(() =>
    window.sessionStorage.getItem("cadsense:primary-bearer-token"),
  );
  return kept ?? "";
};

/** Waits until `text()` matches `pattern`, for at most `limitMs`. The match, or null. */
async function waitForText(text: () => string, pattern: RegExp, limitMs: number) {
  for (let waited = 0; waited < limitMs; waited += 250) {
    const found = pattern.exec(text());
    if (found) return found;
    await sleep(250);
  }
  return pattern.exec(text());
}

/** The host's log line for a relayed read of the document `documentId`. Group 1 is the call's id. */
const readOf = (documentId: string) =>
  new RegExp(`onshape call (\\S+): GET (\\S*/d/${documentId}/\\S*)`);

/**
 * Makes the server read the Onshape document `documentId` again, and gives the host's log line
 * for that read once the host has passed it to the browser, or null. It does not wait for the
 * answer. `logStart` is where in the host's log `log` to look from. Group 2 of the line is the
 * path of the call.
 *
 * `sidebarApp` is the app in its sidebar layout, bound to the document, on the signed-out
 * profile this run uses: in the Onshape sidebar, or in a plain tab on the server. Its import
 * ended on a failed step, whose Try again starts the server's read of the document.
 */
async function askRead(
  sidebarApp: FrameLocator | Page,
  documentId: string,
  logStart: number,
  log = hostLog,
) {
  const logged = () => NodeFS.readFileSync(log, "utf8").slice(logStart);
  const again = sidebarApp
    .locator("[data-embed-import] [data-embed-failure]")
    .getByRole("button", { name: "Try again" });
  // The failed step is in the Chat tab.
  await sidebarApp.locator('[data-embed-tab="chat"]').click({ timeout: 60_000 });
  let asked: RegExpExecArray | null = null;
  for (let tries = 0; asked === null && tries < 30; tries++) {
    // A click while the app is still reconnecting starts nothing, so it is made again.
    if (await again.isVisible()) await again.click({ timeout: 5_000 }).catch(() => undefined);
    asked = await waitForText(logged, readOf(documentId), 4_000);
  }
  return asked;
}

/**
 * Makes the server read the document again (`askRead`), and says whether that read went through
 * the browser's relay: the host's log names the relayed call and the status Onshape gave the
 * browser for it. Any status counts. A signed-out browser is refused the assembly (401), and a
 * call the browser could not make is logged with status 0.
 */
async function readThroughRelay(
  sidebarApp: FrameLocator | Page,
  documentId: string,
  logStart: number,
  log = hostLog,
) {
  const logged = () => NodeFS.readFileSync(log, "utf8").slice(logStart);
  const asked = await askRead(sidebarApp, documentId, logStart, log);
  const answer = asked
    ? await waitForText(logged, new RegExp(`onshape call ${asked[1]} answered (\\d+)`), 60_000)
    : null;
  return {
    call: asked?.[0] ?? null,
    status: answer ? Number(answer[1]) : null,
    answered: answer !== null && Number(answer[1]) >= 200,
  };
}

/**
 * The native hosts a browser of this run started for the runtime file `file`, and the processes
 * they started. A host in attach mode starts none: the server is the desktop's. Read from
 * `/proc`, as these scripts run on Linux.
 */
function hostProcesses(file = runtimeFile) {
  const processes = NodeFS.readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const command = NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        // The parent's id follows the name, which is in brackets and may hold spaces.
        const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
        const parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "";
        return [{ pid, parent, command }];
      } catch {
        // It exited while this read.
        return [];
      }
    });
  const hosts = processes.filter(
    ({ command }) =>
      command.some((argument) => argument.endsWith(NodePath.join("host", "host.ts"))) &&
      command.includes(file),
  );
  const started = processes.filter(({ parent }) => hosts.some((host) => host.pid === parent));
  return {
    hosts: hosts.map(({ pid }) => Number(pid)),
    started: started.map(({ pid, command }) => ({ pid: Number(pid), command: command.join(" ") })),
  };
}

const checks: Record<string, boolean> = {};
const seen: Record<string, unknown> = { baseDir, runtimeFile };
let browser: BrowserContext | null = null;
let desktop: Desktop | null = null;

/**
 * 0. The browser's relay. The browser runs with the extension and nothing of Cadsense open: no
 * toolbar page, no sidebar. The desktop starts after it, and the person opens the document in
 * Onshape. A sync started in the desktop app must go through this browser, whatever the
 * Onshape tab is doing. This step has a browser and a base dir of its own, because the steps
 * after it start with no desktop, no model and no extension page.
 */
async function browserRelay(onshapeUrl: string) {
  let coldBrowser: BrowserContext | null = null;
  let coldDesktop: Desktop | null = null;
  const logged = () =>
    NodeFS.existsSync(coldBase.hostLog) ? NodeFS.readFileSync(coldBase.hostLog, "utf8") : "";
  /** Waits for the hosts of this step to be `count`, for at most `limitMs`, and gives them. */
  const hostsReach = async (count: number, limitMs: number) => {
    let found = hostProcesses(coldBase.runtimeFile);
    for (let waited = 0; found.hosts.length !== count && waited < limitMs; waited += 250) {
      await sleep(250);
      found = hostProcesses(coldBase.runtimeFile);
    }
    return found;
  };
  try {
    coldBrowser = await launchWithExtension({ runtimeFile: coldBase.runtimeFile });
    /** The paths of the Onshape API calls the extension's background made, not a page. */
    const backgroundCalls = new Set<string>();
    coldBrowser.on("request", (request) => {
      const url = new URL(request.url());
      if (request.serviceWorker() !== null && url.origin === "https://cad.onshape.com")
        backgroundCalls.add(url.pathname);
    });
    /** Every extension page this browser showed, as a tab or as a frame of one. */
    const extensionPages: string[] = [];
    const watchPage = (opened: Page) =>
      opened.on("framenavigated", (frame) => {
        if (frame.url().startsWith("chrome-extension://")) extensionPages.push(frame.url());
      });
    coldBrowser.on("page", watchPage);
    for (const open of coldBrowser.pages()) watchPage(open);

    // The browser alone starts the host: no Onshape tab, no extension page, and no desktop.
    const hostsAlone = await hostsReach(1, 30_000);
    checks["the host starts with the browser, with no Onshape tab, no page and no desktop"] =
      hostsAlone.hosts.length === 1 && hostsAlone.started.length === 0;

    // The desktop starts after the browser. The host, which watches its runtime file, gives the
    // new server this browser's relay, with no tab and no page asking.
    coldDesktop = await startDesktop(coldBase);
    const server = coldDesktop;
    const given = await waitForText(
      logged,
      new RegExp(`${server.httpUrl} started, and took this browser's relay`),
      30_000,
    );
    checks["a desktop that starts after the browser gets the running host's relay, with no tab"] =
      given !== null && hostProcesses(coldBase.runtimeFile).hosts[0] === hostsAlone.hosts[0];

    const onshapeTab = coldBrowser.pages()[0] ?? (await coldBrowser.newPage());
    await onshapeTab.setViewportSize({ width: 1440, height: 900 });
    await onshapeTab.goto(onshapeUrl, { waitUntil: "domcontentloaded" });
    await onshapeTab.waitForFunction(() => document.title.includes(" | "), null, {
      timeout: 120_000,
    });
    const documentId = parseOnshapeTabUrl(onshapeTab.url())?.documentId ?? "";
    const tabTitle = (await onshapeTab.title()).split(" | ").slice(1).join(" | ");
    await onshapeTab
      .screenshot({ path: NodePath.join(out, "cold-onshape-tab.png"), timeout: 60_000 })
      .catch(() => undefined);
    checks["desktop first: no page asked the host for the server"] =
      !logged().includes("server ready at");

    // The desktop app: a plain tab on the server's own address. It makes a model from the
    // document's link. With a browser's relay at the server, that needs no API key.
    const desktopTab = await coldBrowser.newPage();
    await desktopTab.goto(
      embeddedAppUrl({ server: server.httpUrl, search: "", token: server.token }),
    );
    await desktopTab.getByLabel("Onshape link").fill(onshapeUrl, { timeout: 120_000 });
    await desktopTab.getByLabel("CAD name").fill("Desktop first");
    await desktopTab.getByRole("button", { name: "Continue" }).click();
    const asked = await waitForText(logged, readOf(documentId), 120_000);
    const answer = asked
      ? await waitForText(logged, new RegExp(`onshape call ${asked[1]} answered (\\d+)`), 60_000)
      : null;
    await desktopTab.waitForTimeout(LIST_FADE_MS);
    await desktopTab.screenshot({ path: NodePath.join(out, "cold-desktop-tab.png") });
    const project = (await shell(server)).projects.find(
      (made) => made.onshapeSource?.documentId === documentId,
    );
    checks["desktop first: a read the desktop started went through the browser's relay"] =
      answer !== null && /^2\d\d$/.test(answer[1] ?? "");
    checks["desktop first: the extension's background made that read, not the Onshape tab"] =
      asked !== null && backgroundCalls.has(asked[2] ?? "");
    checks["desktop first: the desktop's model for the document needed no API key"] =
      project !== undefined;
    checks["desktop first: the browser showed no extension page, as a tab or as a sidebar"] =
      extensionPages.length === 0 &&
      (await onshapeTab.locator("#cadsense-poc-panel").count()) === 0;

    // The model's later reads. A plain tab on the server shows the app's sidebar layout for the
    // document, apart from the Onshape tab: that one is frozen, reloaded and closed below. Its
    // import ends signed out, and its Try again makes the server read the document again.
    const readerTab = await coldBrowser.newPage();
    await readerTab.goto(
      embeddedAppUrl({
        server: server.httpUrl,
        search: sidebarEmbedSearch({ url: onshapeUrl, title: tabTitle }),
        token: server.token,
      }),
    );
    await readerTab
      .locator("[data-embed-import] [data-embed-failure]")
      .first()
      .waitFor({ timeout: 300_000 })
      .catch(() => undefined);
    await readerTab
      .screenshot({ path: NodePath.join(out, "cold-reader-tab.png"), timeout: 60_000 })
      .catch(() => undefined);
    /**
     * One later read: whether Onshape's answer came back through the relay, and whether the
     * extension's background made it. A read that throws on the way counts as one that did not.
     */
    const laterRead = async () => {
      const logStart = NodeFS.statSync(coldBase.hostLog).size;
      const read = await readThroughRelay(readerTab, documentId, logStart, coldBase.hostLog).catch(
        (cause: unknown) => ({ call: String(cause), status: null, answered: false }),
      );
      const path = read.call === null ? undefined : readOf(documentId).exec(read.call)?.[2];
      return { ...read, byBackground: path !== undefined && backgroundCalls.has(path) };
    };
    const regressions: Record<string, unknown> = {};
    const hostAtReads = hostProcesses(coldBase.runtimeFile).hosts[0];

    // The Onshape tab frozen, as Chromium freezes a hidden tab: its page runs nothing. Headless
    // Chromium keeps a visible page running through the freeze (its timers and fetches went on
    // when this was tried), so the page's script is also paused in the debugger, which stops
    // its content script as a freeze does.
    const cdp = await coldBrowser.newCDPSession(onshapeTab);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await cdp.send("Debugger.enable");
    const paused = new Promise<void>((resolve) => cdp.once("Debugger.paused", () => resolve()));
    await cdp.send("Debugger.pause");
    // Onshape's page runs script all the time, so the pause comes at once.
    const pausedInTime = await Promise.race([
      paused.then(() => true),
      sleep(10_000).then(() => false),
    ]);
    const whileFrozen = { ...(await laterRead()), pausedInTime };
    await cdp.send("Debugger.resume");
    await cdp.send("Debugger.disable");
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    regressions.frozen = whileFrozen;
    checks["with the Onshape tab frozen, a server read through the relay gets Onshape's answer"] =
      whileFrozen.pausedInTime && whileFrozen.answered && whileFrozen.byBackground;

    // The Onshape tab reloads. The read is asked for as the reload starts, and the host neither
    // exits nor takes its relay back from the server.
    const reloadLogStart = NodeFS.statSync(coldBase.hostLog).size;
    const reloaded = onshapeTab.reload({ waitUntil: "domcontentloaded" });
    const duringReload = await laterRead();
    await reloaded;
    await onshapeTab.waitForFunction(() => document.title.includes(" | "), null, {
      timeout: 120_000,
    });
    // Long enough for a host that was let go to exit and its replacement to start (about 9 s).
    await sleep(10_000);
    // A host that was let go takes its relay back, and the next one gives it as it starts.
    const relayLeft = /took this browser's relay (?:back|as the host started)/.test(
      logged().slice(reloadLogStart),
    );
    const hostsAfterReload = hostProcesses(coldBase.runtimeFile);
    regressions.reload = { read: duringReload, hosts: hostsAfterReload, relayLeft };
    checks["a reload of the Onshape tab leaves the relay registered, with the same host"] =
      !relayLeft &&
      hostsAfterReload.hosts.length === 1 &&
      hostsAfterReload.hosts[0] === hostAtReads;
    checks["a server read made as the Onshape tab reloads gets Onshape's answer"] =
      duringReload.answered && duringReload.byBackground;

    // No Onshape tab at all.
    const closeLogStart = NodeFS.statSync(coldBase.hostLog).size;
    await onshapeTab.close();
    await sleep(10_000);
    const withNoTab = await laterRead();
    const hostsWithNoTab = hostProcesses(coldBase.runtimeFile);
    const sinceClose = logged().slice(closeLogStart);
    regressions.noTab = { read: withNoTab, hosts: hostsWithNoTab };
    checks["with no Onshape tab open, a server read through the relay gets Onshape's answer"] =
      withNoTab.answered && withNoTab.byBackground;
    checks["with no Onshape tab open, the host stays and keeps its relay"] =
      !sinceClose.includes("took this browser's relay back") &&
      hostsWithNoTab.hosts.length === 1 &&
      hostsWithNoTab.hosts[0] === hostAtReads;

    // The browser closes: the host takes its relay back and exits.
    const closing = coldBrowser;
    coldBrowser = null;
    await closing.close();
    const takenBack = await waitForText(
      logged,
      new RegExp(`took this browser's relay back from ${server.httpUrl}`),
      30_000,
    );
    const hostsAfter = await hostsReach(0, 15_000);
    checks["when the browser closes, the host takes its relay back and exits"] =
      takenBack !== null && hostsAfter.hosts.length === 0;
    seen.browserRelay = {
      baseDir: coldBase.dir,
      hostsAlone,
      hostsAfter,
      read: asked?.[0] ?? null,
      status: answer ? Number(answer[1]) : null,
      connectionId: project?.onshapeSource?.connectionId ?? null,
      extensionPages,
      regressions,
      backgroundCalls: backgroundCalls.size,
    };
  } catch (cause) {
    checks["the browser relay step finished"] = false;
    console.error(cause);
    for (const [index, open] of (coldBrowser?.pages() ?? []).entries())
      await open
        .screenshot({ path: NodePath.join(out, `cold-failed-${index}.png`), timeout: 30_000 })
        .catch(() => {});
  } finally {
    await coldBrowser?.close().catch(() => undefined);
    await coldDesktop?.close().catch(() => undefined);
  }
}

/**
 * 10. What a message sends, and the Yes and No journeys, on step 9's sidebar in the seeded
 * chat at 360 px. Onshape's answer to each check is a revision named here (`answerWith`), so each
 * journey meets a change it has not met before. Syncs fail, signed out, so a journey asserts what
 * the server recorded (a sync's outcome) and when each turn went out.
 *
 * - Taken at Send: text typed in the half second before the drawer shows is not sent, and stays
 *   in the composer.
 * - Left behind: a message whose thread is left while it is checked never sends, and is still in
 *   that thread's composer on return.
 * - No: sends with no sync; the same revision then sends without asking; a new one asks again.
 * - Enter on the question is Yes: a sync runs, and the message sends after it ended.
 * - Asks every time: after a Yes, the next change asks again, and nothing syncs before a click.
 */
async function sendJourneys(step: {
  readonly tab: Page;
  readonly sidebar: FrameLocator;
  readonly composer: ReturnType<FrameLocator["locator"]>;
  readonly drawer: (state: string) => ReturnType<FrameLocator["locator"]>;
  readonly turns: ReadonlyArray<{ readonly at: number; readonly text: string }>;
  readonly turnWith: (
    text: string,
    limitMs: number,
  ) => Promise<{ readonly at: number; readonly text: string } | null>;
  readonly model: string;
  readonly desktop: Desktop;
  readonly answerWith: (revision: string) => void;
  readonly shot: (page: Page, name: string) => Promise<unknown>;
}) {
  const { tab, sidebar, composer, drawer, turns, turnWith } = step;
  const editor = composer.locator("[contenteditable]");
  const draft = async () => (await editor.innerText()).trim();
  /** Empties the composer and types `text`. Pressing Enter is left to the journey. */
  const typeFresh = async (text: string) => {
    await editor.click({ timeout: 60_000 });
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    await editor.pressSequentially(text);
  };
  /** The model's last outcome, as the server holds it. */
  const server = async () => {
    const found = (await shell(step.desktop)).projects.find((project) => project.id === step.model);
    return {
      completedAt: Date.parse(found?.cad?.lastOutcome?.completedAt ?? "") || 0,
      kind: found?.cad?.lastOutcome?.kind,
    };
  };
  /** A sync the server recorded the end of after `since`, waiting for it. Its end, or 0. */
  const syncEndedAfter = async (since: number) => {
    for (let waited = 0; waited < 120_000; waited += 250) {
      const now = await server();
      if (now.kind === "sync" && now.completedAt >= since - 1_000) return now.completedAt;
      await sleep(250);
    }
    return 0;
  };
  /**
   * Waits for the question; whether it showed. Then a moment more: the composer is held as the
   * question shows, and a click in the same frame can land where its buttons were.
   */
  const asked = (timeout = 30_000) =>
    drawer("asking")
      .waitFor({ timeout })
      .then(
        async () => {
          await sleep(300);
          return true;
        },
        () => false,
      );
  /** Lets a failed note from the journey before go, so the next one starts from nothing. */
  const settle = async () => {
    await drawer("failed")
      .getByRole("button", { name: "Dismiss" })
      .click({ timeout: 2_000 })
      .catch(() => undefined);
    await sleep(800);
  };

  // Taken at Send: the drawer shows only past half a second, and the composer stays editable
  // until then. Text typed in that time is a draft of its own.
  {
    step.answerWith("9".repeat(24));
    await typeFresh("Taken at send: the original question.");
    await editor.press("Enter");
    await editor.pressSequentially(" EDITED", { delay: 0 });
    const editLanded = (await draft()).includes("EDITED");
    const askedTaken = await asked();
    await drawer("asking").getByRole("button", { name: "No" }).click({ timeout: 10_000 });
    const sent = await turnWith("Taken at send:", 30_000);
    await sleep(1_000);
    const left = await draft();
    await step.shot(tab, "journey-taken-360.png");
    seen.journeyTaken = { editLanded, askedTaken, sent: sent?.text ?? null, left };
    checks["step 10: a message sends as it stood at Send, and an edit typed after stays a draft"] =
      editLanded &&
      askedTaken &&
      sent !== null &&
      sent.text.includes("the original question.") &&
      !sent.text.includes("EDITED") &&
      left.includes("EDITED");
    await settle();
  }

  // Left behind: the thread changes while the check runs. The check then says "unchanged",
  // which would send at once.
  {
    step.answerWith("0".repeat(24));
    const text = "Left behind: this stays in its thread.";
    await typeFresh(text);
    await editor.press("Enter");
    await sidebar.getByRole("button", { name: "New thread" }).click({ timeout: 5_000 });
    await sleep(4_000);
    const sentAnyway = turns.some((turn) => turn.text.includes("Left behind:"));
    await sidebar.locator('[data-embed-tab="threads"]').click({ timeout: 60_000 });
    await sidebar
      .locator('[data-embed-panel="threads"] [data-thread-item]', { hasText: SEEDED_THREAD.title })
      .locator('[data-testid^="thread-title-"]')
      .click({ timeout: 60_000 });
    await sidebar
      .locator('[data-message-role="assistant"]', { hasText: "Answer 5:" })
      .waitFor({ timeout: 60_000 });
    await sleep(1_000);
    const kept = await draft();
    seen.journeyLeftBehind = { sentAnyway, kept };
    checks[
      "step 10: a message whose thread is left before it sends never sends, and stays its draft"
    ] = !sentAnyway && kept.includes(text);
  }

  // No: nothing syncs, the same revision is not asked about again, and the next one is.
  {
    step.answerWith("1".repeat(24));
    const before = (await server()).completedAt;
    await typeFresh("No journey: first.");
    await editor.press("Enter");
    const askedFirst = await asked();
    await drawer("asking").getByRole("button", { name: "No" }).click({ timeout: 10_000 });
    const first = await turnWith("No journey: first.", 30_000);
    await sleep(1_000);
    await typeFresh("No journey: same revision.");
    await editor.press("Enter");
    const again = await turnWith("No journey: same revision.", 30_000);
    const askedAgain = (await drawer("asking").count()) > 0;
    const synced = (await server()).completedAt !== before;
    step.answerWith("2".repeat(24));
    await typeFresh("No journey: a new revision.");
    await editor.press("Enter");
    const askedNew = await asked();
    await tab.keyboard.press("Escape");
    await drawer("asking").waitFor({ state: "detached", timeout: 10_000 });
    seen.journeyNo = {
      askedFirst,
      first: first !== null,
      again: again !== null,
      askedAgain,
      synced,
      askedNew,
    };
    checks[
      "step 10: No sends with no sync, asks nothing more of that revision, and asks of the next"
    ] = askedFirst && first !== null && again !== null && !askedAgain && !synced && askedNew;
    await settle();
  }

  // Enter on the question means Yes: a sync runs, and the message goes after it ended.
  {
    step.answerWith("3".repeat(24));
    await typeFresh("Yes journey: sync first.");
    await editor.press("Enter");
    const askedYes = await asked();
    const yesAt = Date.now();
    // Focus in the sidebar's app, off any button, whose own Enter would press it.
    await drawer("asking").getByText("Onshape has changes").click({ timeout: 10_000 });
    await tab.keyboard.press("Enter");
    const sent = await turnWith("Yes journey:", 120_000);
    const ended = await syncEndedAfter(yesAt);
    await drawer("failed")
      .waitFor({ timeout: 30_000 })
      .catch(() => undefined);
    await step.shot(tab, "journey-yes-360.png");
    seen.journeyYes = { askedYes, yesAt, ended, sentAt: sent?.at ?? null };
    checks["step 10: Enter on the question syncs, and the message sends after the sync ended"] =
      askedYes && ended > 0 && sent !== null && sent.at >= ended - 1_000;
    await settle();
  }

  // Asks every time: a Yes covers its own sync only. The next change asks again, and nothing
  // syncs before the click.
  {
    step.answerWith("4".repeat(24));
    await typeFresh("Asks every time: first.");
    await editor.press("Enter");
    const askedFirst = await asked();
    const yesAt = Date.now();
    await drawer("asking").getByRole("button", { name: "Yes" }).click({ timeout: 10_000 });
    const first = await turnWith("Asks every time: first.", 120_000);
    const firstEnded = await syncEndedAfter(yesAt);
    await settle();
    step.answerWith("5".repeat(24));
    const before = (await server()).completedAt;
    await typeFresh("Asks every time: next change.");
    await editor.press("Enter");
    const askedNext = await asked();
    const syncedUnasked = (await server()).completedAt !== before;
    const sentUnasked = turns.some((turn) => turn.text.includes("Asks every time: next change."));
    await step.shot(tab, "journey-asks-again-360.png");
    await drawer("asking").getByRole("button", { name: "No" }).click({ timeout: 10_000 });
    const next = await turnWith("Asks every time: next change.", 30_000);
    seen.journeyAsksAgain = {
      askedFirst,
      firstEnded,
      firstAt: first?.at,
      askedNext,
      syncedUnasked,
      sentUnasked,
      nextAt: next?.at,
    };
    checks[
      "step 10: after a Yes, the next change asks again, and nothing syncs or sends before the click"
    ] =
      askedFirst &&
      first !== null &&
      firstEnded > 0 &&
      first.at >= firstEnded - 1_000 &&
      askedNext &&
      !syncedUnasked &&
      !sentUnasked &&
      next !== null;
    await settle();
  }
}

/**
 * 9. The sidebar's check before a message, with a desktop, browser and base dir of its own (see
 * the list at the top). Returns nothing: it records its checks in `checks`.
 */
async function turnSyncInSidebar(onshapeUrl: string) {
  const base = baseAt(NodePath.join(out, "turn-sync-base"));
  const dbPath = NodePath.join(base.dir, "userdata", "state.sqlite");
  let turnBrowser: BrowserContext | null = null;
  let turnDesktop: Desktop | null = null;
  let layout: LayoutShiftRecording | null = null;
  const shot = (page: Page, name: string) =>
    page.screenshot({ path: NodePath.join(out, name), timeout: 60_000 }).catch(() => undefined);
  try {
    turnDesktop = await startDesktop(base);
    const { port, token } = turnDesktop;
    turnBrowser = await launchWithExtension({ runtimeFile: base.runtimeFile });
    // What moves in the sidebar's app while the drawer opens, changes and closes.
    const recording = await recordLayoutShifts(turnBrowser, out);
    layout = recording;
    /**
     * Each turn a page sent, with its text and when. The command goes on with a thread id no
     * thread has, and no bootstrap, so the server refuses it and no agent runs.
     */
    const turns: Array<{ readonly at: number; readonly text: string }> = [];
    seen.turnSyncTurns = turns;
    const holdTurn = (frame: string) => {
      const message: unknown = JSON.parse(frame);
      const visit = (node: unknown): void => {
        if (typeof node !== "object" || node === null) return;
        if ("type" in node && node.type === "thread.turn.start" && "message" in node) {
          const sent = node.message;
          const text =
            typeof sent === "object" && sent !== null && "text" in sent ? String(sent.text) : "";
          turns.push({ at: Date.now(), text });
          Object.assign(node, { threadId: `e2e-held-turn-${turns.length}` });
          if ("bootstrap" in node) delete node.bootstrap;
          return;
        }
        for (const value of Object.values(node)) visit(value);
      };
      visit(message);
      return JSON.stringify(message);
    };
    /** The sidebar's checks before a message, as the app asked them and the server answered. */
    const sourceChecks: Array<{ readonly at: number; readonly frame: string }> = [];
    seen.turnSyncChecks = sourceChecks;
    const checkIds = new Set<string>();
    await turnBrowser.routeWebSocket(
      (url) => url.hostname === "127.0.0.1",
      (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((frame) => {
          if (typeof frame === "string" && frame.includes('"onshape.source.check"')) {
            const id = /"id"\s*:\s*"?([^",}]+)"?/.exec(frame)?.[1];
            if (id) checkIds.add(id);
            sourceChecks.push({ at: Date.now(), frame: frame.slice(0, 400) });
          }
          server.send(
            typeof frame === "string" && frame.includes('"thread.turn.start"')
              ? holdTurn(frame)
              : frame,
          );
        });
        server.onMessage((frame) => {
          if (
            typeof frame === "string" &&
            [...checkIds].some((id) => new RegExp(`"requestId"\\s*:\\s*"?${id}"?[,}]`).test(frame))
          )
            sourceChecks.push({ at: Date.now(), frame: frame.slice(0, 400) });
          socket.send(frame);
        });
      },
    );
    const logged = () =>
      NodeFS.existsSync(base.hostLog) ? NodeFS.readFileSync(base.hostLog, "utf8") : "";

    const tab = turnBrowser.pages()[0] ?? (await turnBrowser.newPage());
    recording.label(tab, "onshape sidebar");
    await tab.setViewportSize({ width: 1440, height: 900 });
    await tab.goto(onshapeUrl, { waitUntil: "domcontentloaded" });
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
    await tab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
    // The drawer is checked at the two widths the sidebar is used at most.
    await dragSidebar(tab, 420);
    const sidebar = tab.frameLocator("#cadsense-poc-panel iframe").frameLocator("#app");
    // Signed out, the first download ends asking to sign in. The model and its catalog exist.
    await sidebar
      .locator('[data-embed-import] [data-embed-failure="sign-in"]')
      .waitFor({ timeout: 600_000 });
    const documentId = parseOnshapeTabUrl(tab.url())?.documentId ?? "";
    const model = (await shell(turnDesktop)).projects.find(
      (project) => project.onshapeSource?.documentId === documentId,
    );
    const source = model?.onshapeSource;
    if (!model || !source) throw new Error("The sidebar made no model for the document.");
    // Onshape's current revision of the workspace. Signed out, the tab is refused the read the
    // check makes (`currentmicroversion`, 401), and may read the document's summary, which
    // names its default workspace's revision. This tab's workspace is that one.
    const summary = await tab.evaluate(async (path) => {
      const response = await fetch(path, { credentials: "include" });
      return { status: response.status, body: response.ok ? await response.text() : "" };
    }, `/api/v17/documents/${source.documentId}`);
    const workspace: { readonly id?: string; readonly microversion?: string } | undefined =
      summary.body ? JSON.parse(summary.body).defaultWorkspace : undefined;
    const current =
      workspace?.id === source.workspaceId && workspace.microversion
        ? workspace.microversion
        : null;
    seen.turnSync = { model: model.id, summaryRead: summary.status, current };
    if (current === null)
      throw new Error(`The tab could not read the workspace's revision (${summary.status}).`);
    // The browser then answers the check's read with that revision, as a signed-in browser is
    // answered. Routed for the whole browser, so the read is caught whichever part of the
    // extension makes it: the tab, or the background service worker. Only this run's browser
    // sees the answer; the read still goes server, host, extension. The answer waits
    // `CHECK_ANSWER_MS`, so the drawer shows its "Checking" state, which waits half a second.
    // Step 9 sets `answeredRevision` to stand for later edits in Onshape.
    const revisionReads: string[] = [];
    let answeredRevision = current;
    await turnBrowser.route(
      (url) => url.pathname.endsWith("/currentmicroversion"),
      async (route) => {
        revisionReads.push(new URL(route.request().url()).pathname);
        const microversion = answeredRevision;
        await sleep(CHECK_ANSWER_MS);
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ microversion }),
        });
      },
    );
    // While `slowSync` is on, Onshape's answers to every other API call wait `SLOW_SYNC_MS`, so a
    // sync runs past the point where the drawer offers "Send now".
    let slowSync = false;
    await turnBrowser.route(
      // Not the session read, which the server gives up on after five seconds.
      (url) =>
        slowSync &&
        url.hostname === "cad.onshape.com" &&
        url.pathname.startsWith("/api/") &&
        !url.pathname.endsWith("/currentmicroversion") &&
        !url.pathname.endsWith("/users/sessioninfo"),
      async (route) => {
        await sleep(SLOW_SYNC_MS);
        return route.fallback();
      },
    );

    /**
     * Stops the server, writes the model's root with a current snapshot at `revision` into its
     * row, and starts it again in the same place, so the open sidebar reconnects by itself.
     */
    const withSnapshotAt = async (revision: string) => {
      await turnDesktop?.close();
      turnDesktop = null;
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath);
      try {
        const row = db
          .prepare("SELECT cad_json FROM projection_projects WHERE project_id = ?")
          .get(model.id);
        const stored = row && typeof row.cad_json === "string" ? row.cad_json : null;
        if (stored === null) throw new Error("The model's row holds no CAD state.");
        const cad: {
          catalog?: { roots?: ReadonlyArray<{ elementId: string; kind: string }> } | null;
          [key: string]: unknown;
        } = JSON.parse(stored);
        const kind =
          cad.catalog?.roots?.find((entry) => entry.elementId === source.elementId)?.kind ??
          "assembly";
        const root = {
          rootId: NodeCrypto.randomBytes(32).toString("hex"),
          elementId: source.elementId,
          kind,
          configuration: source.configuration || "default",
          current: {
            snapshotId: NodeCrypto.randomUUID(),
            microversionId: revision,
            createdAt: new Date().toISOString(),
            manifestBytes: 1,
            assetBytes: 1,
          },
          rollback: null,
          lastOutcome: null,
        };
        db.prepare("UPDATE projection_projects SET cad_json = ? WHERE project_id = ?").run(
          JSON.stringify({ ...cad, roots: [root], operation: null, lastOutcome: null }),
          model.id,
        );
        // A chat of the model with a transcript taller than the sidebar, written into the
        // server's read tables once: the drawer is also checked over a chat at its end.
        const seeded = db
          .prepare("SELECT count(*) AS threads FROM projection_threads WHERE thread_id = ?")
          .get(SEEDED_THREAD.id);
        if (seeded?.threads === 0) {
          const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();
          // The thread takes the model's own default AI, as a new thread does.
          db.prepare(
            "INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, runtime_mode, interaction_mode, model_selection_json, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan) SELECT ?, project_id, ?, ?, ?, 'auto', 'default', default_model_selection_json, ?, 0, 0, 0 FROM projection_projects WHERE project_id = ?",
          ).run(SEEDED_THREAD.id, SEEDED_THREAD.title, at(0), at(20), at(18), model.id);
          const insert = db.prepare(
            "INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
          );
          for (const [index, text] of SEEDED_THREAD.messages.entries())
            insert.run(
              NodeCrypto.randomUUID(),
              SEEDED_THREAD.id,
              index % 2 === 0 ? "user" : "assistant",
              text,
              at(index * 2),
              at(index * 2),
            );
        }
      } finally {
        db.close();
      }
      const restartFrom = logged().length;
      // Where pages run on a credential of their own, it dies with the server, and the sidebar
      // then asks for a new one and loads again, dropping what was typed. The wait starts
      // before the restart so a quick reload is not missed; with no reload it ends at its limit.
      const reloaded = tab
        .waitForEvent("framenavigated", {
          predicate: (frame) => frame.url().startsWith(`http://127.0.0.1:${port}`),
          timeout: 20_000,
        })
        .catch(() => undefined);
      turnDesktop = await startDesktop(base, { port, token });
      // The check reads through the tab, so the new server needs this browser's relay first.
      await waitForText(
        () => logged().slice(restartFrom),
        new RegExp(`${turnDesktop.httpUrl} started, and took this browser's relay`),
        60_000,
      );
      await reloaded;
      return turnDesktop;
    };
    const composer = sidebar.locator(
      '[data-embed-shell]:not(:has([data-embed-import])) [data-chat-composer-surface="true"]',
    );
    const drawer = (state: string) => sidebar.locator(`[data-turn-sync="${state}"]`);
    /**
     * Types `text` into the sidebar's emptied composer and presses Enter. A turn the server
     * refused puts its text back in the composer, so it is emptied first. Just after a restart
     * the app may not take a send yet (it is still asking the server which AI is ready), so
     * Enter is pressed again until the gate or a turn shows that it was taken.
     */
    const sendIn = async (
      app: Page | FrameLocator,
      at: ReturnType<FrameLocator["locator"]>,
      text: string,
    ) => {
      await at.waitFor({ timeout: 180_000 });
      const editor = at.locator('[contenteditable="true"]');
      await editor.click({ timeout: 60_000 });
      await editor.press("ControlOrMeta+a");
      await editor.press("Backspace");
      await editor.pressSequentially(text);
      for (let tries = 0; tries < 12; tries++) {
        await editor.press("Enter");
        for (let waited = 0; waited < 5_000; waited += 100) {
          if (
            (await app.locator("[data-turn-sync]").count()) > 0 ||
            turns.some((turn) => turn.text.includes(text))
          )
            return;
          await sleep(100);
        }
      }
    };
    const send = (text: string) => sendIn(sidebar, composer, text);
    const turnWith = async (text: string, limitMs: number) => {
      for (let waited = 0; waited < limitMs; waited += 100) {
        const found = turns.find((turn) => turn.text.includes(text));
        if (found) return found;
        await sleep(100);
      }
      return turns.find((turn) => turn.text.includes(text)) ?? null;
    };
    const checksSince = (from: number) =>
      (
        logged()
          .slice(from)
          .match(/onshape call \S+: GET \S*\/currentmicroversion/g) ?? []
      ).length;

    /**
     * Waits until the sidebar's drawer has shown `state` since `since` (a wall-clock time), as
     * the composer samples saw it: a state that lasts a frame is seen too. Whether it showed.
     */
    const drawerShown = async (state: string, since: number, limitMs: number) => {
      const shown = () =>
        recording
          .composer("onshape sidebar")
          .some((sample) => sample.drawer === state && sample.at >= since);
      for (let waited = 0; !shown() && waited < limitMs; waited += 100) await sleep(100);
      return shown();
    };

    // Up to date: the message goes out with no question.
    await withSnapshotAt(current);
    recording.phase("step 9: up to date, 420 px");
    let logFrom = logged().length;
    let asked = false;
    await send("Up to date: is the wall thick enough?");
    const sentCurrent = await (async () => {
      for (let waited = 0; waited < 15_000; waited += 100) {
        if (await drawer("asking").isVisible()) asked = true;
        const found = turns.find((turn) => turn.text.includes("Up to date"));
        if (found) return found;
        await sleep(100);
      }
      return null;
    })();
    await sleep(500);
    await shot(tab, "turn-sync-up-to-date.png");
    checks["step 9: up to date, a message in the sidebar sends with no question"] =
      sentCurrent !== null && !asked;
    checks["step 9: the sidebar checked Onshape through the tab before it sent"] =
      checksSince(logFrom) >= 1;

    // Stale: Onshape has a revision the model was not synced at.
    const stale = "0".repeat(24);
    const restarted = await withSnapshotAt(stale);
    recording.phase("step 9: stale, Yes, failed, 420 px");
    logFrom = logged().length;
    await send("Stale: check the wall again.");
    await drawer("asking").waitFor({ timeout: 60_000 });
    await sleep(300);
    await shot(tab, "turn-sync-asking.png");
    const heldWhileAsking = turns.every((turn) => !turn.text.includes("Stale"));
    const askingText = await drawer("asking").innerText();
    checks['step 9: with the model out of date, the sidebar asks "Do you want to sync the CAD?"'] =
      askingText.includes("Do you want to sync the CAD?") &&
      askingText.includes("Onshape has changes since the last sync.");
    checks["step 9: the message waits while the question is open"] = heldWhileAsking;
    // The browser route syncs only on a click: the question has no way to stop asking.
    const answers = await drawer("asking").getByRole("button").allInnerTexts();
    seen.turnSyncAnswers = answers;
    checks["step 9: the question offers Yes and No only"] =
      answers.map((label) => label.trim()).join(",") === "Yes,No";
    const yesAt = Date.now();
    await drawer("asking").getByRole("button", { name: "Yes" }).click();
    const syncing = await drawer("syncing")
      .waitFor({ timeout: 5_000 })
      .then(
        () => true,
        () => false,
      );
    if (syncing) await shot(tab, "turn-sync-syncing.png");
    const sentStale = await turnWith("Stale", 120_000);
    const afterSync = (await shell(restarted)).projects.find((project) => project.id === model.id);
    const outcome = afterSync?.cad?.lastOutcome;
    const outcomeAt = outcome?.completedAt ? Date.parse(outcome.completedAt) : Number.NaN;
    await drawer("failed")
      .waitFor({ timeout: 30_000 })
      .catch(() => undefined);
    await sleep(300);
    await shot(tab, "turn-sync-failed.png");
    const failedText = (await drawer("failed").isVisible())
      ? await drawer("failed").innerText()
      : "";
    seen.turnSyncStale = { syncing, outcome, sentAt: sentStale?.at ?? null, yesAt, failedText };
    checks["step 9: Yes syncs through the tab, and the message sends after the sync ended"] =
      outcome?.kind === "sync" &&
      sentStale !== null &&
      outcomeAt >= yesAt - 1_000 &&
      sentStale.at >= outcomeAt - 1_000;
    checks["step 9: the failed sync's drawer says the message went with the last synced model"] =
      failedText.includes("Could not sync.") &&
      failedText.includes("Sent with the last synced model.");

    // At 360 px, over the seeded chat at its end. Escape on the question closes the drawer with
    // nothing sent. Then Yes starts a sync that runs past 10 seconds, which offers "Send now", and
    // fails; Retry syncs again, and fails again. Then a message sent while the failed note shows:
    // the drawer goes from the note to the check and the question without closing, and No sends.
    recording.phase("step 9: drag to 360 px, open the seeded chat");
    await dragSidebar(tab, 360);
    await sidebar.locator('[data-embed-tab="threads"]').click({ timeout: 60_000 });
    await sidebar
      .locator('[data-embed-panel="threads"] [data-thread-item]', { hasText: SEEDED_THREAD.title })
      .locator('[data-testid^="thread-title-"]')
      .click({ timeout: 60_000 });
    await sidebar
      .locator('[data-message-role="assistant"]', { hasText: "Answer 5:" })
      .waitFor({ timeout: 60_000 });
    await sleep(1_000);
    recording.phase("step 9: seeded chat, stale, Escape, 360 px");
    const narrowFrom = Date.now();
    await send("Narrow: and the bolts?");
    await drawer("asking").waitFor({ timeout: 60_000 });
    await sleep(300);
    await shot(tab, "turn-sync-asking-360.png");
    await tab.keyboard.press("Escape");
    const escaped = await drawer("asking")
      .waitFor({ state: "detached", timeout: 10_000 })
      .then(
        () => !turns.some((turn) => turn.text.includes("Narrow:")),
        () => false,
      );
    await sleep(1_000);
    recording.phase("step 9: seeded chat, stale, Yes, slow sync, failed, Retry, 360 px");
    await send("Narrow: and the bolts?");
    await drawer("asking").waitFor({ timeout: 60_000 });
    slowSync = true;
    await drawer("asking").getByRole("button", { name: "Yes" }).click();
    const sendNowShown = await drawer("syncing")
      .getByRole("button", { name: "Send now" })
      .waitFor({ timeout: 30_000 })
      .then(
        () => true,
        () => false,
      );
    await shot(tab, "turn-sync-slow-360.png");
    slowSync = false;
    await drawer("failed").waitFor({ timeout: 60_000 });
    await sleep(300);
    await shot(tab, "turn-sync-failed-360.png");
    const retryFrom = Date.now();
    await drawer("failed").getByRole("button", { name: "Retry" }).click();
    const retried =
      (await drawerShown("syncing", retryFrom, 10_000)) &&
      (await drawerShown("failed", retryFrom, 60_000));
    await sleep(1_000);
    recording.phase("step 9: seeded chat, from the failed note, No, 360 px");
    await send("Narrow again: and the nuts?");
    await drawer("asking").waitFor({ timeout: 60_000 });
    await drawer("asking").getByRole("button", { name: "No" }).click();
    const sentAfterNo = (await turnWith("Narrow again:", 30_000)) !== null;
    await sleep(1_500);
    const narrowStates = new Set(
      recording
        .composer("onshape sidebar")
        .filter((sample) => sample.at >= narrowFrom)
        .map((sample) => sample.drawer),
    );
    seen.turnSyncNarrow = { escaped, sendNowShown, retried, sentAfterNo };
    checks[
      "step 9: at 360 px over a chat the drawer asks, closes on Escape, syncs, offers Send now, fails, retries, and sends on No"
    ] =
      escaped &&
      sendNowShown &&
      retried &&
      sentAfterNo &&
      ["checking", "asking", "syncing", "failed"].every((state) => narrowStates.has(state));
    recording.phase("step 9: desktop layout");

    // The desktop layout: a plain tab on the server, on the same model, never asks.
    const sidebarApp = tab
      .frames()
      .find((frame) => frame.url().startsWith(restarted.httpUrl.replace(/\/$/, "")));
    const threadPath = sidebarApp ? new URL(sidebarApp.url()).pathname : "/";
    const desktopTab = await turnBrowser.newPage();
    recording.label(desktopTab, "desktop");
    // At the browser's own size: a smaller one would shrink the window under the Onshape tab,
    // whose sidebar then loses clicks (see `launchWithExtension`).
    await desktopTab.goto(
      embeddedAppUrl({
        server: restarted.httpUrl,
        search: new URLSearchParams({ path: threadPath }).toString(),
        token: restarted.token,
      }),
    );
    const desktopLogFrom = logged().length;
    await sendIn(
      desktopTab,
      desktopTab.locator('[data-chat-composer-surface="true"]'),
      "Desktop: stale model, no question.",
    );
    const sentDesktop = await turnWith("Desktop:", 15_000);
    const desktopAsked = (await desktopTab.locator("[data-turn-sync]").count()) > 0;
    await sleep(500);
    await desktopTab.screenshot({ path: NodePath.join(out, "turn-sync-desktop.png") });
    checks["step 9: the desktop layout sends at once and never shows the prompt or checks"] =
      sentDesktop !== null && !desktopAsked && checksSince(desktopLogFrom) === 0;

    // The drawer's heights in each flow, and what moved in the sidebar.
    const flows = drawerFlows(recording.composer("onshape sidebar"));
    const sidebarShifts = recording.shifts("onshape sidebar");
    const moves = chatMoves(recording.composer("onshape sidebar"));
    // The drawer closing on Escape over the seeded chat, with nothing sent: the chat follows the
    // composer down. One step of the whole drawer's height is a jump.
    const escapeClose = moves.filter((move) => move.shrank && move.phase.includes("Escape"));
    seen.turnSyncLayout = {
      flows,
      chatMoves: moves,
      sidebarShift: totalShift(sidebarShifts),
      desktopShift: totalShift(recording.shifts("desktop")),
      ranked: rankShiftSources(sidebarShifts).slice(0, 12),
    };
    const widths = (low: number, high: number) =>
      flows.some((flow) => flow.viewportWidth >= low && flow.viewportWidth <= high);
    checks["step 9: the drawer keeps one height through each flow, at 420 and 360 px"] =
      widths(400, 420) &&
      widths(340, 360) &&
      flows.every(
        (flow) =>
          Math.max(...flow.heights) - Math.min(...flow.heights) <= 1 &&
          flow.reopenedAfterMs === undefined,
      );
    checks["step 9: when the drawer closes over a chat, the chat glides down with no jump"] =
      escapeClose.length > 0 &&
      escapeClose.every((move) => move.largestStep <= CHAT_STEP_LIMIT_PX) &&
      escapeClose.reduce((sum, move) => sum + move.net, 0) > 0;
    checks[
      `step 9: the sidebar's layout shift stays at or under ${TURN_SYNC_SHIFT_LIMIT} for the whole step`
    ] = totalShift(sidebarShifts) <= TURN_SYNC_SHIFT_LIMIT;

    // Step 10 runs after step 9's layout checks, on the same sidebar, back in the seeded chat.
    await tab.bringToFront();
    checks["step 9: the step finished"] = false;
    await sendJourneys({
      tab,
      sidebar,
      composer,
      drawer,
      turns,
      turnWith,
      model: model.id,
      desktop: restarted,
      answerWith: (revision) => (answeredRevision = revision),
      shot,
    });
    checks["step 9: the step finished"] = true;
  } catch (cause) {
    checks["step 9: the step finished"] = false;
    console.error(cause);
    for (const [index, open] of (turnBrowser?.pages() ?? []).entries())
      await open
        .screenshot({ path: NodePath.join(out, `turn-sync-failed-${index}.png`), timeout: 30_000 })
        .catch(() => {});
  } finally {
    layout?.write("layout-shifts-turn-sync");
    await turnBrowser?.close().catch(() => undefined);
    await turnDesktop?.close().catch(() => undefined);
  }
}

/** Writes `summary.json`, prints each check, and sets the exit code. */
function report() {
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    JSON.stringify({ checks, ...seen }, null, 2),
  );
  for (const [check, passed] of Object.entries(checks))
    console.log(passed ? "pass" : "FAIL", check);
  console.log(out);
  process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
}

/**
 * 11. The desktop's host goes from too old to compatible while the browser stays open, with a
 * desktop, browser and base dir of its own. Before: the page shows the desktop's card, and no
 * server gets the relay. The desktop's launcher is then written for a current host, as an update
 * does. After Try again, with no browser restart: the page frames the app, the server has the
 * relay, and a read the desktop starts goes through this browser.
 */
async function hostUpgrade(onshapeUrl: string) {
  const base = baseAt(NodePath.join(out, "upgrade-base"));
  const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-upgrade-profile-"));
  const logged = () =>
    NodeFS.existsSync(base.hostLog) ? NodeFS.readFileSync(base.hostLog, "utf8") : "";
  let upgradeBrowser: BrowserContext | null = null;
  let upgradeDesktop: Desktop | null = null;
  try {
    upgradeDesktop = await startDesktop(base);
    const server = upgradeDesktop;
    // A host whose protocol is older than this extension works with.
    installForUserDataDir(profile, {
      runtimeFile: base.runtimeFile,
      e2eHostHello: JSON.stringify({ protocol: 0, version: "0.0.1" }),
    });
    const dist = NodePath.join(packageDir, "dist");
    upgradeBrowser = await chromium.launchPersistentContext(profile, {
      executablePath: findChromium(),
      headless: true,
      viewport: { width: 1280, height: 800 },
      // As `launchWithExtension`, on a profile this step keeps, to write its launcher again.
      args: [
        `--disable-extensions-except=${dist}`,
        `--load-extension=${dist}`,
        "--enable-unsafe-swiftshader",
      ],
    });
    const page = upgradeBrowser.pages()[0] ?? (await upgradeBrowser.newPage());
    await page.goto(toolbarUrl);
    const before = await settled(page);
    await page.screenshot({ path: NodePath.join(out, "upgrade-before.png") });
    // Hosts started for this browser so far, each let go: none gave the server the relay.
    await sleep(2_000);
    const relayBefore = logged().includes("took this browser's relay");

    // The update: the launcher now starts a current host. The browser stays open.
    installForUserDataDir(profile, { runtimeFile: base.runtimeFile });
    const logStart = logged().length;
    await Promise.all([
      page.waitForEvent("load"),
      page.locator("#status .card").getByRole("button", { name: "Try again" }).click(),
    ]);
    const after = await settled(page);
    await page.screenshot({ path: NodePath.join(out, "upgrade-after.png") });
    const loggedAfter = () => logged().slice(logStart);
    const given = await waitForText(loggedAfter, /took this browser's relay/, 30_000);

    // A read the desktop starts: a model made from the document's link in a plain tab on the
    // server, as in step 0. The host's log names the relayed call and Onshape's answer.
    const documentId = parseOnshapeTabUrl(onshapeUrl)?.documentId ?? "";
    const desktopTab = await upgradeBrowser.newPage();
    await desktopTab.goto(
      embeddedAppUrl({ server: server.httpUrl, search: "", token: server.token }),
    );
    await desktopTab.getByLabel("Onshape link").fill(onshapeUrl, { timeout: 120_000 });
    await desktopTab.getByLabel("CAD name").fill("After the update");
    await desktopTab.getByRole("button", { name: "Continue" }).click();
    const asked = await waitForText(loggedAfter, readOf(documentId), 120_000);
    const answer = asked
      ? await waitForText(
          loggedAfter,
          new RegExp(`onshape call ${asked[1]} answered (\\d+)`),
          60_000,
        )
      : null;
    seen.hostUpgrade = {
      before,
      relayBefore,
      after,
      given: given?.[0] ?? null,
      read: asked?.[0] ?? null,
      status: answer?.[1] ?? null,
      hosts: hostProcesses(base.runtimeFile).hosts.length,
    };
    checks["upgrade: a host too old ends the page on the desktop's card, and gets no relay"] =
      before.reason === "desktop_too_old" && !relayBefore;
    checks[
      "upgrade: after the desktop's update, Try again reaches the app, with no browser restart"
    ] = after.state === "ready" && given !== null;
    checks["upgrade: then a read the desktop starts goes through the browser's relay"] =
      answer !== null && /^2\d\d$/.test(answer[1] ?? "");
  } catch (cause) {
    checks["upgrade: the step finished"] = false;
    console.error(cause);
  } finally {
    await upgradeBrowser?.close().catch(() => undefined);
    await upgradeDesktop?.close().catch(() => undefined);
    NodeFS.rmSync(profile, { recursive: true, force: true });
  }
}

if (values.only === "turn-sync") {
  await turnSyncInSidebar(onshapeUrl);
  report();
  process.exit();
}
if (values.only === "host-upgrade") {
  await hostUpgrade(onshapeUrl);
  report();
  process.exit();
}

await browserRelay(onshapeUrl);

try {
  // The host as the desktop app registers it: attached to this base dir's runtime file. It copies
  // what it sends the browser to the wire log, so this run can read it.
  browser = await launchWithExtension({ runtimeFile, e2eWireLog: wireLog });
  /** The plain tabs on the server, which stand in for the desktop app's own window. */
  const desktopPages = new Set<Page>();
  /**
   * Each request any other page of this browser sent: its address, headers and body. The
   * desktop's token must be in none of them.
   */
  const browserRequests: string[] = [];
  browser.on("request", (request) => {
    let page: Page | null = null;
    try {
      page = request.frame().page();
    } catch {
      // A request with no frame, such as a worker's.
    }
    if (page !== null && desktopPages.has(page)) return;
    browserRequests.push(
      `${request.url()} ${JSON.stringify(request.headers())} ${request.postData() ?? ""}`,
    );
  });
  const toolbar = browser.pages()[0] ?? (await browser.newPage());
  const pageErrors: string[] = [];
  toolbar.on("pageerror", (error) => pageErrors.push(error.message));
  /** Each call the extension's pages made to a server's API: its origin, what it was, and when. */
  const apiCalls: Array<{ readonly origin: string; readonly call: string; readonly at: number }> =
    [];
  browser.on("response", (response) => {
    const url = new URL(response.url());
    if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/api/"))
      apiCalls.push({
        origin: url.origin,
        call: `${response.status()} ${response.request().method()} ${url.pathname}`,
        at: Date.now(),
      });
  });
  /**
   * From when the server stopped to start again in place, to when the page had a new credential.
   * A server that starts again knows no credential from before, so the apps' calls in between
   * may be refused. Set in step 4.
   */
  let forgottenCredentials = { from: Number.POSITIVE_INFINITY, to: Number.POSITIVE_INFINITY };
  /**
   * Each request any page of this browser sent to a server on this machine, with when, and whether
   * the extension's own page sent it (its script, not the app it frames, and not the frame's own
   * load). The extension's page is to send none: the app tells it when the server is gone.
   */
  const serverRequests: Array<{
    readonly at: number;
    readonly path: string;
    readonly byExtensionPage: boolean;
  }> = [];
  browser.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname !== "127.0.0.1") return;
    let sender = "";
    try {
      sender = request.frame().url();
    } catch {
      // A request with no frame, such as a worker's.
    }
    serverRequests.push({
      at: Date.now(),
      path: url.pathname,
      byExtensionPage: sender.startsWith("chrome-extension://") && !request.isNavigationRequest(),
    });
  });

  // 1. No desktop is running: there is no runtime file yet.
  await toolbar.goto(toolbarUrl);
  const idle = await settled(toolbar);
  await toolbar.screenshot({ path: NodePath.join(out, "not-running-toolbar.png") });
  checks["with no desktop running, the toolbar page shows the isn't-running card"] =
    isNotRunningCard(idle);
  checks["the isn't-running card in a tab offers Try again, and no Close"] =
    idle.buttons.includes("Try again") && !idle.buttons.includes("Close");
  const hostsAtStart = hostProcesses();
  checks["with no desktop running, the host runs and has started no process"] =
    hostsAtStart.hosts.length === 1 && hostsAtStart.started.length === 0;
  seen.notRunning = { toolbar: idle };

  const onshapeTab = await browser.newPage();
  const sidebarPage = () => onshapeTab.frameLocator("#cadsense-poc-panel iframe");
  await onshapeTab.setViewportSize({ width: 1440, height: 900 });
  await onshapeTab.goto(onshapeUrl, { waitUntil: "domcontentloaded" });
  await onshapeTab.waitForFunction(() => document.title.includes(" | "), null, {
    timeout: 120_000,
  });
  await onshapeTab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
  await onshapeTab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
  const idleSidebar = await settled(sidebarPage());
  // The page's own loading mark fades out over the card.
  await onshapeTab.waitForTimeout(LIST_FADE_MS);
  await onshapeTab
    .screenshot({ path: NodePath.join(out, "not-running-sidebar.png"), timeout: 60_000 })
    .catch(() => undefined);
  checks["with no desktop running, the Onshape sidebar shows the card, with Try again and Close"] =
    isNotRunningCard(idleSidebar) &&
    idleSidebar.buttons.includes("Try again") &&
    idleSidebar.buttons.includes("Close");
  seen.notRunning = { toolbar: idle, sidebar: idleSidebar };

  // The desktop starts. Try again reaches its app.
  desktop = await startDesktop(mainBase);
  let first = desktop;
  seen.first = { httpUrl: first.httpUrl };
  await toolbar.bringToFront();
  await toolbar.getByRole("button", { name: "Try again" }).click();
  await toolbar.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  const toolbarApp = toolbar.frameLocator("#app");
  await toolbarApp.getByText("Set up Cadsense").waitFor({ timeout: 120_000 });
  await toolbar.screenshot({ path: NodePath.join(out, "try-again-toolbar.png") });
  checks["after the desktop starts, Try again reaches its app in the toolbar page"] =
    (await appOrigin(toolbar)) === new URL(first.httpUrl).origin;

  // The page runs on a credential of its own: what the app keeps for its server is not the
  // runtime file's token, and the relay route refuses it.
  const pageCredential = await pageCredentialOf(toolbar);
  const relayWithPageCredential = await fetch(new URL("api/onshape/session-relay", first.httpUrl), {
    method: "PUT",
    headers: { authorization: `Bearer ${pageCredential}`, "content-type": "application/json" },
    body: JSON.stringify({
      socketPath: NodePath.join(out, "not-a-relay.sock"),
      secret: "x".repeat(32),
    }),
  });
  seen.pageCredential = {
    length: pageCredential.length,
    relayRegistration: relayWithPageCredential.status,
  };
  checks["the toolbar page's credential is its own, not the runtime file's token"] =
    pageCredential.length > 0 && !desktopTokens.has(pageCredential);
  checks["the relay route refuses the page's credential"] = relayWithPageCredential.status === 403;

  // 2. The "desktop": a plain tab on the server's own address, as the desktop app's window is.
  // It adds the CAD file as a model through the setup screen, as a person would.
  const desktopTab = await browser.newPage();
  desktopPages.add(desktopTab);
  await desktopTab.goto(embeddedAppUrl({ server: first.httpUrl, search: "", token: first.token }));
  await desktopTab.getByText("File on this computer").click({ timeout: 120_000 });
  await desktopTab.getByPlaceholder("~/cad/my-robot").fill(modelDir);
  await desktopTab.getByRole("button", { name: "Scan" }).click();
  await desktopTab.getByText(NodePath.basename(modelFile)).first().click();
  await desktopTab.getByRole("button", { name: "Continue" }).click();
  await desktopTab
    .getByRole("button", { name: `Open ${NodePath.basename(modelDir)}` })
    .click({ timeout: 300_000 });
  await desktopTab.waitForSelector('[data-chat-composer-surface="true"]', { timeout: 60_000 });
  const model = (await shell(first)).projects.find(
    (project) => project.title === NodePath.basename(modelDir),
  );
  if (!model) throw new Error("The model made in the desktop tab is not in the server's list.");
  // And a thread in it, through the server's own command route from that tab. No agent runs.
  const threadId = `attach-e2e-${Date.now()}`;
  const threadTitle = "Made in the desktop app";
  const created = await desktopTab.evaluate(
    async ({ token, command }) =>
      (
        await fetch("/api/orchestration/dispatch", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(command),
        })
      ).status,
    {
      token: first.token,
      command: {
        type: "thread.create",
        commandId: `attach-e2e-command-${Date.now()}`,
        threadId,
        projectId: model.id,
        title: threadTitle,
        modelSelection: { instanceId: "claude", model: "claude-haiku" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      },
    },
  );
  const threadRow = `[data-testid="thread-title-${threadId}"]`;
  await desktopTab.locator(threadRow).waitFor({ timeout: 60_000 });
  await desktopTab.waitForTimeout(LIST_FADE_MS);
  await desktopTab.screenshot({ path: NodePath.join(out, "desktop-tab.png") });
  checks["a model and a thread are made in a plain tab on the desktop's server"] =
    created === 200 && (await desktopTab.locator(threadRow).innerText()).includes(threadTitle);
  seen.made = { model: model.title, projectId: model.id, threadId, dispatchStatus: created };

  // The extension's toolbar page lists them: it is the same server.
  await toolbar.bringToFront();
  await toolbar.reload();
  await toolbar.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  await toolbarApp.locator(threadRow).waitFor({ timeout: 120_000 });
  await toolbar.waitForTimeout(LIST_FADE_MS);
  await toolbar.screenshot({ path: NodePath.join(out, "toolbar-shared.png") });
  checks["the extension's toolbar page lists the model and thread made in the desktop tab"] =
    (await toolbarApp.locator(threadRow).innerText()).includes(threadTitle) &&
    (await toolbarApp.getByText(model.title).count()) > 0;

  const tab = onshapeTab;
  const documentId = parseOnshapeTabUrl(tab.url())?.documentId ?? "";
  const logStart = NodeFS.existsSync(hostLog) ? NodeFS.statSync(hostLog).size : 0;
  // The sidebar still shows the card from before the desktop started.
  await tab.bringToFront();
  await sidebarPage().getByRole("button", { name: "Try again" }).click();
  const inTab = sidebarPage().frameLocator("#app");
  await inTab.locator("[data-embed-shell][data-embed-project]").waitFor({ timeout: 120_000 });
  checks["after the desktop starts, Try again reaches its app in the Onshape sidebar"] = true;

  // 3. The sidebar makes the document's model and the server reads Onshape for it. This profile
  // is signed out, so the import ends asking the user to sign in. A signed-in one ends at the
  // composer.
  const composer = inTab.locator(
    '[data-embed-shell]:not(:has([data-embed-import])) [data-chat-composer-surface="true"]',
  );
  const signIn = inTab.locator('[data-embed-import] [data-embed-failure="sign-in"]');
  await composer.or(signIn).first().waitFor({ timeout: 900_000 });
  await tab
    .screenshot({ path: NodePath.join(out, "onshape-sidebar.png"), timeout: 60_000 })
    .catch(() => undefined);
  const relayed = NodeFS.readFileSync(hostLog, "utf8").slice(logStart);
  const relayedCalls = relayed.match(/onshape call \S+: \S+ \S+/g) ?? [];
  const answers = relayed.match(/onshape call \S+ answered \d+/g) ?? [];
  seen.relayed = { calls: relayedCalls, answers, signedOut: await signIn.isVisible() };
  checks["the attached server's Onshape read of the document went through the browser's relay"] =
    relayedCalls.some((call) => call.includes(`/d/${documentId}/`)) &&
    answers.some((answer) => / answered 2\d\d$/.test(answer)) &&
    !relayed.includes("refused relay request");
  const documentModel = (await shell(first)).projects.find(
    (project) => project.onshapeSource?.documentId === documentId,
  );
  seen.documentModel = documentModel ?? null;
  checks["the sidebar's model for the document is in the desktop's database"] =
    documentModel !== undefined;
  // Made in the sidebar, it reads through the browser only, and its last operation (the import,
  // which ends asking to sign in) ran through the browser: on no key, which it names none of.
  const sidebarAccess = documentModel?.onshapeSource
    ? onshapeProjectAccess(documentModel.onshapeSource)
    : null;
  seen.sidebarAccess = { access: sidebarAccess, lastOutcome: documentModel?.cad?.lastOutcome };
  checks["the sidebar's model reads Onshape through the browser only, and ran on no key"] =
    sidebarAccess?.mode === "browser-only" &&
    documentModel?.cad?.lastOutcome?.apiCalls?.route === "browser-session";

  // The sidebar's Threads tab lists the desktop's model, under this document's, with its thread.
  await inTab.locator('[data-embed-tab="threads"]').click();
  const threads = inTab.locator('[data-embed-panel="threads"]');
  await threads.waitFor({ timeout: 10_000 });
  const modelRow = threads.locator("[data-sidebar-project]", { hasText: model.title });
  await modelRow.first().waitFor({ timeout: 60_000 });
  if ((await modelRow.first().getAttribute("data-expanded")) !== "true")
    await modelRow.first().locator('> [data-sidebar="menu-button"]').click();
  const sharedThread = threads.locator(threadRow);
  const listed = await sharedThread.waitFor({ timeout: 30_000 }).then(
    () => true,
    () => false,
  );
  // The rows fade in.
  await tab.waitForTimeout(400);
  await tab
    .locator("#cadsense-poc-panel")
    .screenshot({ path: NodePath.join(out, "onshape-threads.png"), timeout: 60_000 })
    .catch(() => undefined);
  checks["the Onshape sidebar's Threads tab lists the model and thread made in the desktop tab"] =
    listed && (await sharedThread.innerText()).includes(threadTitle);

  // And the other way: the desktop tab lists the model the sidebar made.
  await desktopTab.bringToFront();
  const title = documentModel?.title ?? "";
  const inDesktop = await desktopTab
    .locator("[data-sidebar-project]", { hasText: title })
    .first()
    .waitFor({ timeout: 60_000 })
    .then(
      () => title !== "",
      () => false,
    );
  await desktopTab.waitForTimeout(LIST_FADE_MS);
  await desktopTab.screenshot({ path: NodePath.join(out, "desktop-tab-onshape.png") });
  checks["the desktop tab lists the model the Onshape sidebar made"] = inDesktop;

  // 4. The desktop's server process stops and starts again in the same place. Nothing asks the
  // host. The new server knows no relay until the host, which watches the runtime file, gives
  // it this browser's. It knows none of the pages' credentials either: the apps' reconnects are
  // refused, they tell their pages the server is lost, and each page asks the host again and
  // starts over with a new credential.
  const restartLogStart = NodeFS.statSync(hostLog).size;
  const sinceRestart = () => NodeFS.readFileSync(hostLog, "utf8").slice(restartLogStart);
  const given = `${first.httpUrl} started, and took this browser's relay`;
  const credentialBefore = await pageCredentialOf(toolbar);
  forgottenCredentials = { from: Date.now(), to: Number.POSITIVE_INFINITY };
  await first.close();
  desktop = null;
  desktop = await startDesktop(mainBase, { port: first.port, token: first.token });
  first = desktop;
  for (let waited = 0; !sinceRestart().includes(given) && waited < 30_000; waited += 100)
    await sleep(100);
  // Read now, before anything is done to a page.
  const unasked = sinceRestart();
  checks[
    "a server started again on the same port and token gets the host's relay with no page asking"
  ] = unasked.includes(given) && !unasked.includes("server ready at");
  /** The toolbar page's credential once it is a new one that the new server accepts, or "". */
  let credentialAfter = "";
  for (let waited = 0; waited < 90_000 && credentialAfter === ""; waited += 500) {
    const now = await pageCredentialOf(toolbar).catch(() => "");
    if (now !== "" && now !== credentialBefore && (await authenticates(first.httpUrl, now)))
      credentialAfter = now;
    else await sleep(500);
  }
  forgottenCredentials = { ...forgottenCredentials, to: Date.now() };
  seen.forgottenCredentials = {
    ms: forgottenCredentials.to - forgottenCredentials.from,
    replaced: credentialAfter !== "",
  };
  checks["the server started again forgot the page's credential, and the page got a new one"] =
    credentialBefore !== "" &&
    (await authenticates(first.httpUrl, credentialBefore)) === false &&
    credentialAfter !== "" &&
    !desktopTokens.has(credentialAfter);
  await tab.bringToFront();
  const readAgain = await readThroughRelay(inTab, documentId, restartLogStart);
  seen.samePlaceRestart = readAgain;
  checks["that server's Onshape read of the document went through the browser's relay"] =
    readAgain.answered && unasked.includes(given);

  // From here this script holds the extension background's reads of the document: a read stays
  // in the background, not answered, until the script lets it go. So each step below happens in
  // the order written, whatever the network does. The Onshape page's own requests go on.
  const isRead = (url: URL) =>
    url.pathname.startsWith("/api/v17/") && url.pathname.includes(`/d/${documentId}/`);
  /** The reads held in the background now. */
  const held: Array<{ readonly path: string; readonly route: Route }> = [];
  let holding = true;
  const routedBrowser = browser;
  await routedBrowser.route(isRead, (route) => {
    if (!holding || route.request().serviceWorker() === null) return route.continue();
    held.push({ path: new URL(route.request().url()).pathname, route });
  });
  /** The held read the host's log line `asked` is about, once it is in the background. */
  const heldFor = async (asked: RegExpExecArray | null) => {
    if (asked === null) return undefined;
    for (let waited = 0; waited < 30_000; waited += 100) {
      const found = held.find(({ path }) => path === asked[2]);
      if (found) return found;
      await sleep(100);
    }
    return undefined;
  };
  /**
   * How the held read ends when the background stops it, for at most `limitMs`: Chrome's error
   * text for the background's fetch, or null when the fetch was not stopped. It is taken out of
   * `held`.
   */
  const stoppedInBackground = (read: (typeof held)[number] | undefined, limitMs: number) => {
    if (!read) return Promise.resolve(null);
    held.splice(held.indexOf(read), 1);
    return routedBrowser
      .waitForEvent("requestfailed", {
        predicate: (request) => request === read.route.request(),
        timeout: limitMs,
      })
      .then(
        (request) => request.failure()?.errorText ?? "",
        () => null,
      );
  };

  // The server stops waiting for a read, at its deadline of a minute. The host hears the
  // server's connection close and tells the browser, and the background stops its fetch.
  const deadlineLogStart = NodeFS.statSync(hostLog).size;
  const sinceDeadline = () => NodeFS.readFileSync(hostLog, "utf8").slice(deadlineLogStart);
  const lateAsked = await askRead(inTab, documentId, deadlineLogStart);
  const lateStopped = stoppedInBackground(await heldFor(lateAsked), 90_000);
  const dropped = lateAsked
    ? await waitForText(
        sinceDeadline,
        new RegExp(`onshape call ${lateAsked[1]} dropped: the server stopped waiting`),
        90_000,
      )
    : null;
  const lateEnd = await lateStopped;
  seen.deadline = {
    read: lateAsked?.[0] ?? null,
    dropped: dropped?.[0] ?? null,
    background: lateEnd,
  };
  checks["a read the server stopped waiting for is stopped in the background"] =
    dropped !== null && lateEnd !== null && lateEnd.includes("ERR_ABORTED");

  // The host is killed while a read is in the background:
  //   the old host's read is in the background -> the host is killed -> the background stops
  //   that read, which nobody waits for, and starts a new host -> the new host's read is in the
  //   background -> Onshape answers it.
  const killLogStart = NodeFS.statSync(hostLog).size;
  const sinceKill = () => NodeFS.readFileSync(hostLog, "utf8").slice(killLogStart);
  const oldHost = hostProcesses().hosts[0];
  const oldAsked = await askRead(inTab, documentId, killLogStart);
  const oldHeld = await heldFor(oldAsked);
  const oldStopped = stoppedInBackground(oldHeld, 60_000);
  // Only the host this run's browser started, found by this run's runtime file.
  if (oldHost !== undefined && oldHeld) process.kill(oldHost, "SIGKILL");
  const oldEnd = await oldStopped;
  const newHostGiven = await waitForText(
    sinceKill,
    new RegExp(`${first.httpUrl} runs, and took this browser's relay as the host started`),
    60_000,
  );
  const hostsAfterKill = hostProcesses();
  // The server's next read goes to the new host, which passes it to the background.
  const newLogStart = NodeFS.statSync(hostLog).size;
  const newAsked = newHostGiven ? await askRead(inTab, documentId, newLogStart) : null;
  const newHeld = await heldFor(newAsked);
  // The new read, and every other from here on, goes on to Onshape.
  holding = false;
  for (const { route } of held) await route.continue().catch(() => undefined);
  const newAnswer = newAsked
    ? await waitForText(
        sinceKill,
        new RegExp(`onshape call ${newAsked[1]} answered (\\d+)`),
        60_000,
      )
    : null;
  await routedBrowser.unroute(isRead);
  const afterKill = sinceKill();
  const relayOf = (asked: RegExpExecArray | null) => asked?.[1]?.split(":")[0] ?? null;
  seen.hostKilled = {
    oldHost: oldHost ?? null,
    hostsAfterKill,
    oldRead: oldAsked?.[0] ?? null,
    oldReadInBackground: oldEnd,
    newRead: newAsked?.[0] ?? null,
    newStatus: newAnswer ? Number(newAnswer[1]) : null,
  };
  checks[
    "a host killed with a read in the background is replaced, and the new host gives its relay"
  ] =
    oldHeld !== undefined &&
    newHostGiven !== null &&
    hostsAfterKill.hosts.length === 1 &&
    hostsAfterKill.hosts[0] !== oldHost &&
    hostsAfterKill.started.length === 0;
  checks[
    "the read the killed host left in the background is stopped there, and no host gets an answer"
  ] =
    oldAsked !== null &&
    oldEnd !== null &&
    oldEnd.includes("ERR_ABORTED") &&
    !afterKill.includes(`onshape call ${oldAsked[1]} answered`);
  checks["the new host's reads have ids no read of the old host had"] =
    relayOf(oldAsked) !== null &&
    relayOf(newAsked) !== null &&
    relayOf(oldAsked) !== relayOf(newAsked);
  // Onshape's own answer, whatever it is: this signed-out browser is refused the assembly
  // (401). Not 0, which is a call the browser did not make.
  checks["a read made after the host was replaced got Onshape's answer through the relay"] =
    newHeld !== undefined && newAnswer !== null && Number(newAnswer[1]) >= 200;

  const origins = [...new Set(apiCalls.map(({ origin }) => origin))];
  seen.apiCalls = { origins, count: apiCalls.length, sample: apiCalls.slice(0, 20) };
  checks["every API call of the extension's pages went to the runtime file's address"] =
    apiCalls.length > 0 && origins.length === 1 && origins[0] === new URL(first.httpUrl).origin;
  // Except, after the server started again in place, calls with a credential it had forgotten.
  const refused = apiCalls.filter(
    ({ call, at }) =>
      (call.startsWith("401") || call.startsWith("403")) &&
      !(at >= forgottenCredentials.from && at <= forgottenCredentials.to),
  );
  seen.refusedApiCalls = refused;
  checks["every one of them was authorized, but for the credential the restarted server forgot"] =
    refused.length === 0;
  const logged = NodeFS.readFileSync(hostLog, "utf8");
  checks["the host's log, beside the runtime file, holds no token"] =
    logged.includes(first.httpUrl) && !logged.includes(first.token);

  // An open page that nobody touches costs the server nothing: for 20 seconds no page asks the
  // server whether it is there. (The extension's page used to, every 5 seconds.)
  await toolbar.bringToFront();
  const idleFrom = Date.now();
  await toolbar.waitForTimeout(IDLE_MS);
  const whileIdle = serverRequests.filter(({ at }) => at >= idleFrom);
  seen.idle = { ms: IDLE_MS, requests: whileIdle.map(({ path }) => path) };
  checks[
    "an open page left idle for 20 seconds sends no request that asks if the server is there"
  ] = whileIdle.every(({ path }) => path !== "/api/auth/session");

  // 5. The desktop closes. A page that shows its app ends on the card by itself: the app says
  // its connection is gone, and the page asks the host. So does a page whose frame never got the
  // app, which stands for a server that went away between the host's answer and the frame's load:
  // here the frame's requests to the server are cut, and it holds a browser error page.
  const stuck = await browser.newPage();
  await stuck.route(`${first.httpUrl}**`, (route) => route.abort());
  await stuck.goto(toolbarUrl);
  const stuckLoaded = await stuck
    .waitForSelector('body[data-backend="ready"]', { timeout: 30_000 })
    .then(
      () => true,
      () => false,
    );
  await toolbar.bringToFront();
  const closedAt = Date.now();
  await first.close();
  desktop = null;
  const closed = await toolbar
    .waitForSelector('body[data-backend="error"]', { timeout: 60_000 })
    .then(
      () => settled(toolbar),
      () => null,
    );
  const closedAfterMs = Date.now() - closedAt;
  await toolbar.screenshot({ path: NodePath.join(out, "closed-toolbar.png") });
  checks["when the desktop closes, an open toolbar page ends on the isn't-running card"] =
    closed !== null && isNotRunningCard(closed);
  await stuck.bringToFront();
  const stuckClosed = await stuck
    .waitForSelector('body[data-backend="error"]', { timeout: 60_000 })
    .then(
      () => settled(stuck),
      () => null,
    );
  await stuck.screenshot({ path: NodePath.join(out, "closed-stuck.png") });
  checks["a page whose frame never got the app ends on the card too, once the desktop is closed"] =
    stuckLoaded && stuckClosed !== null && isNotRunningCard(stuckClosed);
  await stuck.close();
  await toolbar.bringToFront();
  seen.closed = { toolbar: closed, afterMs: closedAfterMs, stuck: stuckClosed, stuckLoaded };

  // It starts again: another port, another token, the same base dir.
  desktop = await startDesktop(mainBase);
  const second = desktop;
  seen.second = { httpUrl: second.httpUrl };
  checks["the restarted desktop is on another port with another token"] =
    second.httpUrl !== first.httpUrl && second.token !== first.token;
  await toolbar.getByRole("button", { name: "Try again" }).click();
  await toolbar.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  await toolbar.frameLocator("#app").locator(threadRow).waitFor({ timeout: 120_000 });
  await toolbar.waitForTimeout(LIST_FADE_MS);
  await toolbar.screenshot({ path: NodePath.join(out, "restarted-toolbar.png") });
  checks["after the restart, Try again reaches the new server, with the same thread"] =
    (await appOrigin(toolbar)) === new URL(second.httpUrl).origin;
  // A page opened anew finds it too.
  const reopened = await browser.newPage();
  await reopened.goto(toolbarUrl);
  await reopened.waitForSelector('body[data-backend="ready"]', { timeout: 120_000 });
  checks["a toolbar page opened after the restart reaches the new server"] =
    (await appOrigin(reopened)) === new URL(second.httpUrl).origin;
  // The Onshape sidebar ended on the card as well. Its Try again reaches the new server, and that
  // server's read of the document goes through the relay: the host gave it the relay, and it works.
  await tab.bringToFront();
  const secondLogStart = NodeFS.statSync(hostLog).size;
  await sidebarPage().getByRole("button", { name: "Try again" }).click({ timeout: 60_000 });
  await inTab.locator("[data-embed-shell][data-embed-project]").waitFor({ timeout: 120_000 });
  const readOnSecond = await readThroughRelay(inTab, documentId, secondLogStart);
  seen.secondServerRead = readOnSecond;
  checks[
    "after the restart on another port, the new server's Onshape read went through the relay"
  ] = readOnSecond.answered;

  // 7. Two configurations of one tab. A link names the configuration, Onshape opens the tab in
  // it and then takes it out of the address, and only then is the Cadsense button pressed: the
  // sidebar must still be told the configuration, and the server must name that one's model.
  const defaultUrl = new URL(onshapeUrl);
  defaultUrl.searchParams.delete("configuration");
  const configuredUrl = new URL(defaultUrl);
  configuredUrl.searchParams.set("configuration", values["onshape-configuration"]);
  const shownShell = inTab.locator("[data-embed-shell][data-embed-project]");
  /** Each read the Onshape tab made of a configuration's names, with when. */
  const namesReads: Array<{ readonly at: number; readonly url: string }> = [];
  tab.on("request", (request) => {
    if (request.url().includes("/configurationencodings/"))
      namesReads.push({ at: Date.now(), url: request.url() });
  });
  const line = inTab.locator("[data-embed-configuration]");
  /**
   * What the sidebar's header shows: its height and the app's top bar height, the "Opened in"
   * line (null with none), how many lines its title column has, whether they all sit inside the
   * header, and whether the line is cut with an ellipsis.
   */
  const headerShows = () =>
    inTab.locator("[data-embed-shell] > header").evaluate((header) => {
      const box = header.getBoundingClientRect();
      const shown = header.querySelector<HTMLElement>("[data-embed-configuration]");
      const column = shown?.parentElement;
      const rows = column ? [...column.children].map((row) => row.getBoundingClientRect()) : [];
      return {
        height: box.height,
        topbar: getComputedStyle(header).getPropertyValue("--workspace-topbar-height").trim(),
        width: box.width,
        line: shown?.textContent ?? null,
        rows: rows.length,
        fits: rows.every((row) => row.top >= box.top && row.bottom <= box.bottom),
        truncated: shown ? shown.scrollWidth > shown.clientWidth : false,
      };
    });
  /** Loads the Onshape tab at `url`, presses the Cadsense button, and reads what the sidebar is on. */
  const sidebarOn = async (url: URL, picture?: string) => {
    await tab.goto(url.href, { waitUntil: "domcontentloaded" });
    await tab.waitForFunction(() => document.title.includes(" | "), null, { timeout: 120_000 });
    const bareAddress = await tab
      .waitForFunction(() => !new URLSearchParams(location.search).has("configuration"), null, {
        timeout: 60_000,
      })
      .then(
        () => true,
        () => false,
      );
    await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
    await tab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
    await shownShell.waitFor({ timeout: 120_000 });
    if (picture) {
      // The import card settles on the signed-out download.
      await inTab
        .locator('[data-embed-import] [data-embed-failure="sign-in"]')
        .waitFor({ timeout: 300_000 })
        .catch(() => undefined);
      await tab
        .screenshot({ path: NodePath.join(out, picture), timeout: 60_000 })
        .catch(() => undefined);
    }
    return {
      project: (await shownShell.getAttribute("data-embed-project")) ?? "",
      source: (await shownShell.getAttribute("data-embed-onshape-tab")) ?? "",
      addressAtPress: tab.url(),
      bareAddress,
    };
  };
  const defaultFirst = await sidebarOn(defaultUrl, "configuration-default.png");
  const defaultHeader = await headerShows();
  const configuredFirst = await sidebarOn(configuredUrl, "configuration-other.png");
  // The header names the configuration the link opened the tab in, though Onshape has taken it
  // out of the address. Onshape's read gives the names it shows: this public document answers
  // a signed-out tab.
  const configuredHeader = await headerShows();
  const friendly = await line
    .filter({ hasText: "EffectiveLength = 30 in" })
    .waitFor({ timeout: 30_000 })
    .then(
      () => true,
      () => false,
    );
  // A while later, the address still bare: the line stays.
  await tab.waitForTimeout(5_000);
  const configuredLater = { header: await headerShows(), address: tab.url() };
  // Each again, after a new load of the page.
  const defaultAgain = await sidebarOn(defaultUrl);
  const readsBeforeAgain = namesReads.length;
  const configuredAgain = await sidebarOn(configuredUrl);
  await line
    .filter({ hasText: "= 30 in" })
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  // And after the sidebar is closed and opened on the page as it is.
  // The close is sent as a DOM event, not a pointer click. Headless Chromium gave a pointer click
  // on the sidebar's frame, just after a load of the page, to the frame's element in the Onshape
  // page: the click never reached the app, and the sidebar stayed open. This check is of the
  // model after a reopen, whatever closed the sidebar.
  await inTab.getByRole("button", { name: "Close Cadsense" }).dispatchEvent("click");
  await tab.locator("#cadsense-poc-panel:not([data-open])").waitFor({ timeout: 10_000 });
  await tab.locator("#cadsense-poc-button").click();
  await tab.locator("#cadsense-poc-panel[data-open]").waitFor({ timeout: 10_000 });
  await shownShell.waitFor({ timeout: 60_000 });
  const configuredReopened = (await shownShell.getAttribute("data-embed-project")) ?? "";
  const elementId = parseOnshapeTabUrl(defaultUrl.href)?.elementId;
  const tabModels = (await shell(second)).projects.flatMap((project) =>
    project.onshapeSource?.documentId === documentId &&
    project.onshapeSource.elementId === elementId
      ? [{ id: project.id, configuration: project.onshapeSource.configuration }]
      : [],
  );
  seen.configurations = {
    configuration: values["onshape-configuration"],
    defaultFirst,
    configuredFirst,
    defaultAgain,
    configuredAgain,
    configuredReopened,
    tabModels,
  };
  checks["Onshape had taken the configuration out of the address when the button was pressed"] =
    configuredFirst.bareAddress &&
    configuredAgain.bareAddress &&
    onshapeSourceKey(configuredFirst.addressAtPress) === onshapeSourceKey(defaultUrl.href);
  checks["the sidebar is on the configuration each link opened the tab in"] =
    defaultFirst.source === (onshapeSourceKey(defaultUrl.href) ?? "") &&
    configuredFirst.source === (onshapeSourceKey(configuredUrl.href) ?? "") &&
    defaultFirst.source !== configuredFirst.source;
  checks["two configurations of one Onshape tab show two different models"] =
    defaultFirst.project.length > 0 &&
    configuredFirst.project.length > 0 &&
    defaultFirst.project !== configuredFirst.project;
  checks["each configuration's model is the same after the page is loaded again"] =
    defaultAgain.project === defaultFirst.project &&
    configuredAgain.project === configuredFirst.project;
  checks["and after the sidebar is closed and opened"] =
    configuredReopened === configuredFirst.project;
  checks["the server holds one model for each configuration of the tab, and no more"] =
    tabModels.length === 2 &&
    tabModels.some((model) => model.id === defaultFirst.project && model.configuration === "") &&
    tabModels.some(
      (model) =>
        model.id === configuredFirst.project &&
        model.configuration === values["onshape-configuration"],
    );

  // The header's "Opened in" line. Onshape's names for this document's configuration, from a
  // signed-out tab: "EffectiveLength = 30 in". The address's own text, when the read is refused
  // or never answers: "EffectiveLength = 0.762 meter".
  const readsAfterAgain = namesReads.slice(readsBeforeAgain);
  const reopenedLine = await line.textContent().catch(() => null);
  const fitsTopbar = (shown: Awaited<ReturnType<typeof headerShows>>) =>
    shown.topbar === "52px" && shown.height === 52 && shown.fits;
  checks["a tab opened with no configuration has no Opened in line, and the 52 px header"] =
    defaultHeader.line === null && fitsTopbar(defaultHeader);
  checks["a configured tab's header shows Opened in with the configuration, in 52 px"] =
    configuredHeader.line !== null &&
    /^Opened in EffectiveLength = (?:0\.762 meter|30 in)$/.test(configuredHeader.line) &&
    fitsTopbar(configuredHeader);
  checks["Onshape's read gave the names it shows: Opened in EffectiveLength = 30 in"] = friendly;
  checks["the line stays after Onshape took the configuration out of the address"] =
    configuredFirst.bareAddress &&
    !new URL(configuredLater.address).searchParams.has("configuration") &&
    configuredLater.header.line === "Opened in EffectiveLength = 30 in";
  checks["one load of a configured tab reads its names once, also after a close and reopen"] =
    readsAfterAgain.length === 1 && reopenedLine === "Opened in EffectiveLength = 30 in";

  // A stand-in Onshape refuses the read, then never answers it: the header shows the address's
  // text at once, and keeps it, with no error.
  // One function, so `unroute` takes away the very route `route` set.
  const isNamesRead = (url: URL) => url.pathname.includes("/configurationencodings/");
  const standIn = async (answer: "refuse" | "hang") => {
    const held: Route[] = [];
    await tab.route(isNamesRead, (route) =>
      answer === "refuse"
        ? route.fulfill({ status: 403, body: '{"message":"Forbidden","status":403}' })
        : void held.push(route),
    );
    await sidebarOn(configuredUrl);
    const atOnce = await headerShows();
    // Past the page's 10 second limit on the read.
    await tab.waitForTimeout(answer === "hang" ? 12_000 : 3_000);
    const later = await headerShows();
    // The import card below has its own signed-out failure. The header has none.
    const errors = await inTab
      .locator("[data-embed-shell] > header")
      .getByText(/error|fail|could not|couldn't/i)
      .count();
    await tab.unroute(isNamesRead);
    for (const route of held) await route.abort().catch(() => undefined);
    return { atOnce, later, errors };
  };
  const refusedRead = await standIn("refuse");
  const hung = await standIn("hang");
  const decoded = "Opened in EffectiveLength = 0.762 meter";
  checks["a refused read leaves the address's text, with no error"] =
    refusedRead.atOnce.line === decoded &&
    refusedRead.later.line === decoded &&
    refusedRead.errors === 0;
  checks["a read that never answers does not hold the header, and leaves the address's text"] =
    hung.atOnce.line === decoded && hung.later.line === decoded && hung.errors === 0;

  // The header at the mock's 420 px, with a thread open: three lines. One parameter, then four.
  const fourUrl = new URL(defaultUrl);
  fourUrl.searchParams.set(
    "configuration",
    "EffectiveLength=0.508+meter;List_SuhRK5LkLKyMck=Default;Bore_Adder=0.0002032+meter;Tube_OD=0.0508+meter",
  );
  const headerAt420 = async (url: URL, threadTitle: string, picture: string) => {
    await sidebarOn(url);
    await tab.evaluate(() =>
      document.documentElement.style.setProperty("--cadsense-panel-width", "420px"),
    );
    const projectId = (await shownShell.getAttribute("data-embed-project")) ?? "";
    const threadId = `attach-e2e-header-${Date.now()}`;
    const made = await fetch(new URL("api/orchestration/dispatch", second.httpUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${second.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "thread.create",
        commandId: `${threadId}-command`,
        threadId,
        projectId,
        title: threadTitle,
        modelSelection: { instanceId: "claude", model: "claude-haiku" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      }),
    });
    await inTab.locator('[data-embed-tab="threads"]').click();
    await inTab.locator(`[data-testid="thread-title-${threadId}"]`).click({ timeout: 60_000 });
    await inTab.locator("[data-embed-thread-menu]").waitFor({ timeout: 60_000 });
    // Onshape's names, when its read answers: its lengths are in inches, the address's in meters.
    await line
      .filter({ hasNotText: "meter" })
      .waitFor({ timeout: 30_000 })
      .catch(() => undefined);
    const header = inTab.locator("[data-embed-shell] > header");
    await header.screenshot({ path: NodePath.join(out, picture) });
    const shown = await headerShows();
    await line.hover();
    const tip = inTab.locator('[data-slot="tooltip-popup"]');
    const tipText = await tip
      .waitFor({ timeout: 5_000 })
      .then(() => tip.textContent())
      .catch(() => null);
    await tab
      .locator("#cadsense-poc-panel")
      .screenshot({ path: NodePath.join(out, picture.replace(".png", "-hover.png")) })
      .catch(() => undefined);
    await inTab.locator("[data-embed-shell] > header").hover({ position: { x: 4, y: 4 } });
    return { made: made.status, shown, tipText };
  };
  const one = await headerAt420(
    configuredUrl,
    "Roller clearance review",
    "header-one-parameter.png",
  );
  const four = await headerAt420(fourUrl, "Roller clearance review", "header-four-parameters.png");
  seen.configurationLine = {
    defaultHeader,
    configuredHeader,
    friendly,
    configuredLater,
    namesReads,
    readsAfterAgain,
    reopenedLine,
    refused: refusedRead,
    hung,
    one,
    four,
  };
  checks["at 420 px the header holds the name, Opened in and the thread in 52 px"] =
    one.made === 200 &&
    four.made === 200 &&
    // The sidebar's 420 px less its 1 px left border, as the mock's 420 px frame.
    one.shown.width === 419 &&
    one.shown.line === "Opened in EffectiveLength = 30 in" &&
    [one.shown, four.shown].every((shown) => shown.rows === 3 && fitsTopbar(shown));
  checks["four parameters are one line, cut with an ellipsis, and whole on hover"] =
    four.shown.truncated &&
    four.shown.line ===
      "Opened in EffectiveLength = 20 in, Hex Material = 7075, Bore Adder = 0.008 in, Tube OD = 2 in" &&
    four.tipText === four.shown.line;
  const hostsAtEnd = hostProcesses();
  seen.hostProcesses = { atStart: hostsAtStart, afterKill: hostsAfterKill, atEnd: hostsAtEnd };
  // One host from the start until this run killed it, and its replacement from then on.
  checks[
    "by the end the host that replaced the killed one still runs, and has started no process"
  ] =
    hostsAtStart.hosts[0] === oldHost &&
    hostsAtEnd.hosts.length === 1 &&
    hostsAtEnd.hosts[0] === hostsAfterKill.hosts[0] &&
    hostsAtEnd.started.length === 0;
  // The host gave the new server its relay: the log has no failed registration.
  const afterRestart = NodeFS.readFileSync(hostLog, "utf8");
  checks["the host attached to both servers without a refused relay registration"] =
    afterRestart.includes(`server ready at ${first.httpUrl}`) &&
    afterRestart.includes(`server ready at ${second.httpUrl}`) &&
    !afterRestart.includes("did not take this browser's relay");
  checks["the extension's pages had no script errors"] = pageErrors.length === 0;
  seen.pageErrors = pageErrors;
  // Through all of it, the card and the new server included, the extension's own page asked the
  // server nothing. It learned of the server from the host, and of its loss from the app.
  const byExtensionPage = serverRequests.filter((request) => request.byExtensionPage);
  seen.requests = {
    toServers: serverRequests.length,
    byExtensionPage: byExtensionPage.map(({ path }) => path),
  };
  checks["the extension's own page sent no request to a server, from start to end"] =
    serverRequests.length > 0 && byExtensionPage.length === 0;
  // The desktop's token never reached the browser: not in what the hosts sent it, and not in any
  // request of its pages, the extension's and the Onshape tab. Only the stand-in's own plain
  // tabs, which are the desktop app's window, use it.
  const wire = NodeFS.existsSync(wireLog) ? NodeFS.readFileSync(wireLog, "utf8") : "";
  const backendAnswers = wire.split("\n").filter((line) => line.includes('"type":"backend"'));
  const leaks = [...desktopTokens].flatMap((token) => [
    ...(wire.includes(token) ? ["the hosts' messages"] : []),
    ...browserRequests
      .filter((request) => request.includes(token))
      .map((request) => request.slice(0, 200)),
  ]);
  seen.desktopToken = {
    tokens: desktopTokens.size,
    backendAnswers: backendAnswers.length,
    requestsChecked: browserRequests.length,
    leaks,
  };
  checks["no desktop token reached the browser, on the native port or in a page's request"] =
    backendAnswers.length > 0 && browserRequests.length > 0 && leaks.length === 0;

  // 8. The extension and the desktop of different releases (the handshake). Each case is a
  // browser of its own, with its host registered as said, on the desktop that runs now.
  const extensionVersion = readExtensionVersion();
  /**
   * A browser whose host starts as `host` says, on a page at `url`, and what that page shows.
   * `requests` is each request the browser sent, with its headers and body.
   */
  const withHost = async (host: HostLaunch, url: string, picture: string) => {
    const other = await launchWithExtension(host);
    const requests: string[] = [];
    other.on("request", (request) =>
      requests.push(
        `${request.url()} ${JSON.stringify(request.headers())} ${request.postData() ?? ""}`,
      ),
    );
    try {
      const page = other.pages()[0] ?? (await other.newPage());
      await page.goto(url);
      const shown = await settled(page);
      await page.screenshot({ path: NodePath.join(out, picture) });
      return {
        other,
        page,
        requests,
        shown,
        link: await page.locator("#status .card a").allInnerTexts(),
        framed: await page.locator("#app").getAttribute("src"),
      };
    } catch (cause) {
      await other.close().catch(() => undefined);
      throw cause;
    }
  };

  // A host from before the handshake (`host-without-handshake.ts`). It says no hello, and
  // answers the page's ask with the desktop's own token. The background must drop that answer
  // and show the desktop's card, with no timer, and the token must reach no page: not the
  // page's document, not a request, not the extension's storage.
  const legacyHost = await withHost(
    { runtimeFile, e2eScript: hostWithoutHandshake },
    toolbarUrl,
    "version-old-host.png",
  );
  const legacyToken = second.token;
  const legacyDocument = await legacyHost.page.content();
  const legacyWorker = legacyHost.other.serviceWorkers()[0];
  const legacyStorage = legacyWorker
    ? await legacyWorker.evaluate(async () =>
        JSON.stringify([
          await chrome.storage.local.get(null),
          await chrome.storage.session.get(null),
        ]),
      )
    : "";
  const legacyLeaks = [
    ...(legacyDocument.includes(legacyToken) ? ["the page's document"] : []),
    ...(legacyStorage.includes(legacyToken) ? ["the extension's storage"] : []),
    ...legacyHost.requests
      .filter((request) => request.includes(legacyToken))
      .map((request) => request.slice(0, 200)),
  ];
  await legacyHost.other.close();
  seen.hostWithoutHandshake = {
    shown: legacyHost.shown,
    link: legacyHost.link,
    framed: legacyHost.framed,
    storageRead: legacyWorker !== undefined,
    leaks: legacyLeaks,
  };
  checks["the token a host from before the handshake answered with reaches no page"] =
    legacyWorker !== undefined && legacyLeaks.length === 0;
  checks["a host from before the handshake ends on the card that says to update the desktop"] =
    legacyHost.shown.reason === "desktop_too_old" &&
    legacyHost.shown.title === "Cadsense desktop needs an update" &&
    legacyHost.shown.line ===
      `This extension needs Cadsense desktop ${extensionVersion} or later. Update it, then try again.` &&
    legacyHost.link.includes("Get Cadsense desktop") &&
    legacyHost.shown.buttons.includes("Try again") &&
    legacyHost.framed === null;

  // A desktop that needs a newer extension than this one.
  const newerDesktop = await withHost(
    {
      runtimeFile,
      e2eHostHello: JSON.stringify({
        oldestPeerProtocol: 2,
        minPeerVersion: "9.9.9",
        version: "9.9.9",
      }),
    },
    toolbarUrl,
    "version-extension-too-old.png",
  );
  await newerDesktop.other.close();
  seen.extensionTooOld = { shown: newerDesktop.shown, framed: newerDesktop.framed };
  checks["an extension too old for the desktop ends on the card that says to update it"] =
    newerDesktop.shown.reason === "extension_too_old" &&
    newerDesktop.shown.title === "The Cadsense extension needs an update" &&
    newerDesktop.shown.line ===
      `Cadsense desktop 9.9.9 needs extension 9.9.9 or later. This browser has ${extensionVersion}. Update it on your browser's extensions page, then try again.` &&
    newerDesktop.framed === null;

  // A desktop older than the extension that still works: one that cannot tie a call to a user.
  // The sidebar runs, and says to update the desktop until that is dismissed for its version.
  const olderDesktop = await withHost(
    {
      runtimeFile,
      e2eHostHello: JSON.stringify({
        capabilities: ["onshape-cancel", "page-credential"],
        version: "0.0.9",
      }),
    },
    `${toolbarUrl}?embed=sidebar`,
    "version-desktop-older.png",
  );
  try {
    const row = olderDesktop.page.frameLocator("#app").locator("[data-embed-desktop-update]");
    await row.waitFor({ timeout: 120_000 });
    const text = await row.innerText();
    const href = await row.getByRole("link", { name: "Get update" }).getAttribute("href");
    await olderDesktop.page.screenshot({
      path: NodePath.join(out, "version-desktop-older-row.png"),
    });
    await row.getByRole("button", { name: "Dismiss" }).click();
    const dismissed = await row.waitFor({ state: "detached", timeout: 10_000 }).then(
      () => true,
      () => false,
    );
    await olderDesktop.page.reload();
    await olderDesktop.page
      .frameLocator("#app")
      .locator("[data-embed-shell]")
      .waitFor({ timeout: 120_000 });
    const afterReload = await row.count();
    seen.desktopOlder = { shown: olderDesktop.shown, text, href, dismissed, afterReload };
    checks["a desktop older than the extension still runs the sidebar, which says to update it"] =
      olderDesktop.shown.state === "ready" &&
      text.includes("Update Cadsense desktop for every feature.") &&
      href === "https://cadsense.johari-dev.com/download";
    checks["dismissing that row keeps it away for that desktop version"] =
      dismissed && afterReload === 0;
  } finally {
    await olderDesktop.other.close().catch(() => undefined);
  }
} catch (cause) {
  checks["the run finished"] = false;
  console.error(cause);
  for (const [index, open] of (browser?.pages() ?? []).entries())
    await open
      .screenshot({ path: NodePath.join(out, `failed-${index}.png`), timeout: 30_000 })
      .catch(() => {});
} finally {
  await browser?.close().catch(() => undefined);
  await desktop?.close().catch(() => undefined);
  NodeFS.rmSync(modelDir, { recursive: true, force: true });
}

await turnSyncInSidebar(onshapeUrl);
await hostUpgrade(onshapeUrl);
report();
