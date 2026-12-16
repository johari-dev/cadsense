/**
 * PROTOTYPE. The native messaging host. Chrome starts it when an extension page calls
 * `chrome.runtime.connectNative`, and it lives as long as that port.
 *
 *   extension page  <- native messaging (stdin/stdout) ->  this host  -> spawns ->  claude -p
 *                                                              ^                        |
 *                                                              +-- local socket (MCP) <-+ mcp-relay.ts
 *
 * Each prompt runs `claude -p` with every built-in tool off and one MCP server, `cad`, which is
 * this process. What answers the tool calls depends on the prompt:
 *
 * - With a `source` (an Onshape tab URL or a CAD file path), the host passes the MCP traffic to a
 *   `cadsense mcp` child, the real Cadsense backend. It reads the answers on their way back and
 *   sends the page every picture the agent gets and every comment it publishes.
 *   With no Onshape API key, that child reads Onshape through the browser's signed-in session:
 *   its `OnshapeTransport` sends each Onshape call to this host's session relay
 *   (CADSENSE_ONSHAPE_SESSION_SOCKET), which passes it to the page and returns the page's answer.
 * - With no source, the host serves the viewer tools itself and the page runs them.
 *
 * stdout carries native messages only, so logs go to `host.log` in the data directory, a file only
 * this user can read.
 *
 * The launcher from `scripts/install-host.ts` sets these, because Chrome starts the host without
 * the user's shell environment:
 *
 *   CADSENSE_POC_CLAUDE                    path of the `claude` executable
 *   CADSENSE_POC_HOME                      data directory for `cadsense mcp`
 *   CADSENSE_POC_ONSHAPE_CREDENTIAL_FILE   optional JSON with `accessKeyId` and `secretKey`.
 *                                          With it, Onshape calls use the key, not the browser.
 *   CADSENSE_POC_ONSHAPE_ACQUIRE           optional, "step" to open Onshape tabs from one STEP
 *                                          export. Slower. See `stepAcquisition`.
 *
 * The local sockets are Unix sockets in a temporary folder, or named pipes on Windows, where the
 * host runs natively with the Windows `claude.exe`.
 *
 * `claude` normally signs in from its own stored login. Where it only signs in through
 * environment variables, `scripts/lend-claude-env.ts` serves them on a socket, and each run reads
 * them from it. See `borrowClaudeEnv` for what the host accepts from that socket.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import { isHostWindows } from "@cadsense/shared/hostProcess";
import * as Effect from "effect/Effect";

import { claudeRun } from "../src/models.ts";
import { type Backend, startBackend } from "./backend.ts";
import { writeFileAtomic } from "./files.ts";

import {
  claudeEnvSocketPath,
  ExtensionMessage,
  type HostMessage,
  IMAGE_CHUNK_LENGTH,
  HistoryEntry,
  type SceneDocument,
  type SceneRequest,
  ONSHAPE_API_PREFIX,
  ONSHAPE_TAB_URL,
  ONSHAPE_WORKSPACE_URL,
  type ToolResult,
  viewerTools,
} from "../src/protocol.ts";

/** Whether this runs on Windows, where sockets are named pipes and `where` finds programs. */
const onWindows = Effect.runSync(isHostWindows);

const VIEWER_SYSTEM_PROMPT = [
  "You are reviewing a CAD model that the user has open in a viewer in their browser.",
  "You can only see and change that viewer through the viewer tools. You have no other tools.",
  "Call viewer_parts to learn the parts, viewer_set_view to move the camera, highlight or hide parts, and viewer_capture to look at the result.",
  "Use viewer_comment to pin findings on parts.",
  "The user watches the same viewer while you work, so finish with it showing what you are talking about.",
  "Answer in a few plain sentences.",
].join(" ");

const REVIEW_SYSTEM_PROMPT = [
  "You review CAD for a user from a panel beside the model in their browser.",
  "Your only tools are the Cadsense tools. Call cad_open first with the CAD source named in the message, then follow the review guidance it returns.",
  "The panel shows the user every picture you take and every comment you publish, so report findings by publishing comments.",
  "Answer in a few plain sentences.",
].join(" ");

/** Added when Onshape is read through the browser, where Cadsense's key errors mean something else. */
const SESSION_SYSTEM_PROMPT =
  "Cadsense reads Onshape through the user's signed-in browser session, not an API key. If cad_open says the credentials or key were rejected, the user is not signed in to Onshape in this tab, or their account cannot open the document. Tell them that and stop.";

const claudePath = process.env.CADSENSE_POC_CLAUDE ?? "claude";
const cadsenseHome =
  process.env.CADSENSE_POC_HOME ?? NodePath.join(NodeOS.homedir(), ".cadsense-extension-poc");
const cadsenseBin = NodePath.resolve(import.meta.dirname, "../../server/src/bin.ts");
const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-poc-"));
/** A local socket for this host: a named pipe on Windows, which has no Unix sockets for Node. */
const localSocket = (name: string) =>
  onWindows
    ? `\\\\.\\pipe\\${NodePath.basename(workDir)}-${name}`
    : NodePath.join(workDir, `${name}.sock`);
const socketPath = localSocket("mcp");
const sessionSocketPath = localSocket("onshape-session");
const relayPath = NodePath.join(import.meta.dirname, "mcp-relay.ts");
// On Windows `claude.exe` signs in from its own login, so nothing lends it variables.
const claudeEnvSocket = onWindows ? null : claudeEnvSocketPath(NodeOS.tmpdir(), process.getuid?.());
// The log names files, sources and prompts, so it lives with the user's data and only they can
// read it. The mode on open covers a new file, and chmod one an older host left behind.
NodeFS.mkdirSync(cadsenseHome, { recursive: true, mode: 0o700 });
const logPath = NodePath.join(cadsenseHome, "host.log");
const logFile = NodeFS.createWriteStream(logPath, { flags: "a", mode: 0o600 });
logFile.on("open", () => NodeFS.chmod(logPath, 0o600, () => {}));
// A log that cannot be written, such as on a full disk, must not stop the host.
logFile.on("error", () => {});
const log = (line: string) => logFile.write(`${new Date().toISOString()} ${line}\n`);

const credentialFile = process.env.CADSENSE_POC_ONSHAPE_CREDENTIAL_FILE;
const onshapeKey =
  credentialFile && NodeFS.existsSync(credentialFile)
    ? Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({ accessKeyId: Schema.String, secretKey: Schema.String }),
        ),
      )(NodeFS.readFileSync(credentialFile, "utf8"))
    : null;

// A browser that has gone cannot be told anything. Standard input ending is what shuts the host down.
process.stdout.on("error", () => {});

/** Writes one native message: a 4-byte little-endian length, then UTF-8 JSON. */
const send = (message: HostMessage) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
  recordSent(message);
};

