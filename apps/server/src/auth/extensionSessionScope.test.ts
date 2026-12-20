// @effect-diagnostics nodeBuiltinImport:off globalDate:off
/**
 * What the browser extension's page credential may do, through a real server process
 * (`realServer.testUtil.ts`) on a temporary folder that holds a stand-in for the desktop's
 * `runtime/server.json`.
 *
 * Ways this could fail, written before the code: a page file RPC names a folder that is no
 * project, or a project that holds the base dir; `../`, an absolute path or a symlink leads a
 * read or write out of a project, for either credential; the page registers a folder as a
 * project, browses folders, opens the file manager, reads or signals processes, or changes what
 * the server launches; the desktop's token loses any of that; the sidebar's own calls break.
 *
 * The server runs a turn in the thread's stored mode, not the mode the command names. So the
 * page could also: start a turn with `runtimeMode: "auto"` on a thread the desktop set to Full
 * access; continue that thread's agent by answering its approval or question; do either on an
 * archived Full access thread; or do it over HTTP dispatch instead of the websocket. The fix
 * could break: the desktop doing the same, or the page running a turn on an `auto` thread.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { BROWSER_EXTENSION_SESSION_PATH } from "@cadsense/contracts";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";

import {
  freePort,
  type RealServer,
  type RpcOutcome,
  startRealServer,
} from "./realServer.testUtil.ts";

const DESKTOP_TOKEN = "the-desktop-token-for-the-scope-test";
/** What the stand-in `runtime/server.json` and a folder that is no project hold. */
const SECRET = "runtime-secret-6b1f0c";
const REFUSED = "EnvironmentAuthorizationError";

/** `<tmp>`, holding `home` (the server's base dir), `project` and `elsewhere` (no project). */
let outer = "";
let baseDir = "";
let projectDir = "";
let elsewhere = "";
let server: RealServer | undefined;
let desktop: Awaited<ReturnType<RealServer["openSocket"]>>;
let page: Awaited<ReturnType<RealServer["openSocket"]>>;
let pageToken = "";
let projectId = "";
let serial = 0;
const id = (prefix: string) => `${prefix}-${process.pid}-${++serial}`;

const call = (method: string, path: string, token: string, body?: unknown) => {
  if (server === undefined) throw new Error("No server.");
  return server.request(method, path, token, body);
};

const createProject = (workspaceRoot: string) => ({
  type: "project.create",
  commandId: id("command"),
  projectId: id("project"),
  title: NodePath.basename(workspaceRoot),
  workspaceRoot,
  createdAt: new Date().toISOString(),
});

const describeOutcome = (what: string, outcome: RpcOutcome) =>
  `${what}: ${outcome.text.slice(0, 300)}`;

beforeAll(async () => {
  outer = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-extension-scope-")),
  );
  baseDir = NodePath.join(outer, "home");
  projectDir = NodePath.join(outer, "project");
  elsewhere = NodePath.join(outer, "elsewhere");
  const runtimeDir = NodePath.join(baseDir, "runtime");
  for (const dir of [runtimeDir, projectDir, elsewhere, "ws-created", "cad-created", "http"])
    NodeFS.mkdirSync(NodePath.resolve(outer, dir), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runtimeDir, "server.json"), `{"token":"${SECRET}"}\n`);
  NodeFS.writeFileSync(NodePath.join(projectDir, "notes.md"), "project notes\n");
  NodeFS.writeFileSync(NodePath.join(elsewhere, "other.md"), `${SECRET}\n`);
  NodeFS.symlinkSync(
    NodePath.join(runtimeDir, "server.json"),
    NodePath.join(projectDir, "linked-file.json"),
  );
  NodeFS.symlinkSync(runtimeDir, NodePath.join(projectDir, "linked-dir"));
  NodeFS.symlinkSync(elsewhere, NodePath.join(projectDir, "linked-elsewhere"));
  NodeFS.symlinkSync(NodePath.join(elsewhere, "nowhere.md"), NodePath.join(projectDir, "dangling"));

  server = await startRealServer({ baseDir, port: await freePort(), token: DESKTOP_TOKEN });
  const grant: unknown = await (
    await call("POST", BROWSER_EXTENSION_SESSION_PATH, DESKTOP_TOKEN)
  ).json();
  if (typeof grant !== "object" || grant === null || !("token" in grant))
    throw new Error("Not a grant.");
  pageToken = String(grant.token);
  desktop = await server.openSocket(DESKTOP_TOKEN);
  page = await server.openSocket(pageToken);

  // The desktop registers a project, and one at the folder that holds the base dir.
  const project = createProject(projectDir);
  projectId = project.projectId;
  for (const command of [project, createProject(outer)]) {
    const outcome = await desktop.rpc("orchestration.dispatchCommand", command);
    assert.isTrue(outcome.ok, describeOutcome("create a project", outcome));
  }
}, 120_000);

