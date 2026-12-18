// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that a reply streaming into an open chat keeps what it already rendered. A
 * streamed token must not rebuild the message: a code block and a table keep their DOM nodes, and
 * a `<details>` the reader opened stays open.
 *
 * Seeds one empty chat, starts the dev server and web app on it, and sends a message from headless
 * Chromium. Claude Code answers from a gateway this script runs (ANTHROPIC_BASE_URL in a brand-new
 * Claude config directory), which streams a fixed markdown reply a few characters at a time and
 * stops where the script tells it to. So every delta takes the app's real path, from the CLI
 * through the server into the page, and the script acts on a half-streamed message.
 *
 *   node apps/server/scripts/chat-streaming-e2e.ts --out .cadsense/e2e/chat-streaming-$(date +%s)
 *
 * `claude` must be on PATH. It is never signed in and never reaches Anthropic: every CLAUDE_*,
 * ANTHROPIC_*, CODEX_* and OPENAI_* variable is removed, and the only endpoint it is given is the
 * gateway. No tokens are spent.
 *
 * The server runs with a fake `xdg-open` first on PATH and the WSL variables removed, as in
 * file-chip-reveal-e2e.ts, because the run left-clicks a file chip. Nothing opens on the desktop.
 *
 * Checks, in the order they run:
 *   - the first part of the reply renders while the turn is still running
 *   - after more tokens, and again after the reply ends, the code block and the table are the
 *     same DOM nodes, and the `<details>` opened mid-stream is still open
 *   - the stream created few DOM elements compared with what the finished message holds
 *   - the whole reply arrived
 *   - copying the first code block puts its code on the clipboard and marks only that block
 *   - copying the table as Markdown puts its rows on the clipboard
 *   - a file chip that lived through the stream still reveals its own file
 *   - in the file preview, ticking a task list box changes that task's line in the file
 *   - the page logged no errors
 *
 * Evidence under --out: NN-*.png after each step, gateway-requests.log, launches.log, dev.log,
 * and summary.json. The "few DOM elements" check carries the counts: elements added and removed
 * inside the reply over the stream, the elements in the finished reply, and the deltas sent.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type { Page } from "playwright-core";

import { parseE2eArgs, poll, runE2e, waitFor } from "./e2e-harness.ts";
import {
  chatStreamingPaths,
  openSeededChat,
  seedChat,
  sendPrompt,
  serverEnv,
  startGateway,
} from "./chat-streaming-fixture.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const paths = chatStreamingPaths(out);
const { stepPath, olderStepPath, tasksPath, launchLog } = paths;

const CODE = "export const holeDiameter = 4.5;\nexport const plateThickness = 3;\n";

/**
 * The reply, in the three parts the gateway streams. The script acts between parts, while the
 * turn is still running. Part 1 ends inside the `<details>` body, after its summary is complete.
 */
const REPLY_PARTS = [
  [
    "Here is the plan for the bracket.",
    "",
    "```ts",
    CODE.trimEnd(),
    "```",
    "",
    "| Part | Qty |",
    "| --- | --- |",
    "| Plate | 1 |",
    "| Screw | 4 |",
    "",
    `The model is [case.step](${stepPath}) and the list is in \`notes/tasks.md\`.`,
    "",
    "- [ ] Drill the holes",
    "- [x] Anodize",
    "",
    "<details><summary>Why 4.5 mm</summary>",
    "",
    "The clearance hole",
  ].join("\n"),
  [
    " for an M4 screw is 4.5 mm in the normal fit class.",
    "",
    "</details>",
    "",
    "Run the check before cutting:",
    "",
    "```sh",
    "pnpm test",
    "```",
    "",
    `An older copy is [case.step](${olderStepPath}).`,
  ].join("\n"),
  ["", "", "That is the whole plan. Streaming finished."].join("\n"),
] as const;
/**
 * Text on screen once a part has rendered. Part 1 ends inside the closed `<details>`, which
 * shows only its summary until the script opens it.
 */
const PART_SHOWN = ["Why 4.5 mm", "An older copy is", "Streaming finished."] as const;

const launches = () =>
  NodeFS.existsSync(launchLog)
    ? NodeFS.readFileSync(launchLog, "utf8").split("\n").filter(Boolean)
    : [];

