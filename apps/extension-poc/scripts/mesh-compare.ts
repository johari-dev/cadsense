/**
 * PROTOTYPE. Takes close-up pictures of named parts of an Onshape model, so two ways of reading
 * its geometry can be compared by eye.
 *
 *   node scripts/mesh-compare.ts --url <tab url> --home <dir> --name session \
 *     --part "92L #25 Chain" --part "NEO Vortex Brushless Motor"
 *   node scripts/mesh-compare.ts ... --name api-key --metered
 *
 * It opens the model with `cadsense mcp` in `--home`, which is kept, so a second run does not
 * download again. For each part it isolates the first occurrence with that exact name, frames it
 * in the isometric view, and saves two pictures to `.cadsense/mesh-compare/`: the whole part, and
 * the same view at `--zoom` times the size (default 4). `--metered` reads the model the way an API
 * key does. Without it the model is read the way the browser session reads it. `--checks` also
 * saves every finding of the automatic checks to `checks-<name>.json`.
 *
 * Like `open-bench.ts`, it reaches Onshape through a host that a browser already started.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeUtil from "node:util";

import { relaySocket } from "./relay-socket.ts";

const packageDir = NodePath.resolve(import.meta.dirname, "..");
const outDir = NodePath.join(packageDir, ".cadsense", "mesh-compare");

const { values } = NodeUtil.parseArgs({
  options: {
    url: { type: "string" },
    home: { type: "string" },
    name: { type: "string" },
    part: { type: "string", multiple: true, default: [] },
    zoom: { type: "string", default: "4" },
    metered: { type: "boolean", default: false },
    checks: { type: "boolean", default: false },
  },
});
if (!values.url || !values.home || !values.name || (values.part.length === 0 && !values.checks))
  throw new Error(
    "Usage: mesh-compare.ts --url <url> --home <dir> --name <label> [--part <name>…] [--checks]",
  );

const child = NodeChildProcess.spawn(
  process.execPath,
  [
    NodePath.resolve(packageDir, "../server/src/bin.ts"),
    "mcp",
    "--base-dir",
    NodePath.resolve(values.home),
  ],
  {
    env: {
      ...process.env,
      CADSENSE_ONSHAPE_CALLS: values.metered ? "metered" : "unmetered",
      ONSHAPE_ACCESS_KEY: "browser-session",
      ONSHAPE_SECRET_KEY: "browser-session",
      CADSENSE_ONSHAPE_SESSION_SOCKET: await relaySocket(),
      CADSENSE_TELEMETRY_ENABLED: "false",
    },
    stdio: ["pipe", "pipe", "ignore"],
  },
);

interface Answer {
  readonly result?: { readonly isError?: boolean; readonly structuredContent?: unknown };
  readonly error?: unknown;
}
const waiting = new Map<number, (answer: Answer) => void>();
NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
  const message = JSON.parse(line) as Answer & { readonly id?: number };
  if (typeof message.id === "number") waiting.get(message.id)?.(message);
});
let nextId = 1;
const request = (method: string, params: unknown) =>
  new Promise<Answer>((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

/** The view's revision, which every view tool takes and most answers move on. */
let revision = 0;
/** Calls one Cadsense tool and returns its answer as JSON text. Fails on a tool error. */
async function tool(name: string, input: Record<string, unknown>) {
  const answer = await request("tools/call", { name, arguments: input });
  const text = JSON.stringify(answer.result?.structuredContent ?? answer.error ?? null);
  if (answer.error !== undefined || answer.result?.isError)
    throw new Error(`${name} failed: ${text.slice(0, 400)}`);
  const moved = /"revision":(\d+)/.exec(text);
  if (moved) revision = Number(moved[1]);
  return text;
}
const field = (text: string, name: string) =>
  new RegExp(`"${name}":"([^"]+)"`).exec(text)?.[1] ?? null;

await request("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "mesh-compare", version: "0" },
});
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

let opened = "";
// `cad_open` answers "importing" after 45 seconds while the download keeps running.
for (let attempt = 0; attempt < 20 && !opened.includes('"status":"ready"'); attempt++)
  opened = await tool("cad_open", { url: values.url });
const snapshotId = field(opened, "snapshotId");
if (!snapshotId) throw new Error(`cad_open gave no snapshot: ${opened.slice(0, 300)}`);

NodeFS.mkdirSync(outDir, { recursive: true });
const slug = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .slice(0, 40);

for (const part of values.part) {
  const found = JSON.parse(
    await tool("cad_find_parts", {
      snapshotId,
      expectedRevision: revision,
      nameQuery: part,
      kind: "part",
      limit: 50,
    }),
  ) as Record<string, unknown>;
  const entries = Object.values(found).find(Array.isArray) as
    | ReadonlyArray<{ readonly occurrenceId: string; readonly name: string }>
    | undefined;
  // An occurrence is named after its part, with an instance number such as " <2>".
  const occurrence =
    entries?.find((entry) => entry.name.replace(/\s*<\d+>$/, "") === part) ?? entries?.[0];
  if (!occurrence) {
    console.log(`${part}: not found`);
    continue;
  }
  const occurrenceIds = [occurrence.occurrenceId];
  await tool("cad_update_view", {
    expectedRevision: revision,
    operations: [
      { type: "isolate", occurrenceIds },
      { type: "camera-preset", preset: "isometric" },
      { type: "fit", occurrenceIds },
    ],
  });
  const whole = await tool("cad_capture", { expectedRevision: revision });
  const save = (capture: string, suffix: string) => {
    const path = field(capture, "path");
    if (!path) throw new Error(`cad_capture gave no picture: ${capture.slice(0, 300)}`);
    const target = NodePath.join(outDir, `${slug(part)}-${values.name}${suffix}.png`);
    NodeFS.copyFileSync(path, target);
    return target;
  };
  console.log(`${part} (${occurrence.name}): ${save(whole, "")}`);
  const pose = (JSON.parse(whole) as { readonly cameraPose: { readonly zoom: number } }).cameraPose;
  await tool("cad_update_view", {
    expectedRevision: revision,
    operations: [{ type: "camera-pose", pose: { ...pose, zoom: pose.zoom * Number(values.zoom) } }],
  });
  save(await tool("cad_capture", { expectedRevision: revision }), "-zoom");
  await tool("cad_update_view", {
    expectedRevision: revision,
    operations: [{ type: "reset-visibility" }],
  });
}

if (values.checks) {
  // Every page of the automatic checks, so two scenes can be compared finding by finding.
  const findings: unknown[] = [];
  let summary: unknown = null;
  let drafts: unknown = null;
  let cursor: string | null = null;
  do {
    const page = JSON.parse(
      await tool("cad_checks", {
        expectedRevision: revision,
        limit: 100,
        ...(cursor === null ? {} : { cursor }),
      }),
    ) as {
      readonly findings: ReadonlyArray<unknown>;
      readonly nextCursor: string | null;
      readonly summary: unknown;
      readonly drafts: unknown;
    };
    findings.push(...page.findings);
    summary ??= page.summary;
    drafts ??= page.drafts;
    cursor = page.nextCursor;
  } while (cursor !== null);
  const target = NodePath.join(outDir, `checks-${values.name}.json`);
  NodeFS.writeFileSync(target, JSON.stringify({ summary, drafts, findings }, null, 1));
  console.log(`${findings.length} findings: ${target}`);
}

child.stdin.end();