afterAll(async () => {
  desktop?.close();
  page?.close();
  await server?.stop();
  if (outer !== "") NodeFS.rmSync(outer, { recursive: true, force: true });
});

it("refuses the page what reaches past the projects, and not the desktop", async () => {
  // [rpc, payload, whether the desktop may run it here]. The desktop's file manager would open
  // a window on this machine, and its turn would start an agent, so they are not run.
  const fullAccessThread = id("thread");
  const createdAt = new Date().toISOString();
  const restricted: ReadonlyArray<readonly [string, unknown, boolean]> = [
    [
      "orchestration.dispatchCommand",
      {
        type: "thread.create",
        commandId: id("command"),
        threadId: fullAccessThread,
        projectId,
        title: "Full access",
        modelSelection: { instanceId: "codex", model: "gpt-5" },
        runtimeMode: "full-access",
        createdAt,
      },
      true,
    ],
    [
      "orchestration.dispatchCommand",
      {
        type: "thread.runtime-mode.set",
        commandId: id("command"),
        threadId: fullAccessThread,
        runtimeMode: "full-access",
        createdAt,
      },
      true,
    ],
    [
      "orchestration.dispatchCommand",
      {
        type: "thread.turn.start",
        commandId: id("command"),
        threadId: fullAccessThread,
        message: { messageId: id("message"), role: "user", text: "hi", attachments: [] },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt,
      },
      false,
    ],
    ["orchestration.dispatchCommand", createProject(NodePath.join(outer, "ws-created")), true],
    [
      "orchestration.dispatchCommand",
      {
        type: "project.meta.update",
        commandId: id("command"),
        projectId,
        workspaceRoot: projectDir,
      },
      true,
    ],
    [
      "localCad.projects.create",
      {
        projectId: id("p"),
        title: "x",
        workspaceRoot: NodePath.join(outer, "cad-created"),
        filePath: "part.step",
      },
      true,
    ],
    ["filesystem.browse", { partialPath: `${baseDir}/` }, true],
    ["shell.openInFileManager", { cwd: projectDir }, false],
    ["server.getProcessDiagnostics", {}, true],
    ["server.signalProcess", { pid: 999_999, startTimeMs: 0, signal: "SIGINT" }, true],
    ...[
      { providers: { claudeAgent: { binaryPath: "/tmp/not-claude" } } },
      { providers: { codex: { launchArgs: "--x", shadowHomePath: "/tmp" } } },
      { providers: { codex: { homePath: "/tmp" } } },
      { providerInstances: {} },
      { observability: { otlpTracesUrl: "http://127.0.0.1:1/v1/traces" } },
      { enableAgentBrowserAccess: true },
    ].map((patch) => ["server.updateSettings", { patch }, true] as const),
  ];
  for (const [tag, payload, desktopRuns] of restricted) {
    const what = `${tag} ${JSON.stringify(payload)}`;
    const refused = await page.rpc(tag, payload);
    assert.equal(refused.error, REFUSED, describeOutcome(`page ${what}`, refused));
    // The sidebar shows the refusal's message as it is.
    if (what.includes('"full-access"'))
      assert.include(refused.text, "Full access runs only from Cadsense desktop.");
    if (!desktopRuns) continue;
    const allowed = await desktop.rpc(tag, payload);
    assert.notEqual(allowed.error, REFUSED, describeOutcome(`desktop ${what}`, allowed));
  }

  const overHttp = (token: string) =>
    call("POST", "api/orchestration/dispatch", token, createProject(NodePath.join(outer, "http")));
  assert.equal((await overHttp(pageToken)).status, 403);
  assert.equal((await overHttp(DESKTOP_TOKEN)).status, 200);
}, 60_000);