let nextImageId = 1;
/** Sends a base64 PNG in pieces under the 1 MB message limit. Returns the id that names it. */
const sendImage = (base64: string) => {
  const imageId = nextImageId++;
  if (runHistory) runImages.set(imageId, base64);
  for (let start = 0; start < base64.length; start += IMAGE_CHUNK_LENGTH)
    send({
      type: "image_chunk",
      imageId,
      data: base64.slice(start, start + IMAGE_CHUNK_LENGTH),
      last: start + IMAGE_CHUNK_LENGTH >= base64.length,
    });
  return imageId;
};

/** Which backend answers the MCP connection of the run in progress. */
let mode: "viewer" | "review" = "viewer";

// --- Viewer tools: MCP served here, answered by the page ---------------------------------------

const pendingCalls = new Map<number, (result: ToolResult) => void>();
let nextCallId = 1;
const callViewer = (name: string, input: unknown) =>
  new Promise<ToolResult>((resolve) => {
    const id = nextCallId++;
    pendingCalls.set(id, resolve);
    send({ type: "tool_call", id, name, input });
  });

const mcpTools = Object.entries(viewerTools).map(([name, tool]) => {
  const document = Schema.toJsonSchemaDocument(tool.input);
  return {
    name,
    description: tool.description,
    inputSchema: { ...document.schema, type: "object", $defs: document.definitions },
  };
});

const RpcId = Schema.Union([Schema.String, Schema.Number]);
const decodeRpc = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(RpcId),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
);

/** A minimal MCP server, newline-delimited JSON-RPC: initialize, tools/list, tools/call, ping. */
const serveViewerTools = (socket: NodeNet.Socket) => {
  const answer = (id: string | number, body: { result: unknown } | { error: unknown }) =>
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);
  NodeReadline.createInterface({ input: socket }).on("line", (line) => {
    const { id, method, params } = decodeRpc(line);
    if (id === undefined) return; // A notification, such as notifications/initialized.
    if (method === "initialize") {
      answer(id, {
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "viewer", version: "0.0.0" },
        },
      });
    } else if (method === "tools/list") {
      answer(id, { result: { tools: mcpTools } });
    } else if (method === "tools/call") {
      void callViewer(params?.name ?? "", params?.arguments ?? {}).then((result) =>
        answer(id, {
          result: {
            isError: result.isError,
            content: [
              { type: "text", text: result.text },
              ...(result.image
                ? [{ type: "image", mimeType: "image/png", data: result.image }]
                : []),
            ],
          },
        }),
      );
    } else if (method === "ping") {
      answer(id, { result: {} });
    } else {
      answer(id, { error: { code: -32601, message: `Unknown method ${method}` } });
    }
  });
};

// --- Onshape through the browser session --------------------------------------------------------

/** Onshape calls from `cadsense mcp` that the page has not answered yet. */
const onshapeCalls = new Map<number, NodeHttp.ServerResponse>();
/** Body bytes received so far for each of those calls, for the log. */
const onshapeBytes = new Map<number, number>();
/** What each Onshape call asked for, for the saved conversation. */
const onshapeRequests = new Map<number, { readonly method: string; readonly path: string }>();
let nextOnshapeCallId = 1;

/**
 * The session relay. Receives each Onshape call from the server's `OnshapeTransport` as
 * `<method> /?url=<Onshape URL>` (see `apps/server/src/onshape/OnshapeSessionRelay.ts`)
 * and sends it to the page. `onOnshapeAnswer` writes the page's answer back as the response.
 */
const sessionServer = NodeHttp.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://host").searchParams.get("url") ?? "";
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    if (!url.startsWith(ONSHAPE_API_PREFIX)) return response.writeHead(502).end();
    const id = nextOnshapeCallId++;
    const body = Buffer.concat(chunks).toString("utf8");
    onshapeCalls.set(id, response);
    onshapeRequests.set(id, { method: request.method ?? "GET", path: new URL(url).pathname });
    log(`onshape call ${id}: ${request.method} ${new URL(url).pathname}`);
    send({
      type: "onshape_request",
      id,
      method: request.method === "POST" || request.method === "DELETE" ? request.method : "GET",
      url,
      accept: request.headers.accept ?? "application/json",
      ...(body ? { body } : {}),
    });
  });
});

const onOnshapeAnswer = (
  message: Extract<ExtensionMessage, { type: "onshape_response" | "onshape_chunk" }>,
) => {
  const response = onshapeCalls.get(message.id);
  if (!response) return;
  if (message.type === "onshape_response") {
    log(`onshape call ${message.id} answered ${message.status}`);
    const asked = onshapeRequests.get(message.id);
    onshapeRequests.delete(message.id);
    if (asked && runHistory) runHistory.push({ kind: "onshape", ...asked, status: message.status });
    if (message.status === 0) {
      onshapeCalls.delete(message.id);
      return response.writeHead(502).end();
    }
    return response.writeHead(message.status, {
      ...(message.contentType ? { "content-type": message.contentType } : {}),
      ...(message.retryAfter ? { "retry-after": message.retryAfter } : {}),
    });
  }
  const bytes = Buffer.from(message.data, "base64");
  onshapeBytes.set(message.id, (onshapeBytes.get(message.id) ?? 0) + bytes.length);
  response.write(bytes);
  if (!message.last) return;
  log(`onshape call ${message.id} body: ${onshapeBytes.get(message.id)} bytes`);
  onshapeBytes.delete(message.id);
  onshapeCalls.delete(message.id);
  response.end();
};

// --- Cadsense review tools: MCP passed through to `cadsense mcp` --------------------------------

const decodeToolCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: RpcId,
      method: Schema.Literal("tools/call"),
      params: Schema.Struct({ name: Schema.String }),
    }),
  ),
);
const decodeToolAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: RpcId,
      result: Schema.Struct({
        isError: Schema.optionalKey(Schema.Boolean),
        content: Schema.Array(
          Schema.Struct({
            type: Schema.String,
            text: Schema.optionalKey(Schema.String),
            data: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    }),
  ),
);
const decodeOpened = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reviewId: Schema.String, reportPath: Schema.String })),
);
/** The fields of `comments.json` the panel shows. A whole-part target has no inspection image. */
const decodeReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        number: Schema.Number,
        title: Schema.String,
        body: Schema.String,
        severity: Schema.optionalKey(Schema.NullOr(Schema.String)),
        category: Schema.optionalKey(Schema.NullOr(Schema.String)),
        state: Schema.String,
        targets: Schema.Array(
          Schema.Struct({ label: Schema.String, inspectionId: Schema.optionalKey(Schema.String) }),
        ),
      }),
    ),
  ),
);

/** One review this host ran. Kept in a file so the list survives the host. */
const ReviewRecord = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  source: Schema.String,
  reportDirectory: Schema.String,
  updatedAt: Schema.String,
  /** The source's revision when this review opened it. See `sourceRevision`. */
  revision: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const ReviewRecords = Schema.fromJsonString(Schema.Array(ReviewRecord));
