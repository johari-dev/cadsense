// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * Measures what a long streaming reply costs the page per token, and checks that what it shows
 * matches the same reply rendered fresh.
 *
 * Uses the same seeded chat and gateway as chat-streaming-e2e.ts (see chat-streaming-fixture.ts).
 * The gateway streams a ~7.5 KB reply of about 60 markdown blocks (paragraphs with inline code and
 * file links, lists, code fences, a table, headings, a quote, and a closing `<details>`) in
 * deltas of 7 to 13 characters, one every 10 ms.
 * The reply goes out in SEGMENTS equal parts. After each part the script waits until the reply
 * stops changing, then reads Chromium's main-thread counters over CDP (Performance.getMetrics).
 *
 *   node apps/server/scripts/chat-streaming-perf-e2e.ts --out .cadsense/e2e/chat-streaming-perf-$(date +%s)
 *
 * `claude` must be on PATH. No tokens are spent, as in chat-streaming-e2e.ts.
 *
 * Evidence under --out: summary.json, whose "per-token cost" check carries the table: for each
 * part, deltas sent, reply commits (batches of DOM changes in the reply), the reply's length when
 * it ended, ms spent inside react-markdown (from a CPU
 * profile of that part), and script, layout and style ms, in total, per delta and per commit. NN-*.png after each step, gateway-requests.log and dev.log.
 *
 * Checks:
 *   - the first code block and the first paragraph keep their DOM nodes through the stream
 *   - the streamed reply's HTML matches the same reply rendered after a reload
 *   - the page logged no errors
 *   - per-token cost (always passes, it records the numbers)
 */
import * as NodeChildProcess from "node:child_process";

import { parseE2eArgs, runE2e, waitFor } from "./e2e-harness.ts";
import {
  chatStreamingPaths,
  openSeededChat,
  seedChat,
  sendPrompt,
  serverEnv,
  startGateway,
  THREAD_TITLE,
} from "./chat-streaming-fixture.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const paths = chatStreamingPaths(out);
const SEGMENTS = 8;

/** One section of the reply: a heading, prose with file links and inline code, a list, code. */
const section = (n: number) =>
  [
    `### Step ${n}: hole pattern ${n}`,
    "",
    `The plate for step ${n} keeps the hole at \`holeDiameter = ${4 + n / 10}\` and the edge ` +
      `distance at twice the diameter. The model is [case.step](${paths.stepPath}), and the ` +
      `older copy in [archive](${paths.olderStepPath}) still has the ${n - 1} mm offset. Check ` +
      "`notes/tasks.md` before cutting, and keep **the deburr pass** after drilling.",
    "",
    `- Drill ${n} holes on the bolt circle`,
    `- Chamfer each one by 0.${n} mm`,
    `- Measure the pitch with the *calipers*, not the ruler`,
    "",
    n % 2 === 0
      ? [
          "```ts",
          `export const step${n} = {`,
          `  holes: ${n},`,
          `  diameter: ${4 + n / 10},`,
          `  pitch: ${10 + n},`,
          "};",
          "```",
        ].join("\n")
      : `1. Clamp the plate\n2. Spot drill\n3. Drill to depth ${n * 2} mm`,
    "",
    `That finishes step ${n}. The next step reuses the same fixture, so leave it clamped.`,
  ].join("\n");

const REPLY = [
  "Here is the full plan for the bracket, step by step.",
  "",
  "| Step | Holes | Pitch |",
  "| --- | --- | --- |",
  ...Array.from({ length: 8 }, (_, i) => `| ${i + 1} | ${i + 1} | ${11 + i} mm |`),
  "",
  ...Array.from({ length: 8 }, (_, i) => section(i + 1)).flatMap((text) => [text, ""]),
  // Blocks that only render right if they stay together, or that end the split.
  "Before you start:",
  "",
  "- Loose item with a second paragraph",
  "",
  "  that continues the same item.",
  "",
  "- And a `Promise<void>` that is not HTML, next to `/[^a-z]/`, which is not a footnote.",
  "",
  "1. First pass",
  "",
  "2. Second pass, still the same list",
  "",
  "> Measure twice.",
  "> Cut once.",
  "",
  "<details><summary>Why this order</summary>",
  "",
  "Drilling first keeps the burrs on one side.",
  "",
  "</details>",
  "",
  "That is the whole plan. Streaming finished.",
].join("\n");
const PARTS = Array.from({ length: SEGMENTS }, (_, i) =>
  REPLY.slice(
    Math.floor((REPLY.length * i) / SEGMENTS),
    Math.floor((REPLY.length * (i + 1)) / SEGMENTS),
  ),
);

/** Deltas of 7 to 13 characters, the sizes cycling so the run is repeatable. */
const mediumPieces = (text: string) => {
  const sizes = [9, 13, 7, 11];
  const pieces: string[] = [];
  for (let at = 0, turn = 0; at < text.length; turn++) {
    const size = sizes[turn % sizes.length] ?? 10;
    pieces.push(text.slice(at, at + size));
    at += size;
  }
  return pieces;
};

