/**
 * PROTOTYPE. End-to-end run of the sidebar's sync before a message (`TurnSyncGate` in apps/web)
 * when the sync succeeds, with no Onshape and no Claude account, so it can run in CI. It proves
 * that after Yes the agent's turn reads the CAD as Onshape has it now, that the sidebar asks
 * again at every change, and that No leaves the model as it was.
 *
 *   node scripts/e2e-turn-sync.ts [--out <dir>]
 *
 * Run `pnpm build` here and `pnpm --filter @cadsense/web build` first, and have the `claude` CLI
 * on the PATH. It is never signed in.
 *
 * Real: the server (`stand-in-desktop.ts` starts it as the desktop does), the web app, the
 * extension in Chromium, its native host and relay, the server's Onshape sync through them, and
 * Claude Code with the server's CAD tools. Stand-ins:
 *
 * - Onshape (`onshape-fixture.ts`): the browser's https://cad.onshape.com answers from a fixture
 *   document signed in as a fixture user. `change()` makes a new revision with a longer part.
 * - Anthropic's Messages API (`agentGateway` in `stand-in-agent.ts`). Claude Code is pointed at it. For each turn
 *   it asks for the `cad_context` tool, keeps the tool's result, and ends the turn. So what the
 *   agent was given is exactly what the server's CAD tool answered inside the turn.
 *
 * The journey, on one sidebar and one model:
 *
 * 1. The sidebar opens on the fixture tab and downloads the model at revision 1.
 * 2. Onshape changes (revision 2). A message asks "Do you want to sync the CAD?". Yes syncs
 *    through the browser, the message sends after the sync, and the agent's `cad_context` names
 *    the snapshot of revision 2.
 * 3. Onshape changes (revision 3). The next message asks again: a Yes covers its own sync
 *    only. Yes syncs, and the agent reads revision 3.
 * 4. Onshape changes (revision 4). The message asks again. No sends it with nothing synced,
 *    and the agent reads revision 3.
 *
 * Keeps under --out (default `.cadsense/e2e-turn-sync/<timestamp>`): a screenshot at each step,
 * `gateway.ndjson` (each request Claude Code made, and each CAD tool result), `summary.json`
 * (each check, the revisions and snapshots seen), and `base/` with the server's log, the host's
 * log and the database. Exits non-zero when a check fails.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import type { BrowserContext, Page } from "playwright-core";

import { launchWithExtension } from "./chromium.ts";
import { onshapeFixture } from "./onshape-fixture.ts";
import { agentEnvironment, agentGateway } from "./stand-in-agent.ts";
import { baseAt, type Desktop, startDesktop } from "./stand-in-desktop.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const { values } = NodeUtil.parseArgs({ options: { out: { type: "string" } } });
const out = NodePath.resolve(
  values.out ??
    NodePath.join(
      packageDir,
      ".cadsense",
      "e2e-turn-sync",
      new Date().toISOString().replaceAll(":", "-"),
    ),
);
NodeFS.mkdirSync(out, { recursive: true });
const base = baseAt(NodePath.join(out, "base"));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Polls `read` until it gives a value, for at most `limitMs`. Gives that value, or null. */
async function poll<T>(
  read: () => T | null | undefined | Promise<T | null | undefined>,
  limitMs: number,
) {
  for (let waited = 0; waited <= limitMs; waited += 200) {
    const value = await read();
    if (value !== null && value !== undefined) return value;
    await sleep(200);
  }
  return null;
}

/** The text each message of this run starts with, so the gateway knows a turn's own request. */
const MARK = "TURN-SYNC-E2E";

// --- The journey -------------------------------------------------------------------------------

const checks: Record<string, boolean> = {};
const seen: Record<string, unknown> = { out };
const onshape = onshapeFixture();
const gateway = await agentGateway(NodePath.join(out, "gateway.ndjson"), MARK);
let desktop: Desktop | null = null;
let browser: BrowserContext | null = null;

/** What the server's shell says of a model's CAD: only what this run reads. */
const Shell = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      onshapeSource: Schema.optional(Schema.Struct({ documentId: Schema.String })),
      cad: Schema.optional(
        Schema.Struct({
          roots: Schema.Array(
            Schema.Struct({
              current: Schema.NullOr(
                Schema.Struct({ snapshotId: Schema.String, microversionId: Schema.String }),
              ),
              syncedAt: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        }),
      ),
    }),
  ),
});
const decodeShell = Schema.decodeUnknownSync(Shell);

/**
 * The model's current snapshot for the document, as the server holds it: its id, the Onshape
 * revision it was made from, and when it was synced. Null before the first.
 */
const currentSnapshot = async (server: Desktop, documentId: string) => {
  const response = await fetch(new URL("api/orchestration/shell", server.httpUrl), {
    headers: { authorization: `Bearer ${server.token}` },
  });
  const root = decodeShell(await response.json())
    .projects.find((project) => project.onshapeSource?.documentId === documentId)
    ?.cad?.roots.at(0);
  return root?.current ? { ...root.current, syncedAt: root.syncedAt ?? "" } : null;
};

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(out, name), timeout: 60_000 }).catch(() => undefined);