const decodeReviewRecords = Schema.decodeUnknownSync(ReviewRecords);
const encodeReviewRecords = Schema.encodeSync(ReviewRecords);
const reviewRecordsPath = NodePath.join(cadsenseHome, "extension-reviews.json");

/**
 * The real Cadsense server, started on the first `open_backend`, and again by a later one if it
 * has stopped. Its data lives in `app/` under the home directory, apart from the `cadsense mcp`
 * child's reviews, which still serve the sidebar.
 */
let backend: Promise<Backend> | null = null;
/** Newest first. */
let reviewRecords: ReadonlyArray<typeof ReviewRecord.Type> = NodeFS.existsSync(reviewRecordsPath)
  ? decodeReviewRecords(NodeFS.readFileSync(reviewRecordsPath, "utf8"))
  : [];
/** The title and source of the prompt in progress, which name the review its cad_open creates. */
let reviewing: {
  readonly title: string;
  readonly source: string;
  readonly revision: string | null;
} | null = null;

let cadsense: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
/** The Claude run currently connected to `cadsense`. One run at a time. */
let cadsenseClient: NodeNet.Socket | null = null;
/** Tool calls waiting for an answer, by JSON-RPC id. */
const cadsenseCalls = new Map<string | number, string>();
/** The review `cadsense mcp` has open and where it writes its report. Known once cad_open answers. */
let openReview: { readonly id: string; readonly directory: string } | null = null;

const readReport = (directory: string) => {
  const file = NodePath.join(directory, "comments.json");
  return NodeFS.existsSync(file) ? decodeReport(NodeFS.readFileSync(file, "utf8")) : [];
};

/** A review's comments, after sending the picture that verified each precise location. */
const commentsWithImages = (directory: string) =>
  readReport(directory).map((comment) => ({
    number: comment.number,
    title: comment.title,
    body: comment.body,
    severity: comment.severity ?? null,
    category: comment.category ?? null,
    state: comment.state,
    targets: comment.targets.map((target) => {
      const image = NodePath.join(directory, "images", `${target.inspectionId}.png`);
      return {
        label: target.label,
        imageId:
          target.inspectionId && NodeFS.existsSync(image)
            ? sendImage(NodeFS.readFileSync(image).toString("base64"))
            : null,
      };
    }),
  }));

const sendReviews = () =>
  send({
    type: "reviews",
    reviews: reviewRecords.map(({ id, title, source, reportDirectory, updatedAt }) => ({
      id,
      title,
      source,
      updatedAt,
      openComments: readReport(reportDirectory).filter((comment) => comment.state === "open")
        .length,
    })),
  });

/** Puts a review first in the saved list, adding it if it is new. */
const recordReview = (id: string, directory: string) => {
  const known = reviewRecords.find((record) => record.id === id);
  reviewRecords = [
    {
      id,
      title: reviewing?.title ?? known?.title ?? "Review",
      source: reviewing?.source ?? known?.source ?? "",
      reportDirectory: directory,
      updatedAt: new Date().toISOString(),
      revision: reviewing?.revision ?? known?.revision ?? null,
    },
    ...reviewRecords.filter((record) => record.id !== id),
  ];
  try {
    writeFileAtomic(reviewRecordsPath, encodeReviewRecords(reviewRecords));
  } catch (cause) {
    // The list still holds the review for this host. It is only missing after a restart.
    report("Could not save the list of reviews", cause);
  }
  sendReviews();
};

/** Reads one line from `cadsense mcp` on its way to Claude and shows the page what is in it. */
const mirrorToolAnswer = (line: string) => {
  const decoded = decodeToolAnswer(line);
  if (decoded._tag === "None") return;
  const { id, result } = decoded.value;
  const tool = cadsenseCalls.get(id);
  if (!tool) return;
  cadsenseCalls.delete(id);
  log(`tool ${tool} answered${result.isError ? " with an error" : ""}`);
  for (const block of result.content)
    if (block.type === "image" && block.data)
      send({ type: "capture", imageId: sendImage(block.data), tool });
  if (result.isError) return;
  if (tool === "cad_open") {
    const opened = decodeOpened(result.content[0]?.text ?? "");
    if (opened._tag === "None") return;
    openReview = {
      id: opened.value.reviewId,
      directory: NodePath.dirname(opened.value.reportPath),
    };
    recordReview(openReview.id, openReview.directory);
  }
  // The server rewrites the report before it answers a publication.
  if (tool === "cad_comments_publish" && openReview) {
    send({ type: "comments", comments: commentsWithImages(openReview.directory) });
    recordReview(openReview.id, openReview.directory);
  }
};

/** The `cadsense mcp` child, started on first use and kept so follow-up prompts reuse its review. */
const startCadsense = () => {
  if (cadsense) return cadsense;
  const child = NodeChildProcess.spawn(
    process.execPath,
    [cadsenseBin, "mcp", "--base-dir", cadsenseHome],
    {
      // Without a key the server still wants one to sign with. The relay drops the signature and
      // the browser session authenticates the call, so a placeholder is enough.
      env: {
        ...process.env,
        ONSHAPE_ACCESS_KEY: onshapeKey?.accessKeyId ?? "browser-session",
        ONSHAPE_SECRET_KEY: onshapeKey?.secretKey ?? "browser-session",
        // The browser session has no yearly call allowance, so the server may read every Part
        // Studio directly instead of waiting on an export.
        ...(onshapeKey
          ? {}
          : {
              // The server's OnshapeTransport sends Onshape calls to this host's session relay.
              CADSENSE_ONSHAPE_SESSION_SOCKET: sessionSocketPath,
              CADSENSE_ONSHAPE_CALLS: "unmetered",
            }),
        CADSENSE_TELEMETRY_ENABLED: "false",
      },
      cwd: workDir,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (chunk: Buffer) => logFile.write(chunk));
  NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    mirrorToolAnswer(line);
    cadsenseClient?.write(`${line}\n`);
  });
  child.on("close", (code) => {
    log(`cadsense mcp exited with ${code}`);
    if (cadsense === child) cadsense = null;
  });
  cadsense = child;
  return child;
};

/** Ends the `cadsense mcp` child, which closes its review in order. The next run starts a new one. */
const stopCadsense = () =>
  new Promise<void>((resolve) => {
    const child = cadsense;
    if (!child) return resolve();
    openReview = null;
    child.once("close", () => resolve());
    child.stdin.end();
    setTimeout(() => child.kill(), 20_000).unref();
  });

// --- Noticing that a model changed ---------------------------------------------------------------

/**
 * Makes one Onshape call of the host's own, through the browser like the child's. `path` follows
 * `ONSHAPE_API_PREFIX`. Status 0 means the browser could not make the call.
 */