it("refuses the page any command that runs the agent on a thread stored in Full access", async () => {
  const createThread = (runtimeMode: "full-access" | "auto") => ({
    type: "thread.create",
    commandId: id("command"),
    threadId: id("thread"),
    projectId,
    title: runtimeMode,
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode,
    createdAt: new Date().toISOString(),
  });
  const fullAccess = createThread("full-access");
  const archived = createThread("full-access");
  const auto = createThread("auto");
  for (const command of [
    fullAccess,
    archived,
    auto,
    { type: "thread.archive", commandId: id("command"), threadId: archived.threadId },
  ]) {
    const outcome = await desktop.rpc("orchestration.dispatchCommand", command);
    assert.isTrue(outcome.ok, describeOutcome(`desktop ${command.type}`, outcome));
  }

  // Each command names `auto` where it names a mode. The turn names a plan that does not exist,
  // so a turn the authorization lets through fails in the decider and starts no agent.
  const agentCommands = (threadId: string): ReadonlyArray<Record<string, unknown>> => [
    {
      type: "thread.turn.start",
      commandId: id("command"),
      threadId,
      message: { messageId: id("message"), role: "user", text: "hi", attachments: [] },
      runtimeMode: "auto",
      interactionMode: "default",
      sourceProposedPlan: { threadId, planId: "no-such-plan" },
      createdAt: new Date().toISOString(),
    },
    {
      type: "thread.approval.respond",
      commandId: id("command"),
      threadId,
      requestId: id("request"),
      decision: "accept",
      createdAt: new Date().toISOString(),
    },
    {
      type: "thread.user-input.respond",
      commandId: id("command"),
      threadId,
      requestId: id("request"),
      answers: {},
      createdAt: new Date().toISOString(),
    },
  ];

  for (const threadId of [fullAccess.threadId, archived.threadId]) {
    for (const command of agentCommands(threadId)) {
      const what = `${String(command.type)} on Full access thread ${threadId}`;
      const refused = await page.rpc("orchestration.dispatchCommand", command);
      assert.equal(refused.error, REFUSED, describeOutcome(`page ${what}`, refused));
      assert.include(refused.text, "Full access runs only from Cadsense desktop.");
      const overHttp = await call("POST", "api/orchestration/dispatch", pageToken, command);
      assert.equal(overHttp.status, 403, `page over HTTP ${what}`);
      const allowed = await desktop.rpc("orchestration.dispatchCommand", command);
      assert.notEqual(allowed.error, REFUSED, describeOutcome(`desktop ${what}`, allowed));
    }
  }
  for (const command of agentCommands(auto.threadId)) {
    const outcome = await page.rpc("orchestration.dispatchCommand", command);
    assert.notEqual(
      outcome.error,
      REFUSED,
      describeOutcome(`page ${String(command.type)}`, outcome),
    );
  }
}, 60_000);