/** What the page reports about the streamed reply. `same*` compare against the marked nodes. */
interface ReplyState {
  readonly sameCodeBlock: boolean;
  readonly sameCode: boolean;
  readonly sameTable: boolean;
  readonly sameFirstParagraph: boolean;
  readonly sameChip: boolean;
  readonly detailsOpen: string | null;
  /** Elements in the reply now. */
  readonly elements: number;
  /** Elements added to and removed from the reply since the probe was installed. */
  readonly added: number;
  readonly removed: number;
}

/** What the finished reply shows, read back from the page. */
interface RenderedReply {
  readonly text: string;
  readonly codeBlocks: ReadonlyArray<string>;
  readonly tableRows: ReadonlyArray<ReadonlyArray<string>>;
  readonly chips: ReadonlyArray<{ readonly label: string; readonly href: string | null }>;
  readonly taskBoxes: ReadonlyArray<boolean>;
}

/**
 * The page's half of the checks, installed as `window.__chatStreaming` before the reply exists.
 * From then on it counts elements added to and removed from assistant replies, wherever the
 * reply's row ends up in the document.
 *
 *   mark()      remembers the reply's code block, table, first paragraph and file chip as they are
 *   read()      a ReplyState: whether those are still the same connected nodes, and the counts
 *   rendered()  a RenderedReply
 */
const PROBE = `(() => {
  const replySelector = '[data-message-role="assistant"] .chat-markdown';
  const tracked = {
    codeBlock: ".chat-markdown-codeblock",
    code: ".chat-markdown-codeblock pre code",
    table: "table",
    firstParagraph: "p",
    chip: "a.chat-markdown-file-link",
  };
  const counts = { added: 0, removed: 0 };
  let marks = {};
  const reply = () => {
    const found = [...document.querySelectorAll(replySelector)].at(-1);
    if (!found) throw new Error("No assistant reply on the page");
    return found;
  };
  const size = (node, insideReply) => {
    if (!(node instanceof Element)) return 0;
    if (insideReply) return 1 + node.querySelectorAll("*").length;
    const replies = node.matches(replySelector) ? [node] : [...node.querySelectorAll(replySelector)];
    return replies.reduce((sum, root) => sum + 1 + root.querySelectorAll("*").length, 0);
  };
  new MutationObserver((records) => {
    for (const record of records) {
      const insideReply = record.target instanceof Element && record.target.closest(replySelector) !== null;
      for (const node of record.addedNodes) counts.added += size(node, insideReply);
      // A removed node no longer has the row above it, so only removals inside a reply count.
      if (insideReply) for (const node of record.removedNodes) counts.removed += size(node, true);
    }
  }).observe(document.body, { childList: true, subtree: true });
  const same = (name) => {
    const marked = marks[name];
    return Boolean(marked) && marked.isConnected && marked === reply().querySelector(tracked[name]);
  };
  const texts = (root, selector) => [...root.querySelectorAll(selector)].map((node) => node.textContent ?? "");
  window.__chatStreaming = {
    mark: () => {
      marks = Object.fromEntries(
        Object.entries(tracked).map(([name, selector]) => [name, reply().querySelector(selector)]),
      );
    },
    read: () => ({
      sameCodeBlock: same("codeBlock"),
      sameCode: same("code"),
      sameTable: same("table"),
      sameFirstParagraph: same("firstParagraph"),
      sameChip: same("chip"),
      detailsOpen:
        reply().querySelector("[data-markdown-details]")?.getAttribute("data-markdown-details-open") ?? null,
      elements: reply().querySelectorAll("*").length,
      added: counts.added,
      removed: counts.removed,
    }),
    rendered: () => ({
      text: reply().textContent ?? "",
      codeBlocks: texts(reply(), ".chat-markdown-codeblock pre code"),
      tableRows: [...reply().querySelectorAll("table tr")].map((row) => texts(row, "th,td")),
      chips: [...reply().querySelectorAll("a.chat-markdown-file-link")].map((chip) => ({
        label: chip.textContent ?? "",
        href: chip.getAttribute("href"),
      })),
      taskBoxes: [...reply().querySelectorAll('li input[type="checkbox"]')].map((box) => box.checked),
    }),
  };
})()`;