const callOnshape = (request: {
  readonly path: string;
  readonly method?: "GET" | "POST";
  readonly accept?: string;
  /** Sent as JSON. */
  readonly body?: unknown;
}) =>
  new Promise<{ readonly status: number; readonly body: Buffer }>((resolve) => {
    const call = NodeHttp.request(
      {
        socketPath: sessionSocketPath,
        method: request.method ?? "GET",
        path: `/?url=${encodeURIComponent(`${ONSHAPE_API_PREFIX}${request.path}`)}`,
        headers: { accept: request.accept ?? "application/json" },
      },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("end", () =>
          resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks) }),
        );
      },
    );
    call.on("error", () => resolve({ status: 0, body: Buffer.alloc(0) }));
    call.end(request.body === undefined ? undefined : JSON.stringify(request.body));
  });

const decodeMicroversion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ microversion: Schema.String })),
);

/**
 * A value that differs whenever the model at `source` has changed: an Onshape workspace's
 * current microversion, or a local file's time and size. Null when it cannot change (an Onshape
 * version) or cannot be read. With an API key the host has no way to ask Onshape itself.
 */
const sourceRevision = async (source: string) => {
  const workspace = ONSHAPE_WORKSPACE_URL.exec(source);
  if (workspace) {
    if (onshapeKey) return null;
    const [, documentId, workspaceId] = workspace;
    const answer = await callOnshape({
      path: `v17/documents/d/${documentId}/w/${workspaceId}/currentmicroversion`,
    });
    const decoded = decodeMicroversion(answer.body.toString("utf8"));
    return decoded._tag === "Some" ? decoded.value.microversion : null;
  }
  if (ONSHAPE_TAB_URL.test(source)) return null;
  const file = NodeFS.statSync(source, { throwIfNoEntry: false });
  return file ? `${file.mtimeMs}:${file.size}` : null;
};

/**
 * The revision of each source when a prompt about it last started. It starts from the saved
 * reviews, so a change is also noticed after the browser, and with it this host, has restarted.
 */
const revisions = new Map<string, string>();
// Newest first in the file, so the newest review of a source is set last and wins.
for (const record of reviewRecords.toReversed())
  if (record.revision) revisions.set(record.source, record.revision);

// --- One STEP export in place of many Onshape reads ----------------------------------------------

/**
 * How the host gets an Onshape tab's model when it reads through the browser session:
 *
 * - "api" (default): Cadsense reads Onshape itself, through the browser. It asks Onshape for a
 *   coarse mesh, keeps Onshape's part identities, materials and mass, and downloads only what
 *   changed on a return visit.
 * - "step": Onshape translates the whole tab to one STEP file, the browser downloads it, and
 *   Cadsense imports that file like any local one. This was tried as a faster way to open a model
 *   and measured slower: 132 s against 62 s on a 541-part assembly, and on a 1,273-part robot the
 *   137 MB file took 287 s and then failed as too large a scene, where "api" opens it in 192 s.
 *   A STEP file also loses part names and identities. It is kept for comparison only.
 *
 * With an API key the host cannot call Onshape itself, so that is always "api".
 */
const stepAcquisition = !onshapeKey && process.env.CADSENSE_POC_ONSHAPE_ACQUIRE === "step";

/** A tab Onshape can translate: of a workspace or a version. Captures those ids. */
const ONSHAPE_EXPORTABLE_URL =
  /^https:\/\/cad\.onshape\.com\/documents\/([0-9a-f]{24})\/(w|v)\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i;

const decodeElements = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ name: Schema.String, elementType: Schema.String })),
  ),
);
const decodeTranslation = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      requestState: Schema.String,
      resultExternalDataIds: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
      failureReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
);
/** Saved beside an exported file: what it is an export of. */
const ExportRecord = Schema.fromJsonString(
  Schema.Struct({ source: Schema.String, revision: Schema.NullOr(Schema.String) }),
);
const decodeExportRecord = Schema.decodeUnknownOption(ExportRecord);
const encodeExportRecord = Schema.encodeSync(ExportRecord);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const TRANSLATION_POLL_MS = 2_000;
const TRANSLATION_LIMIT_MS = 15 * 60_000;

/**
 * Returns the path of a STEP file of the Onshape tab at `source`, exporting it if the saved one is
 * of another revision. Null when Onshape cannot export this tab here, with a notice saying why,
 * so the caller can let Cadsense read Onshape itself.
 *
 * Each tab gets its own folder under the data directory, because `cadsense mcp` treats a file's
 * folder as its project. The export replaces the file in one rename, so Cadsense never reads
 * half of one.
 */
const exportStep = async (source: string, revision: string | null) => {
  const match = ONSHAPE_EXPORTABLE_URL.exec(source);
  if (!match) return null;
  const [, documentId = "", kind = "", versionId = "", elementId = ""] = match;
  const folder = NodePath.join(cadsenseHome, "onshape-exports", `${documentId}-${elementId}`);
  const recordPath = NodePath.join(folder, "export.json");
  const saved = NodeFS.existsSync(recordPath)
    ? decodeExportRecord(NodeFS.readFileSync(recordPath, "utf8"))
    : null;
  const savedFile = NodeFS.existsSync(folder)
    ? NodeFS.readdirSync(folder).find((name) => name.endsWith(".step"))
    : undefined;
  // A version never changes. A workspace is only known to be the same when its revision was read.
  const current = kind.toLowerCase() === "v" || revision !== null;
  if (saved?._tag === "Some" && savedFile && current && saved.value.revision === revision) {
    log(`step export: reusing ${savedFile} at revision ${revision ?? "fixed"}`);
    return NodePath.join(folder, savedFile);
  }

  const failed = (why: string) => {
    log(`step export failed: ${why}`);
    send({
      type: "notice",
      message: `Onshape did not export this tab (${why}), so Cadsense is reading it part by part.`,
    });
    return null;
  };
  const revisionPath = `d/${documentId}/${kind}/${versionId}`;
  const elements = decodeElements(
    (
      await callOnshape({ path: `v17/documents/${revisionPath}/elements?elementId=${elementId}` })
    ).body.toString("utf8"),
  );
  const element = elements._tag === "Some" ? elements.value[0] : undefined;
  const collection =
    element?.elementType === "ASSEMBLY"
      ? "assemblies"
      : element?.elementType === "PARTSTUDIO"
        ? "partstudios"
        : null;
  if (!element || !collection) return failed("it is not an assembly or part studio");

  send({ type: "notice", message: "Asking Onshape for one STEP export of this tab." });
  const startedAt = Date.now();
  const configuration = new URL(source).searchParams.get("configuration");
  const submitted = await callOnshape({
    method: "POST",
    path: `v17/${collection}/${revisionPath}/e/${elementId}/translations`,
    body: {
      formatName: "STEP",
      storeInDocument: false,
      notifyUser: false,
      allowFaultyParts: true,
      ...(configuration ? { configuration } : {}),
    },
  });
  let translation = decodeTranslation(submitted.body.toString("utf8"));
  if (submitted.status !== 200 || translation._tag === "None")
    return failed(`status ${submitted.status || "not sent"}`);
  // A poll through the session costs nothing, so check often and lose at most a moment.
  while (translation.value.requestState === "ACTIVE") {
    if (Date.now() - startedAt > TRANSLATION_LIMIT_MS) return failed("the export took too long");
    await sleep(TRANSLATION_POLL_MS);
    const polled = decodeTranslation(
      (await callOnshape({ path: `v17/translations/${translation.value.id}` })).body.toString(
        "utf8",
      ),
    );
    if (polled._tag === "None") return failed("its status could not be read");
    translation = polled;
  }
  const externalId = translation.value.resultExternalDataIds?.[0];
  if (translation.value.requestState !== "DONE" || !externalId)
    return failed(translation.value.failureReason ?? translation.value.requestState.toLowerCase());
  const translatedAt = Date.now();
  const download = await callOnshape({
    path: `v17/documents/d/${documentId}/externaldata/${externalId}`,
    accept: "application/octet-stream",
  });
  // Every STEP file starts with this. Anything else, such as a zip of several files, is not one.
  if (download.status !== 200 || !download.body.subarray(0, 20).includes("ISO-10303-21"))
    return failed(`the download was not a STEP file, status ${download.status || "not sent"}`);

  NodeFS.mkdirSync(folder, { recursive: true });
  const file = NodePath.join(
    folder,
    `${element.name.replace(/[^\w .-]+/g, "_").trim() || "model"}.step`,
  );
  if (savedFile && NodePath.join(folder, savedFile) !== file)
    NodeFS.rmSync(NodePath.join(folder, savedFile));
  NodeFS.writeFileSync(`${file}.part`, download.body);
  NodeFS.renameSync(`${file}.part`, file);
  NodeFS.writeFileSync(recordPath, encodeExportRecord({ source, revision }));
  const megabytes = (download.body.length / 1_048_576).toFixed(1);
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  log(
    `step export: translated in ${seconds(translatedAt - startedAt)} s, downloaded ${download.body.length} bytes in ${seconds(Date.now() - translatedAt)} s`,
  );
  send({
    type: "notice",
    message: `Onshape exported ${megabytes} MB in ${seconds(Date.now() - startedAt)} s. Cadsense is importing it.`,
  });
  return file;
};