/** Chromium's cumulative main-thread counters, in seconds. */
const METRICS = [
  "ScriptDuration",
  "LayoutDuration",
  "RecalcStyleDuration",
  "TaskDuration",
] as const;
type Metrics = Record<(typeof METRICS)[number], number>;

/**
 * The reply's HTML with what differs between two renders of the same markdown taken out:
 * whitespace between tags and React's generated ids.
 */
const normalizeHtml = (html: string) =>
  html
    .replace(/>\s+</g, "><")
    .replace(/(id|for|aria-controls|aria-labelledby|aria-describedby)="[^"]*"/g, '$1=""')
    .trim();

interface CpuProfile {
  readonly nodes: ReadonlyArray<{
    readonly id: number;
    readonly callFrame: { readonly url: string };
    readonly children?: ReadonlyArray<number>;
  }>;
  readonly samples?: ReadonlyArray<number>;
  readonly timeDeltas?: ReadonlyArray<number>;
}

/**
 * Milliseconds the profile spent inside react-markdown: every sample whose stack has a frame from
 * Vite's prebundled react-markdown module. That covers parsing, the remark and rehype plugins it
 * runs, and building React elements from the tree, but not rendering those elements.
 */
const markdownMs = (profile: CpuProfile) => {
  const parent = new Map<number, number>();
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parent.set(child, node.id);
  const isMarkdown = new Map(
    profile.nodes.map((node) => [node.id, node.callFrame.url.includes("/deps/react-markdown.js")]),
  );
  const under = new Map<number, boolean>();
  const insideMarkdown = (id: number): boolean => {
    const known = under.get(id);
    if (known !== undefined) return known;
    const up = parent.get(id);
    const value = isMarkdown.get(id) === true || (up !== undefined && insideMarkdown(up));
    under.set(id, value);
    return value;
  };
  let micros = 0;
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  // A sample's time is the gap to the next one.
  for (let at = 0; at < samples.length; at++) {
    const sample = samples[at];
    if (sample !== undefined && insideMarkdown(sample)) micros += deltas[at + 1] ?? 0;
  }
  return micros / 1000;
};