it("lets the page's file RPCs name only a project that keeps clear of the base dir", async () => {
  const fileRpcs = (cwd: string): ReadonlyArray<readonly [string, unknown]> => [
    ["projects.readFile", { cwd, relativePath: "runtime/server.json" }],
    ["projects.writeFile", { cwd, relativePath: "written.md", contents: "x" }],
    ["projects.listEntries", { cwd }],
    ["projects.searchEntries", { cwd, query: "server", limit: 20 }],
    [
      "projects.searchContents",
      { cwd, query: SECRET, limit: 20, caseSensitive: false, wholeWord: false, useRegex: false },
    ],
    ["localCad.files.list", { workspaceRoot: cwd }],
  ];
  for (const cwd of [
    baseDir,
    NodePath.join(baseDir, "runtime"),
    elsewhere,
    `${projectDir}/`,
    NodePath.join(projectDir, "linked-elsewhere"),
    outer, // a registered project, which holds the base dir
  ]) {
    for (const [tag, payload] of fileRpcs(cwd)) {
      const outcome = await page.rpc(tag, payload);
      assert.equal(outcome.error, REFUSED, describeOutcome(`page ${tag} in ${cwd}`, outcome));
      assert.notInclude(outcome.text, SECRET);
    }
  }
  assert.isFalse(NodeFS.existsSync(NodePath.join(elsewhere, "written.md")));

  const desktopRead = await desktop.rpc("projects.readFile", {
    cwd: elsewhere,
    relativePath: "other.md",
  });
  assert.include(desktopRead.text, SECRET, "the desktop still reads a folder that is no project");
}, 60_000);

it("leads no read or write out of a project, for either credential", async () => {
  for (const [name, socket] of [
    ["page", page],
    ["desktop", desktop],
  ] as const) {
    for (const relativePath of [
      "../home/runtime/server.json",
      NodePath.join(baseDir, "runtime", "server.json"),
      "linked-file.json",
      "linked-dir/server.json",
    ]) {
      const outcome = await socket.rpc("projects.readFile", { cwd: projectDir, relativePath });
      assert.isFalse(outcome.ok, `${name} read ${relativePath}`);
      assert.notInclude(outcome.text, SECRET);
    }
    for (const relativePath of [
      "../elsewhere/escaped.md",
      NodePath.join(elsewhere, "escaped.md"),
      "linked-elsewhere/escaped.md",
      "linked-dir/escaped.md",
      "dangling",
    ]) {
      const outcome = await socket.rpc("projects.writeFile", {
        cwd: projectDir,
        relativePath,
        contents: "escaped",
      });
      assert.isFalse(outcome.ok, `${name} wrote ${relativePath}`);
    }
    const search = await socket.rpc("projects.searchContents", {
      cwd: projectDir,
      query: SECRET,
      limit: 20,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    assert.isTrue(search.ok, describeOutcome(`${name} searches the project`, search));
    assert.notInclude(search.text, SECRET);
  }
  assert.deepEqual(NodeFS.readdirSync(elsewhere), ["other.md"]);
  assert.deepEqual(NodeFS.readdirSync(NodePath.join(baseDir, "runtime")), ["server.json"]);
}, 60_000);

it("runs the sidebar's own calls with the page credential", async () => {
  const calls: ReadonlyArray<readonly [string, unknown]> = [
    ["server.getConfig", {}],
    ["server.updateSettings", { patch: { streamAssistantText: false } }],
    [
      "orchestration.dispatchCommand",
      { type: "project.meta.update", commandId: id("command"), projectId, title: "Renamed" },
    ],
    [
      "orchestration.dispatchCommand",
      {
        type: "thread.create",
        commandId: id("command"),
        threadId: id("thread"),
        projectId,
        title: "From the sidebar",
        modelSelection: { instanceId: "codex", model: "gpt-5" },
        runtimeMode: "auto",
        createdAt: new Date().toISOString(),
      },
    ],
    ["projects.readFile", { cwd: projectDir, relativePath: "notes.md" }],
    [
      "projects.writeFile",
      { cwd: projectDir, relativePath: "brief/design-brief.md", contents: "b", createOnly: true },
    ],
    ["projects.listEntries", { cwd: projectDir }],
    ["projects.searchEntries", { cwd: projectDir, query: "notes", limit: 20 }],
  ];
  for (const [tag, payload] of calls) {
    const outcome = await page.rpc(tag, payload);
    assert.isTrue(outcome.ok, describeOutcome(`page ${tag}`, outcome));
  }
  assert.equal(
    NodeFS.readFileSync(NodePath.join(projectDir, "brief", "design-brief.md"), "utf8"),
    "b",
  );
}, 60_000);