try {
  desktop = await startDesktop(base, undefined, agentEnvironment(out, gateway.url));
  browser = await launchWithExtension({ runtimeFile: base.runtimeFile });
  await onshape.install(browser);
  const tab = browser.pages()[0] ?? (await browser.newPage());
  await tab.setViewportSize({ width: 1440, height: 900 });
  await tab.goto(onshape.tabUrl, { waitUntil: "domcontentloaded" });
  await tab.locator("#cadsense-poc-button").click({ timeout: 120_000 });
  await tab.locator("#cadsense-poc-panel[data-ready]").waitFor({ timeout: 120_000 });
  const sidebar = tab.frameLocator("#cadsense-poc-panel iframe").frameLocator("#app");
  const composer = sidebar.locator(
    '[data-embed-shell]:not(:has([data-embed-import])) [data-chat-composer-surface="true"]',
  );
  await composer.waitFor({ timeout: 300_000 });
  await shot(tab, "1-downloaded.png");
  const server = desktop;
  const downloaded = await currentSnapshot(server, onshape.documentId);
  checks["1. the sidebar downloads the model through the browser, at Onshape's revision"] =
    downloaded?.microversionId === onshape.microversion();

  const drawer = (state: string) => sidebar.locator(`[data-turn-sync="${state}"]`);
  /** Types `text` into the emptied composer and presses Enter. */
  const send = async (text: string) => {
    const editor = composer.locator('[contenteditable="true"]');
    await editor.click({ timeout: 60_000 });
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    await editor.pressSequentially(text);
    await editor.press("Enter");
  };
  /**
   * One message after Onshape changed, answered with `answer` when the sidebar asks. Gives what
   * the step saw.
   */
  const afterChange = async (name: string, answer: "Yes" | "No") => {
    const before = await currentSnapshot(server, onshape.documentId);
    const revision = onshape.change();
    const text = `${MARK} ${name}: is the roller long enough now?`;
    await send(text);
    const asked = await drawer("asking")
      .waitFor({ timeout: 60_000 })
      .then(
        () => true,
        () => false,
      );
    await shot(tab, `${name}-asking.png`);
    const heldWhileAsking = !gateway.results.some((read) => read.message.includes(text));
    if (asked) await drawer("asking").getByRole("button", { name: answer }).click();
    const read = await poll(
      () => gateway.results.find((entry) => entry.message.includes(text)),
      180_000,
    );
    await sleep(500);
    await shot(tab, `${name}-sent.png`);
    const after = await currentSnapshot(server, onshape.documentId);
    const step = { revision, before, after, asked, heldWhileAsking, read };
    seen[name] = step;
    /** The agent's `cad_context` named `snapshot`, and no other of this run. */
    const agentReads = (snapshot: typeof after, other: typeof after) =>
      read !== null &&
      snapshot !== null &&
      read.result.includes(snapshot.snapshotId) &&
      (other === null ||
        other.snapshotId === snapshot.snapshotId ||
        !read.result.includes(other.snapshotId));
    return {
      ...step,
      /** The sync made a new snapshot at Onshape's new revision, before the turn read the CAD. */
      synced:
        after !== null &&
        after.microversionId === revision &&
        after.snapshotId !== before?.snapshotId &&
        read !== null &&
        Date.parse(after.syncedAt) <= read.at,
      /** Nothing synced: the model is the snapshot from before the change. */
      unchanged: after !== null && after.snapshotId === before?.snapshotId,
      /** The agent's `cad_context` named the snapshot after the step, and not the one before. */
      agentRead: agentReads(after, before),
      /** The agent's `cad_context` named the snapshot from before the change. */
      agentReadBefore: agentReads(before, null),
    };
  };

  const yes = await afterChange("2-yes", "Yes");
  checks['2. after Onshape changed, a message asks "Do you want to sync the CAD?" and waits'] =
    yes.asked && yes.heldWhileAsking;
  checks["2. Yes syncs Onshape's new revision before the message goes"] = yes.synced;
  checks["2. the agent's turn reads the synced CAD"] = yes.agentRead;

  const again = await afterChange("3-asks-again", "Yes");
  checks["3. after a Yes, the next change asks again and the message waits"] =
    again.asked && again.heldWhileAsking;
  checks["3. Yes syncs Onshape's new revision before the message goes"] = again.synced;
  checks["3. the agent's turn reads the synced CAD"] = again.agentRead;

  const no = await afterChange("4-no", "No");
  checks["4. the next change asks again, and No sends the message with nothing synced"] =
    no.asked && no.heldWhileAsking && no.unchanged && no.read !== null;
  checks["4. the agent's turn reads the CAD as it was last synced"] = no.agentReadBefore;
  seen.unanswered = onshape.unanswered;
  checks["the Onshape fixture answered every call the run made"] = onshape.unanswered.length === 0;
} catch (cause) {
  checks["the journey finished"] = false;
  console.error(cause);
  for (const [index, open] of (browser?.pages() ?? []).entries())
    await open
      .screenshot({ path: NodePath.join(out, `failed-${index}.png`), timeout: 30_000 })
      .catch(() => undefined);
} finally {
  await browser?.close().catch(() => undefined);
  await desktop?.close().catch(() => undefined);
  await gateway.close();
}

NodeFS.writeFileSync(
  NodePath.join(out, "summary.json"),
  JSON.stringify({ checks, ...seen }, null, 2),
);
for (const [check, passed] of Object.entries(checks)) console.log(passed ? "pass" : "FAIL", check);
console.log(out);
process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