const CHANGED_PROMPT =
  "The user changed this model after your last look. Call cad_open again with the same source before anything else. Then use cad_diff to see what changed, and say whether your earlier comments still apply.";

const proxyToCadsense = (socket: NodeNet.Socket) => {
  const child = startCadsense();
  cadsenseClient = socket;
  NodeReadline.createInterface({ input: socket, crlfDelay: Infinity }).on("line", (line) => {
    const call = decodeToolCall(line);
    if (call._tag === "Some") {
      cadsenseCalls.set(call.value.id, call.value.params.name);
      log(`tool ${call.value.params.name} called`);
    }
    child.stdin.write(`${line}\n`);
  });
  socket.on("close", () => {
    if (cadsenseClient === socket) cadsenseClient = null;
  });
};

const mcpServer = NodeNet.createServer((socket) =>
  mode === "review" ? proxyToCadsense(socket) : serveViewerTools(socket),
);

// --- Claude Code ------------------------------------------------------------------------------

/** The `--output-format stream-json` events this host reads. Other fields and events are ignored. */
const decodeClaudeEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("system"),
        subtype: Schema.Literal("init"),
        session_id: Schema.String,
        model: Schema.String,
      }),
      Schema.Struct({
        type: Schema.Literal("assistant"),
        message: Schema.Struct({
          content: Schema.Array(
            Schema.Struct({
              type: Schema.String,
              text: Schema.optionalKey(Schema.String),
              name: Schema.optionalKey(Schema.String),
              input: Schema.optionalKey(Schema.Unknown),
            }),
          ),
        }),
      }),
      // With --include-partial-messages: the API's stream, of which the host reads text deltas.
      Schema.Struct({
        type: Schema.Literal("stream_event"),
        event: Schema.Struct({
          type: Schema.String,
          delta: Schema.optionalKey(
            Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
          ),
        }),
      }),
      // Tool results go back to the model as a user message.
      Schema.Struct({
        type: Schema.Literal("user"),
        message: Schema.Struct({
          content: Schema.Union([
            Schema.String,
            Schema.Array(Schema.Struct({ type: Schema.String })),
          ]),
        }),
      }),
      Schema.Struct({
        type: Schema.Literal("result"),
        is_error: Schema.Boolean,
        num_turns: Schema.Number,
        duration_ms: Schema.Number,
        total_cost_usd: Schema.optionalKey(Schema.Number),
        // On an error, Claude Code's own explanation, such as a usage limit and when it resets.
        result: Schema.optionalKey(Schema.String),
      }),
    ]),
  ),
);

let running: NodeChildProcess.ChildProcess | null = null;
/** True from a prompt's arrival until its `claude` process exists, so two prompts cannot overlap. */
let starting = false;
/** Set by the first run so later prompts continue the same conversation. */
let sessionId: string | null = null;
/** True once the running turn has its result, while `claude` exits. A prompt then waits. */
let turnDone = false;
/** A prompt that arrived while the last turn was ending, run once `claude` has exited. */
let queuedPrompt: Extract<ExtensionMessage, { type: "prompt" }> | null = null;

