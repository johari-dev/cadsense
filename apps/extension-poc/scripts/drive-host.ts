/**
 * PROTOTYPE. Runs one prompt through the real host without loading the extension again: this
 * script stands in for the extension's background. It starts `host/host.ts`, speaks native
 * messaging to it, and answers each Onshape call the host asks for by sending it to the session
 * socket of a host a browser already started.
 *
 *   node scripts/drive-host.ts --url <onshape tab url> --prompt "Open this model and stop."
 *   node scripts/drive-host.ts --file <CAD file path> --prompt "Review this."
 *
 * The host, Claude and `cadsense mcp` are the real ones, with an empty data directory. Use it to
 * test a host or server change against a signed-in session when reloading the extension in the
 * browser is not worth it. With `--url` it needs the same running host as `open-bench.ts`. With
 * `--file` it needs nothing else, so it also checks a host on a new machine, Windows included.
 *
 * It prints each host notice, tool use and agent message with the seconds since the prompt, and
 * at the end how many pictures, comments and streamed pieces of text the page would have shown.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Schema from "effect/Schema";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import {
  type ExtensionMessage,
  HostMessage,
  ONSHAPE_CHUNK_BYTES,
  type OnshapeRequest,
} from "../src/protocol.ts";
import { relaySocket } from "./relay-socket.ts";

/** Whether this runs on Windows, where sockets are named pipes and `where` finds programs. */
const onWindows = Effect.runSync(isHostWindows);

const { values } = NodeUtil.parseArgs({
  options: { url: { type: "string" }, file: { type: "string" }, prompt: { type: "string" } },
});
const usage = () => {
  throw new Error("Usage: drive-host.ts (--url <onshape tab url> | --file <path>) --prompt <text>");
};
const source: string = values.url ?? (values.file ? NodePath.resolve(values.file) : usage());
const prompt: string = values.prompt ?? usage();

// Only an Onshape tab needs a signed-in session to answer its calls.
const relay = values.url ? await relaySocket() : null;

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-drive-host-"));
const host = NodeChildProcess.spawn(
  process.execPath,
  [NodePath.resolve(import.meta.dirname, "../host/host.ts")],
  {
    env: {
      ...process.env,
      CADSENSE_POC_HOME: home,
      CADSENSE_POC_CLAUDE:
        process.env.CADSENSE_POC_CLAUDE ??
        NodeChildProcess.execFileSync(onWindows ? "where" : "which", ["claude"], {
          encoding: "utf8",
        }).split(/\r?\n/)[0],
    },
    stdio: ["pipe", "pipe", "inherit"],
  },
);

const toHost = (message: ExtensionMessage) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  host.stdin.write(Buffer.concat([header, body]));
};

/** Makes the host's Onshape call through the running host's session and sends back the answer. */
function relayCall(request: OnshapeRequest, socketPath: string) {
  const forward = NodeHttp.request(
    {
      socketPath,
      method: request.method,
      path: `/?url=${encodeURIComponent(request.url)}`,
      headers: { accept: request.accept },
    },
    (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("end", () => {
        const body = Buffer.concat(chunks);
        const header = (name: string) => {
          const value = answer.headers[name];
          return typeof value === "string" ? value : null;
        };
        toHost({
          type: "onshape_response",
          id: request.id,
          status: answer.statusCode === 502 ? 0 : (answer.statusCode ?? 0),
          contentType: header("content-type"),
          retryAfter: header("retry-after"),
        });
        if (answer.statusCode === 502) return;
        for (let start = 0; start === 0 || start < body.length; start += ONSHAPE_CHUNK_BYTES)
          toHost({
            type: "onshape_chunk",
            id: request.id,
            data: body.subarray(start, start + ONSHAPE_CHUNK_BYTES).toString("base64"),
            last: start + ONSHAPE_CHUNK_BYTES >= body.length,
          });
      });
    },
  );
  forward.end(request.body);
}

const decodeHostMessage = Schema.decodeUnknownSync(HostMessage);
let startedAt = performance.now();
let onshapeCalls = 0;
let pictures = 0;
/** Pieces of streamed text, and when the first one of the latest answer arrived. */
let deltas = 0;
let streaming = false;
let comments = 0;
const say = (text: string) =>
  console.log(`${((performance.now() - startedAt) / 1000).toFixed(1).padStart(6)} s  ${text}`);

function onHostMessage(message: HostMessage) {
  switch (message.type) {
    case "ready":
      startedAt = performance.now();
      say(`host ready, ${message.claudeVersion}`);
      return toHost({
        type: "prompt",
        text: prompt,
        source,
        title: "drive-host",
      });
    case "onshape_request":
      onshapeCalls++;
      if (!relay) throw new Error("A local file made an Onshape call.");
      return relayCall(message, relay);
    case "image_chunk":
      if (message.last) pictures++;
      return;
    case "comments":
      comments = message.comments.length;
      return say(`comments: ${message.comments.map((comment) => comment.title).join(" | ")}`);
    case "notice":
    case "error":
      return say(`${message.type}: ${message.message}`);
    case "agent": {
      const event = message.event;
      if (event.kind === "text_delta") {
        deltas++;
        if (!streaming) say("text streaming");
        streaming = true;
      } else if (event.kind === "tool_use") say(`tool ${event.name}`);
      else if (event.kind === "text") {
        streaming = false;
        say(`agent: ${event.text.slice(0, 300)}`);
      } else if (event.kind === "finished")
        say(`finished, ${event.turns} turns, $${event.costUsd?.toFixed(2) ?? "?"}`);
      else if (event.kind === "exited") {
        say(
          `${pictures} pictures, ${comments} comments, ${deltas} streamed text pieces, ${onshapeCalls} Onshape calls. Data kept in ${home}`,
        );
        host.stdin.end();
      }
      return;
    }
    default:
      return;
  }
}

let buffered: Buffer = Buffer.alloc(0);
host.stdout.on("data", (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const length = buffered.readUInt32LE(0);
    if (buffered.length < 4 + length) break;
    const body = buffered.subarray(4, 4 + length).toString("utf8");
    buffered = buffered.subarray(4 + length);
    onHostMessage(decodeHostMessage(JSON.parse(body)));
  }
});
host.on("close", (code) => process.exit(code ?? 0));