const readReply = (page: Page) =>
  page.evaluate("window.__chatStreaming.read()") as Promise<ReplyState>;

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the reply.");
  await seedChat(paths);
  const gateway = await startGateway(paths, REPLY_PARTS);
  run.defer(gateway.close);
  const app = await run.startDevApp({ home: paths.home, env: serverEnv(paths, gateway.url) });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  run.defer(() => context.close());
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(app.url).origin,
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
  });
  const step = run.screenshotSteps(page);

  const reply = page.locator('[data-message-role="assistant"] .chat-markdown').last();
  const stop = page.getByRole("button", { name: "Stop generation" });
  const clipboard = () => page.evaluate("navigator.clipboard.readText()") as Promise<string>;
  /** Waits for a part's last visible text, then until the reply has stopped changing. */
  const waitForPart = async (index: number) => {
    await reply
      .getByText(PART_SHOWN[index] ?? "")
      .first()
      .waitFor({ timeout: 60_000 });
    let last = -1;
    await waitFor(
      "the reply to stop changing",
      async () => {
        const size = await reply.evaluate((element) => element.innerHTML.length);
        const settled = size === last;
        last = size;
        return settled ? true : undefined;
      },
      30_000,
    );
  };

  await step("opened-chat", async (page) => {
    await openSeededChat(page, app.url);
    await page.evaluate(PROBE);
  });

  await step("turn-started", sendPrompt);

  await step("part-1-streamed", async () => {
    await gateway.streamPart(0);
    await waitForPart(0);
    await reply.locator(".chat-markdown-codeblock").first().waitFor();
    await reply.locator("table").first().waitFor();
  });
  const turnRunningAfterPart1 = await stop.isVisible();
  run.check(
    "the first part of the reply renders while the turn is still running",
    turnRunningAfterPart1,
    { turnRunningAfterPart1, deltasSent: gateway.deltasSent() },
  );

  await step("details-opened-mid-stream", async (page) => {
    await page.evaluate("window.__chatStreaming.mark()");
    await reply.locator("[data-markdown-details-summary]").click();
    await reply.locator('[data-markdown-details-open="true"]').waitFor({ timeout: 5_000 });
    // The end of part 1, inside the body that just opened.
    await reply.getByText("The clearance hole").waitFor({ timeout: 5_000 });
    return readReply(page);
  });

  /** The three things a streamed token must leave alone, checked at one point in the reply. */
  const checkKept = async (when: string) => {
    const state = await readReply(page);
    const detail = { ...state };
    const sameCode = state.sameCodeBlock && state.sameCode;
    run.check(`${when}, the code block is the same DOM node`, sameCode, detail);
    run.check(`${when}, the table is the same DOM node`, state.sameTable, detail);
    const stillOpen = state.detailsOpen === "true";
    run.check(`${when}, the details opened mid-stream is still open`, stillOpen, detail);
    return state;
  };

  await step("part-2-streamed", async () => {
    await gateway.streamPart(1);
    await waitForPart(1);
  });
  const turnRunningAfterPart2 = await stop.isVisible();
  await checkKept("after more tokens");

  await step("reply-finished", async () => {
    await gateway.streamPart(2);
    await waitForPart(2);
    gateway.finish();
    await stop.waitFor({ state: "detached", timeout: 120_000 });
    // Let anything the end of the turn re-renders settle before the nodes are compared.
    await page.waitForTimeout(1_000);
  });
  const finished = await checkKept("after the reply ends");
  const deltasSent = gateway.deltasSent();
  run.check(
    "the stream added fewer DOM elements than three times what the finished reply holds",
    finished.added < finished.elements * 3,
    {
      elementsAddedOverStream: finished.added,
      elementsRemovedOverStream: finished.removed,
      elementsInFinishedReply: finished.elements,
      deltasSent,
      turnRunningAfterPart2,
    },
  );

  // Read with the details open either way, so this check is about the text alone.
  if ((await reply.locator('[data-markdown-details-open="true"]').count()) === 0)
    await reply.locator("[data-markdown-details-summary]").click();
  await reply.getByText("in the normal fit class.").waitFor({ timeout: 5_000 });
  const rendered = (await page.evaluate("window.__chatStreaming.rendered()")) as RenderedReply;
  run.check(
    "the whole reply arrived",
    rendered.text.includes("Here is the plan for the bracket.") &&
      rendered.text.includes("for an M4 screw is 4.5 mm in the normal fit class.") &&
      rendered.text.includes("That is the whole plan. Streaming finished.") &&
      rendered.codeBlocks.length === 2 &&
      rendered.codeBlocks[0] === CODE &&
      rendered.codeBlocks[1] === "pnpm test\n" &&
      JSON.stringify(rendered.tableRows) ===
        JSON.stringify([
          ["Part", "Qty"],
          ["Plate", "1"],
          ["Screw", "4"],
        ]) &&
      JSON.stringify(rendered.taskBoxes) === JSON.stringify([false, true]) &&
      rendered.chips.length === 3,
    { ...rendered },
  );

  let copiedCode = "";
  let copyLabels: Array<string | null> = [];
  await step("code-copied", async (page) => {
    await reply.locator(".chat-markdown-codeblock").first().getByRole("button").first().click();
    // "Copied" lasts 1.2 s, so every block's label is read in the frame one first says it.
    const labels = await page.waitForFunction(
      `(() => {
        const labels = [...document.querySelectorAll('[data-message-role="assistant"] .chat-markdown-codeblock')]
          .map((block) => block.querySelector("button")?.getAttribute("aria-label") ?? null);
        return labels.includes("Copied") ? labels : null;
      })()`,
      undefined,
      { timeout: 5_000 },
    );
    copyLabels = (await labels.jsonValue()) as Array<string | null>;
    copiedCode = await clipboard();
    return { copiedCode, copyLabels };
  });
  run.check(
    "copying the first code block copies its code and marks only that block as copied",
    copiedCode === CODE && JSON.stringify(copyLabels) === JSON.stringify(["Copied", "Copy code"]),
    { copiedCode, expected: CODE, copyLabels },
  );

  let copiedTable = "";
  await step("table-copied", async (page) => {
    await reply.getByRole("button", { name: "Copy table" }).click();
    await page.getByRole("menuitem", { name: "Copy as Markdown" }).click();
    copiedTable =
      (await poll(
        async () => {
          const text = await clipboard();
          return text.includes("Plate") ? text : undefined;
        },
        5_000,
        100,
      )) ?? (await clipboard());
    return { copiedTable };
  });
  run.check(
    "copying the table as Markdown copies its rows",
    ["| Part | Qty |", "| Plate | 1 |", "| Screw | 4 |"].every((row) => copiedTable.includes(row)),
    { copiedTable },
  );

  // The chip that was on screen from part 1. The second case.step link in part 2 changed its
  // label, so it has re-rendered since without being rebuilt.
  let launched: string | undefined;
  await step("chip-clicked", async (page) => {
    const before = launches().length;
    await reply.locator("a.chat-markdown-file-link").first().click({ timeout: 10_000 });
    launched = await poll(() => launches()[before], 10_000, 200);
    await page.waitForTimeout(500);
    return { launched, chips: rendered.chips };
  });
  run.check("the file chip from the first part still reveals its own file", launched === stepPath, {
    launched,
    expected: stepPath,
    chips: rendered.chips,
  });

  // Task list boxes in a chat reply are read-only. The file preview is where ticking one edits
  // the file, through the same list item renderer.
  const taskBoxes = page.locator('input[name="markdown-task"]');
  await step("tasks-file-opened", async (page) => {
    await reply
      .locator("a.chat-markdown-file-link", { hasText: "tasks.md" })
      .click({ button: "right" });
    await page.getByText("Open in file preview", { exact: true }).click();
    // The preview opens on the file's source until this is switched on.
    const showRendered = page.getByRole("button", { name: "Show rendered markdown" });
    await showRendered.or(taskBoxes.first()).first().waitFor({ timeout: 30_000 });
    if (await showRendered.isVisible()) await showRendered.click();
    await taskBoxes.nth(2).waitFor({ timeout: 10_000 });
  });
  const tasksOnDisk = () => NodeFS.readFileSync(tasksPath, "utf8");
  for (const [index, from, to] of [
    [1, "- [ ] Deburr the edges", "- [x] Deburr the edges"],
    [0, "- [ ] Drill the holes", "- [x] Drill the holes"],
    [2, "- [x] Anodize", "- [ ] Anodize"],
  ] as const) {
    const expected = tasksOnDisk().replace(from, to);
    let saved: string | undefined;
    await step(`task-${index}-toggled`, async () => {
      await taskBoxes.nth(index).click();
      saved = await poll(() => (tasksOnDisk() === expected ? expected : undefined), 15_000, 200);
    });
    run.check(
      `ticking task box ${index + 1} changes only "${from}" in the file`,
      saved !== undefined,
      {
        expected,
        onDisk: tasksOnDisk(),
      },
    );
  }

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });
});