/** One user message in Claude Code's stream-json input. */
const userLine = (text: string) =>
  `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

const decodeLentEnv = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** The only variables the host takes from the socket: Claude's own sign-in and settings. */
const LENDABLE_ENV = /^(?:ANTHROPIC|CLAUDE)_[A-Z0-9_]+$/;

/**
 * Whether the socket at `path` is this user's own: a socket, owned by this user, that no one else
 * can open. Its path in the temp directory is known to every local user, so without this check
 * another user could put a socket there first and feed `claude` their variables. They cannot
 * replace a socket that passes, because the temp directory only lets its owner remove it.
 */
const ownSocket = (path: string) => {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  const own = stat.isSocket() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  if (!own)
    log(
      `refused ${path}: not a socket of this user with mode 0600 (owner ${stat.uid}, mode ${(stat.mode & 0o7777).toString(8)})`,
    );
  return own;
};

/**
 * The variables `scripts/lend-claude-env.ts` is serving, or none when it is not running. Only
 * names matching `LENDABLE_ENV` are kept, so the socket cannot set the likes of NODE_OPTIONS or
 * PATH for `claude`.
 */
const borrowClaudeEnv = () =>
  new Promise<Record<string, string>>((resolve) => {
    if (!claudeEnvSocket || !ownSocket(claudeEnvSocket)) return resolve({});
    let received = "";
    NodeNet.connect(claudeEnvSocket)
      .on("data", (chunk: Buffer) => (received += chunk.toString("utf8")))
      .on("end", () => {
        try {
          const lent = Object.entries(decodeLentEnv(received));
          const refused = lent.flatMap(([name]) => (LENDABLE_ENV.test(name) ? [] : [name]));
          if (refused.length > 0) log(`refused lent variables: ${refused.join(", ")}`);
          resolve(Object.fromEntries(lent.filter(([name]) => LENDABLE_ENV.test(name))));
        } catch (cause) {
          log(`could not read the lent variables: ${String(cause)}`);
          resolve({});
        }
      })
      .on("error", () => resolve({}));
  });

/**
 * Runs Claude Code for one prompt. `model` holds the flags for the model the user picked and text
 * to put before the prompt, from `claudeRun`. Without one, Claude Code uses its default model.
 */
const runClaude = async (
  prompt: string,
  systemPrompt: string,
  model: { readonly args: ReadonlyArray<string>; readonly promptPrefix: string } | null,
) => {
  const borrowed = await borrowClaudeEnv();
  log(
    `starting claude ${model?.args.join(" ") ?? "with its default model"}, borrowed variables: ${Object.keys(borrowed).join(", ") || "none"}`,
  );
  const child = NodeChildProcess.spawn(
    claudePath,
    [
      "-p",
      // Input stays open for the whole turn, so a message sent while it runs steers it: Claude Code
      // reads it at the next tool boundary. Input closes when the turn has its result.
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      // Text arrives as the agent writes it, not one finished block at a time.
      "--include-partial-messages",
      "--mcp-config",
      JSON.stringify({
        mcpServers: { cad: { command: process.execPath, args: [relayPath, socketPath] } },
      }),
      "--strict-mcp-config",
      // The page only supplies prompt text. It must not be able to reach Bash or the file tools.
      "--tools",
      "",
      "--allowedTools",
      "mcp__cad",
      // Skip the user's CLAUDE.md, hooks and plugins. Sign-in does not live in settings.
      "--setting-sources",
      "",
      "--system-prompt",
      systemPrompt,
      ...(model?.args ?? []),
      ...(sessionId ? ["--resume", sessionId] : []),
    ],
    { cwd: workDir, env: { ...process.env, ...borrowed }, stdio: ["pipe", "pipe", "pipe"] },
  );
  running = child;
  starting = false;
  turnDone = false;
  child.stdin.write(userLine(`${model?.promptPrefix ?? ""}${prompt}`));
  child.stderr.on("data", (chunk: Buffer) => log(`claude stderr: ${chunk.toString().trimEnd()}`));
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    const event = decodeClaudeEvent(line);
    if (event._tag === "None") return;
    const value = event.value;
    if (value.type === "system") {
      sessionId = value.session_id;
      send({ type: "agent", event: { kind: "started", model: value.model } });
    } else if (value.type === "stream_event") {
      const delta = value.event.delta;
      if (value.event.type === "content_block_delta" && delta?.type === "text_delta" && delta.text)
        send({ type: "agent", event: { kind: "text_delta", text: delta.text } });
    } else if (value.type === "user") {
      const content = value.message.content;
      if (typeof content !== "string")
        for (const block of content)
          if (block.type === "tool_result") send({ type: "agent", event: { kind: "tool_done" } });
    } else if (value.type === "assistant") {
      for (const block of value.message.content) {
        if (block.type === "text" && block.text)
          send({ type: "agent", event: { kind: "text", text: block.text } });
        if (block.type === "tool_use" && block.name)
          send({
            type: "agent",
            event: { kind: "tool_use", name: block.name, input: block.input ?? {} },
          });
      }
    } else {
      turnDone = true;
      child.stdin.end();
      if (value.is_error && value.result) send({ type: "error", message: value.result });
      send({
        type: "agent",
        event: {
          kind: "finished",
          ok: !value.is_error,
          turns: value.num_turns,
          durationMs: value.duration_ms,
          costUsd: value.total_cost_usd ?? null,
        },
      });
    }
  });
  child.on("error", (cause) => {
    log(`claude failed to start: ${cause.message}`);
    send({ type: "error", message: `Could not start ${claudePath}: ${cause.message}` });
  });
  child.on("close", (code) => {
    log(`claude exited with ${code}`);
    running = null;
    send({ type: "agent", event: { kind: "exited", code } });
    const next = queuedPrompt;
    queuedPrompt = null;
    if (next) void onPrompt(next);
  });
};

/** Starts the run for one prompt. */
const onPrompt = async ({
  text,
  source,
  title,
  model: choice,
}: Extract<ExtensionMessage, { type: "prompt" }>) => {
  // A prompt during a turn steers it. One that arrives as the turn ends runs next.
  if (running && !turnDone && running.stdin?.writable) {
    log("steering the running turn");
    running.stdin.write(userLine(text));
    runHistory?.push({ kind: "prompt", text, at: new Date().toISOString() });
    return;
  }
  if (running || starting) {
    queuedPrompt = {
      type: "prompt",
      text,
      ...(source === undefined ? {} : { source }),
      ...(title === undefined ? {} : { title }),
      ...(choice ? { model: choice } : {}),
    };
    return;
  }
  // Only a model and options the manifest lists become flags. Anything else runs the default.
  const model = choice ? claudeRun(choice) : null;
  if (choice && !model) log(`ignored an unknown model: ${choice.slug}`);
  starting = true;
  startRun(text);
  if (source === undefined) {
    mode = "viewer";
    return runClaude(text, VIEWER_SYSTEM_PROMPT, model);
  }
  mode = "review";
  // The browser can stay open for days, so every prompt checks whether the model moved on.
  const revision = await sourceRevision(source);
  reviewing = { source, title: title ?? NodePath.basename(source), revision };
  const seen = revisions.get(source);
  const changed = seen !== undefined && revision !== null && revision !== seen;
  if (revision !== null) revisions.set(source, revision);
  log(`prompt for ${source}: revision ${revision ?? "unknown"}${changed ? ", changed" : ""}`);
  if (changed)
    send({
      type: "notice",
      message: "The model changed since the agent last looked, so it is reading it again.",
    });
  const onshapeTab = ONSHAPE_TAB_URL.test(source);
  const exported = onshapeTab && stepAcquisition ? await exportStep(source, revision) : null;
  // `cadsense mcp` reads an Onshape source once per process. A file it checks on every open.
  if (changed && onshapeTab && !exported) await stopCadsense();
  const prompt = [
    text,
    `CAD source: ${exported ?? source}`,
    exported &&
      `That file is a STEP export of the user's Onshape tab "${reviewing.title}". Open it with cad_open {file}.`,
    changed && CHANGED_PROMPT,
  ];
  return runClaude(
    prompt.filter(Boolean).join("\n\n"),
    onshapeKey || exported
      ? REVIEW_SYSTEM_PROMPT
      : `${REVIEW_SYSTEM_PROMPT} ${SESSION_SYSTEM_PROMPT}`,
    model,
  );
};