await runE2e(out, async (run) => {
  if (NodeChildProcess.spawnSync("claude", ["--version"]).status !== 0)
    throw new Error("`claude` is not on PATH. This run needs Claude Code to carry the reply.");
  await seedChat(paths);
  const gateway = await startGateway(paths, PARTS, mediumPieces);
  run.defer(gateway.close);
  const app = await run.startDevApp({ home: paths.home, env: serverEnv(paths, gateway.url) });
  const browser = await run.launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  run.defer(() => context.close());
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
  });
  const step = run.screenshotSteps(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const readMetrics = async (): Promise<Metrics> => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const value = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
    return Object.fromEntries(METRICS.map((name) => [name, value(name)])) as Metrics;
  };
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 });

  const reply = page.locator('[data-message-role="assistant"] .chat-markdown').last();
  const replyLength = () =>
    reply
      .count()
      .then((count) => (count === 0 ? 0 : reply.evaluate((element) => element.innerHTML.length)));
  /** Waits until the reply's HTML has not changed for two reads in a row, 500 ms apart. */
  const waitForSettled = async () => {
    let last = -1;
    await waitFor(
      "the reply to stop changing",
      async () => {
        const size = await replyLength();
        const settled = size === last && size > 0;
        last = size;
        return settled ? true : undefined;
      },
      60_000,
    );
  };

  await step("opened-chat", (page) => openSeededChat(page, app.url));
  await step("turn-started", sendPrompt);
  // Counts the batches of DOM changes inside assistant replies: about one per React commit, so
  // per-commit numbers below hold even when the page falls behind and one commit takes several
  // deltas.
  await page.evaluate(`(() => {
    window.__replyCommits = 0;
    new MutationObserver((records) => {
      if (records.some((record) => record.target instanceof Node &&
          (record.target instanceof Element ? record.target : record.target.parentElement)
            ?.closest('[data-message-role="assistant"] .chat-markdown')))
        window.__replyCommits += 1;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);
  const commitCount = () => page.evaluate("window.__replyCommits") as Promise<number>;

  const rows: Array<Record<string, number>> = [];
  let before = await readMetrics();
  let deltasBefore = 0;
  let commitsBefore = 0;
  for (let index = 0; index < SEGMENTS; index++) {
    await step(`part-${index + 1}-streamed`, async (page) => {
      await cdp.send("Profiler.start");
      await gateway.streamPart(index);
      if (index === SEGMENTS - 1) {
        await reply.getByText("Streaming finished.").waitFor({ timeout: 60_000 });
      }
      await waitForSettled();
      const after = await readMetrics();
      const { profile } = await cdp.send("Profiler.stop");
      const parseMs = markdownMs(profile);
      const deltas = gateway.deltasSent() - deltasBefore;
      const commitsNow = await commitCount();
      const commits = commitsNow - commitsBefore;
      const ms = (name: (typeof METRICS)[number]) => (after[name] - before[name]) * 1000;
      const row = {
        part: index + 1,
        deltas,
        commits,
        replyChars: Math.floor((REPLY.length * (index + 1)) / SEGMENTS),
        markdownMs: Math.round(parseMs),
        scriptMs: Math.round(ms("ScriptDuration")),
        layoutMs: Math.round(ms("LayoutDuration")),
        styleMs: Math.round(ms("RecalcStyleDuration")),
        taskMs: Math.round(ms("TaskDuration")),
        markdownMsPerDelta: Number((parseMs / deltas).toFixed(2)),
        markdownMsPerCommit: Number((parseMs / commits).toFixed(2)),
        scriptMsPerDelta: Number((ms("ScriptDuration") / deltas).toFixed(2)),
        scriptMsPerCommit: Number((ms("ScriptDuration") / commits).toFixed(2)),
        taskMsPerDelta: Number((ms("TaskDuration") / deltas).toFixed(2)),
      };
      rows.push(row);
      // Part 3 is the first to end after a code block.
      if (index === 2) {
        await page.evaluate(`window.__perfMarks = {
          code: document.querySelectorAll('[data-message-role="assistant"] .chat-markdown')[0]
            ?.querySelector(".chat-markdown-codeblock pre code") ?? null,
          paragraph: document.querySelectorAll('[data-message-role="assistant"] .chat-markdown')[0]
            ?.querySelector("p") ?? null,
        }`);
      }
      before = after;
      deltasBefore = gateway.deltasSent();
      commitsBefore = commitsNow;
      return row;
    });
  }

  gateway.finish();
  await page.getByRole("button", { name: "Stop generation" }).waitFor({
    state: "detached",
    timeout: 120_000,
  });
  await page.waitForTimeout(1_000);
  const kept = (await page.evaluate(`(() => {
    const reply = [...document.querySelectorAll('[data-message-role="assistant"] .chat-markdown')].at(-1);
    const marks = window.__perfMarks ?? {};
    return {
      code: Boolean(marks.code?.isConnected) && marks.code === reply.querySelector(".chat-markdown-codeblock pre code"),
      paragraph: Boolean(marks.paragraph?.isConnected) && marks.paragraph === reply.querySelector("p"),
    };
  })()`)) as { code: boolean; paragraph: boolean };
  run.check(
    "the first code block and the first paragraph keep their DOM nodes through the stream",
    kept.code && kept.paragraph,
    kept,
  );

  const streamedHtml = normalizeHtml(await reply.evaluate((element) => element.innerHTML));
  await step("reloaded", async (page) => {
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText(THREAD_TITLE, { exact: true }).first().click({ timeout: 30_000 });
    await reply.getByText("Streaming finished.").waitFor({ timeout: 30_000 });
  });
  const freshHtml = normalizeHtml(await reply.evaluate((element) => element.innerHTML));
  const firstDiff = [...streamedHtml].findIndex((char, at) => char !== freshHtml[at]);
  run.check(
    "the streamed reply's HTML matches the same reply rendered after a reload",
    streamedHtml === freshHtml,
    {
      streamedLength: streamedHtml.length,
      freshLength: freshHtml.length,
      firstDiffAt: firstDiff,
      streamedAround: streamedHtml.slice(Math.max(0, firstDiff - 200), firstDiff + 200),
      freshAround: freshHtml.slice(Math.max(0, firstDiff - 200), firstDiff + 200),
    },
  );

  run.check("the page logged no errors", pageErrors.length === 0, { pageErrors });

  const total = (key: string) => rows.reduce((sum, row) => sum + (row[key] ?? 0), 0);
  const deltas = total("deltas");
  const commits = total("commits");
  run.check("per-token cost", true, {
    replyChars: REPLY.length,
    deltas,
    commits,
    markdownMs: total("markdownMs"),
    scriptMs: total("scriptMs"),
    taskMs: total("taskMs"),
    markdownMsPerDelta: Number((total("markdownMs") / deltas).toFixed(2)),
    markdownMsPerCommit: Number((total("markdownMs") / commits).toFixed(2)),
    scriptMsPerDelta: Number((total("scriptMs") / deltas).toFixed(2)),
    taskMsPerDelta: Number((total("taskMs") / deltas).toFixed(2)),
    lastPartMarkdownMsPerDelta: rows.at(-1)?.markdownMsPerDelta,
    lastPartMarkdownMsPerCommit: rows.at(-1)?.markdownMsPerCommit,
    lastPartScriptMsPerDelta: rows.at(-1)?.scriptMsPerDelta,
    byPart: rows,
  });
});