// --- The native messaging port ----------------------------------------------------------------

const decodeExtensionMessage = Schema.decodeUnknownSync(Schema.fromJsonString(ExtensionMessage));

// --- Saved conversations ----------------------------------------------------------------------

/**
 * A saved step on disk: a `HistoryEntry`, except that a picture is a file beside the history,
 * `picture_file`, rather than an image id.
 */
const StoredEntry = Schema.Union([
  HistoryEntry,
  Schema.Struct({ kind: Schema.Literal("picture_file"), file: Schema.String, tool: Schema.String }),
]);
const decodeStoredEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredEntry));
const encodeStoredEntry = Schema.encodeSync(Schema.fromJsonString(StoredEntry));
/** A step of the run in progress: a picture is still in memory. */
type RunEntry =
  | Exclude<HistoryEntry, { kind: "picture" }>
  | { readonly kind: "picture_data"; readonly base64: string; readonly tool: string };

/** The run in progress, saved when it ends. Null between runs. */
let runHistory: RunEntry[] | null = null;
/** Pictures sent during the run, by image id, until the run is saved. */
const runImages = new Map<number, string>();
const REVIEW_ID = /^[0-9a-f-]{36}$/;
const historyDirectory = (reviewId: string) =>
  NodePath.join(cadsenseHome, "extension-history", reviewId);

/** Starts recording a run. Its steps are what the page shows, starting with the user's prompt. */
const startRun = (text: string) => {
  runHistory = [{ kind: "prompt", text, at: new Date().toISOString() }];
  runImages.clear();
};

/** Records what a message shows on the page, while a run is in progress. */
function recordSent(message: HostMessage) {
  if (!runHistory) return;
  // A saved conversation is drawn settled, from whole text blocks.
  if (
    message.type === "agent" &&
    (message.event.kind === "text_delta" || message.event.kind === "tool_done")
  )
    return;
  if (message.type === "agent")
    runHistory.push({
      kind: "agent",
      // The page shows a tool's name, not its input, which can be large.
      event: message.event.kind === "tool_use" ? { ...message.event, input: {} } : message.event,
      at: new Date().toISOString(),
    });
  else if (message.type === "capture") {
    const base64 = runImages.get(message.imageId);
    if (base64) runHistory.push({ kind: "picture_data", base64, tool: message.tool });
  } else if (message.type === "comments")
    runHistory.push({
      kind: "comments",
      numbers: message.comments.map((comment) => comment.number),
    });
  else if (message.type === "notice" || message.type === "error")
    runHistory.push({ kind: message.type, message: message.message });
  if (message.type === "agent" && message.event.kind === "exited") saveRun();
}

/**
 * Appends the run that just ended to the history of the review open at its end. A run that never
 * opened a review has nothing to show it under, and is dropped.
 */
function saveRun() {
  const entries = runHistory;
  runHistory = null;
  runImages.clear();
  if (!entries || !openReview || !REVIEW_ID.test(openReview.id)) return;
  const directory = historyDirectory(openReview.id);
  NodeFS.mkdirSync(directory, { recursive: true });
  const stamp = Date.now();
  const lines = entries.map((entry, index) => {
    if (entry.kind !== "picture_data") return encodeStoredEntry(entry);
    const file = `${stamp}-${index}.png`;
    NodeFS.writeFileSync(NodePath.join(directory, file), Buffer.from(entry.base64, "base64"));
    return encodeStoredEntry({ kind: "picture_file", file, tool: entry.tool });
  });
  NodeFS.appendFileSync(NodePath.join(directory, "history.jsonl"), `${lines.join("\n")}\n`);
}

/** Sends one review's saved conversation, after the pictures it names. */
const sendHistory = (reviewId: string) => {
  const file = NodePath.join(historyDirectory(reviewId), "history.jsonl");
  const stored =
    REVIEW_ID.test(reviewId) && NodeFS.existsSync(file)
      ? NodeFS.readFileSync(file, "utf8")
          .split("\n")
          .flatMap((line) => {
            const entry = decodeStoredEntry(line);
            return entry._tag === "Some" ? [entry.value] : [];
          })
      : [];
  send({
    type: "review_history",
    id: reviewId,
    entries: stored.flatMap((entry): HistoryEntry[] => {
      if (entry.kind !== "picture_file") return [entry];
      const path = NodePath.join(historyDirectory(reviewId), NodePath.basename(entry.file));
      if (!NodeFS.existsSync(path)) return [];
      const imageId = sendImage(NodeFS.readFileSync(path).toString("base64"));
      return [{ kind: "picture", imageId, tool: entry.tool }];
    }),
  });
};

// --- 3D scenes for the pop-out tab --------------------------------------------------------------

/**
 * Sends bytes as `scene_bytes` pieces small enough for one native message each, ending with a
 * `last` piece, which may be empty.
 */
const sendSceneBytes = (request: string, bytes: Uint8Array) => {
  const step = (IMAGE_CHUNK_LENGTH / 4) * 3;
  for (let start = 0; start === 0 || start < bytes.length; start += step)
    send({
      type: "scene_bytes",
      request,
      data: Buffer.from(bytes.subarray(start, start + step)).toString("base64"),
      last: start + step >= bytes.length,
    });
};

const SceneComments = Schema.Array(
  Schema.Struct({
    number: Schema.Number,
    snapshotId: Schema.String,
    // Passed on whole: the page decodes targets with the desktop's own schema.
    targets: Schema.Array(Schema.Unknown),
  }),
);
const decodeSceneComments = Schema.decodeUnknownSync(Schema.fromJsonString(SceneComments));
/** The captured view a point target was located in, when it has one. */
const decodeCaptureId = Schema.decodeUnknownOption(Schema.Struct({ captureId: Schema.String }));
const decodeSessionView = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ snapshotId: Schema.String })),
);
const SNAPSHOT_ID = /^[0-9a-f-]{36}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const cadDirectory = NodePath.join(cadsenseHome, "userdata", "cad");

/**
 * Builds the `SceneDocument` of one review this host ran. The scene is the one the review's
 * session shows now, read from the server's database, which the server keeps open: this reads it
 * without writing. Only comments on that scene are included, since a comment on an older revision
 * names parts of a scene the page does not load.
 */
const sceneDocument = (reviewId: string): SceneDocument => {
  const record = reviewRecords.find((candidate) => candidate.id === reviewId);
  if (!record) throw new Error("This review is not one this host ran.");
  const database = new NodeSqlite.DatabaseSync(
    NodePath.join(cadsenseHome, "userdata", "state.sqlite"),
    {
      readOnly: true,
    },
  );
  try {
    const session = database
      .prepare(
        "SELECT view_json FROM projection_cad_sessions WHERE thread_id = ? AND child_key IS NULL ORDER BY revision DESC LIMIT 1",
      )
      .get(reviewId);
    if (typeof session?.view_json !== "string")
      throw new Error("This review never opened a model.");
    const { snapshotId } = decodeSessionView(session.view_json);
    if (!SNAPSHOT_ID.test(snapshotId)) throw new Error("The review's scene id is not valid.");
    const manifestPath = NodePath.join(cadDirectory, "manifests", `${snapshotId}.json`);
    if (!NodeFS.existsSync(manifestPath))
      throw new Error("The review's model is no longer stored.");
    const reportPath = NodePath.join(record.reportDirectory, "comments.json");
    const comments = (
      NodeFS.existsSync(reportPath)
        ? decodeSceneComments(NodeFS.readFileSync(reportPath, "utf8"))
        : []
    ).filter((comment) => comment.snapshotId === snapshotId);
    const captureIds = comments.flatMap((comment) =>
      comment.targets.flatMap((target) => {
        const located = decodeCaptureId(target);
        return located._tag === "Some" ? [located.value.captureId] : [];
      }),
    );
    const captureViews = Object.fromEntries(
      captureIds.flatMap((captureId) => {
        const row = database
          .prepare("SELECT view_json FROM projection_cad_captures WHERE capture_id = ?")
          .get(captureId);
        return typeof row?.view_json === "string"
          ? [[captureId, JSON.parse(row.view_json) as unknown]]
          : [];
      }),
    );
    return {
      manifest: JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as unknown,
      comments: comments.map(({ number, targets }) => ({ number, targets })),
      captureViews,
    };
  } finally {
    database.close();
  }
};

/** Answers one scene request from the pop-out tab. Model files are read only by their hash. */
const onSceneRequest = (message: SceneRequest) => {
  try {
    if (message.type === "scene_open") {
      const document = sceneDocument(message.reviewId);
      return sendSceneBytes(message.request, Buffer.from(JSON.stringify(document)));
    }
    if (!SHA256.test(message.sha256)) throw new Error("Not a model file hash.");
    const path = NodePath.join(cadDirectory, "assets", `${message.sha256}.glb`);
    if (!NodeFS.existsSync(path)) throw new Error("That model file is not stored.");
    sendSceneBytes(message.request, NodeFS.readFileSync(path));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    log(`scene ${message.type} failed: ${reason}`);
    send({ type: "scene_error", request: message.request, message: reason });
  }
};

/**
 * The server for an `open_backend`: the one from `earlier` while it still answers, or a new one.
 * A server can be gone because it crashed, or because the host that owned it closed.
 */
const openBackend = async (earlier: Promise<Backend> | null) => {
  const current = await earlier?.catch(() => null);
  if (current && (await current.alive())) return current;
  return startBackend({
    baseDir: NodePath.join(cadsenseHome, "app"),
    sessionSocket: sessionSocketPath,
    log: (chunk) => logFile.write(chunk),
  });
};

/** Logs a failure and tells the page, for failures the host can carry on after. */
function report(what: string, cause: unknown) {
  const reason = cause instanceof Error ? cause.message : String(cause);
  log(`${what}: ${cause instanceof Error ? (cause.stack ?? reason) : reason}`);
  send({ type: "notice", message: `${what}: ${reason}` });
}

const onExtensionMessage = (message: ExtensionMessage) => {
  if (message.type === "prompt") {
    onPrompt(message).catch((cause: unknown) => report("The prompt failed", cause));
  } else if (message.type === "stop") {
    queuedPrompt = null;
    running?.kill();
  } else if (message.type === "open_backend") {
    backend = openBackend(backend);
    backend.then(
      ({ httpUrl, token }) => {
        log(`server ready at ${httpUrl}`);
        send({ type: "backend", httpUrl, token });
      },
      (cause: unknown) => {
        log(`server failed to start: ${String(cause)}`);
        send({
          type: "backend_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      },
    );
  } else if (message.type === "new_thread") {
    // The next prompt starts a fresh Claude Code session, and its cad_open a new review.
    // A running turn is saved under its review as it exits, so the review closes after that.
    queuedPrompt = null;
    sessionId = null;
    if (running) {
      running.once("close", () => void stopCadsense());
      running.kill();
    } else void stopCadsense();
  } else if (message.type === "open_review") {
    const record = reviewRecords.find((candidate) => candidate.id === message.id);
    if (record) {
      send({
        type: "review_comments",
        id: record.id,
        comments: commentsWithImages(record.reportDirectory),
      });
      sendHistory(record.id);
    }
  } else if (message.type === "onshape_response" || message.type === "onshape_chunk") {
    onOnshapeAnswer(message);
  } else if (message.type === "scene_open" || message.type === "scene_asset") {
    onSceneRequest(message);
  } else {
    pendingCalls.get(message.id)?.(message.result);
    pendingCalls.delete(message.id);
  }
};

const shutdown = () => {
  const finish = () => {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
    logFile.end(() => process.exit(0));
  };
  running?.kill();
  // Now, not when this process exits: the wait for `cadsense mcp` below can take 20 seconds.
  void backend?.then(
    (started) => started.stop(),
    () => {},
  );
  mcpServer.close();
  sessionServer.close();
  for (const response of onshapeCalls.values()) response.destroy();
  if (!cadsense) return finish();
  // Closing its stdin ends the review in order, which publishes any drafts still pending.
  cadsense.on("close", finish);
  cadsense.stdin.end();
  setTimeout(finish, 20_000).unref();
};

let buffered: Buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4) {
    const length = buffered.readUInt32LE(0);
    if (buffered.length < 4 + length) break;
    const body = buffered.subarray(4, 4 + length).toString("utf8");
    buffered = buffered.subarray(4 + length);
    // One bad message, or one that fails on a full disk, must not end the host and every run in it.
    try {
      onExtensionMessage(decodeExtensionMessage(body));
    } catch (cause) {
      report("The host could not handle a message", cause);
    }
  }
});
// The same for failures outside a message, such as saving a run when `claude` exits.
process.on("uncaughtException", (cause) => report("The host hit an error", cause));
process.on("unhandledRejection", (cause) => report("The host hit an error", cause));
// Chrome closes stdin when the page closes the port or goes away, and the host then shuts down in
// order. A host that is killed outright runs none of this. The server `startBackend` started still
// stops, because it watches a pipe that closes with this process.
process.stdin.on("end", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

sessionServer.listen(sessionSocketPath);
mcpServer.listen(socketPath, () => {
  NodeChildProcess.execFile(claudePath, ["--version"], (error, stdout) => {
    log(`host started, claude ${error ? `unavailable: ${error.message}` : stdout.trim()}`);
    send(
      error
        ? { type: "error", message: `Could not run ${claudePath}: ${error.message}` }
        : { type: "ready", claudeVersion: stdout.trim(), onshapeKey: onshapeKey !== null },
    );
    sendReviews();
  });
});
