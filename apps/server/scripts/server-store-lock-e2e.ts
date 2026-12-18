// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off globalTimers:off
/**
 * End-to-end check that one data folder runs one Cadsense server. Starts real `src/bin.ts`
 * processes on a fresh base dir under --out and keeps the evidence there:
 *
 *   server-<name>.log  each server's output
 *   mcp-stderr.log     the `cadsense mcp` backend's output
 *   summary.json       each check with pass/fail and what it compared
 *
 *   pnpm --filter @cadsense/web build
 *   node apps/server/scripts/server-store-lock-e2e.ts --out .cadsense/server-store-lock-e2e/run
 *
 * `cadsense mcp` needs the web build, because it renders CAD in headless Chromium.
 *
 * In order:
 *   first      a server starts and creates a project for a folder through its WebSocket
 *   second     another server on the same base dir exits with the lock code before it listens,
 *              naming the folder and the first server's PID, and the store still has one project.
 *              Without the lock it would start, and a project.create for the same folder through
 *              it is accepted, because its in-memory read model never sees the first server's
 *              project: two active projects for one folder
 *   mcp        `cadsense mcp --base-dir` on the same, locked base dir still starts its backend and
 *              lists its tools
 *   after-kill the first server is killed with SIGKILL, and a new server starts on the folder
 *
 * Exits non-zero if any check fails.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_STORE_LOCKED_EXIT_CODE } from "@cadsense/contracts";
import { parseE2eArgs, repo, runE2e, waitFor } from "./e2e-harness.ts";

const { out } = parseE2eArgs("--out <dir>", {});
const baseDir = NodePath.join(out, "base");
const workspace = NodePath.join(out, "workspace");
const dbPath = NodePath.join(baseDir, "userdata", "state.sqlite");
const serverBin = NodePath.join(repo, "apps/server/src/bin.ts");
NodeFS.mkdirSync(workspace, { recursive: true });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeNet.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address !== null ? resolve(address.port) : reject(),
      );
    });
  });

interface Started {
  readonly child: NodeChildProcess.ChildProcess;
  readonly output: () => string;
  readonly exit: Promise<number | null>;
}

const spawnLogged = (name: string, args: string[], stdin: "ignore" | "pipe"): Started => {
  const log = NodeFS.createWriteStream(NodePath.join(out, `${name}.log`));
  const child = NodeChildProcess.spawn(process.execPath, [serverBin, ...args], {
    stdio: [stdin, "pipe", "pipe"],
    // The base dir comes from --base-dir alone.
    env: { ...process.env, CADSENSE_HOME: "" },
  });
  let output = "";
  const capture = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    log.write(chunk);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const exit = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => log.end(() => resolve(code))),
  );
  return { child, output: () => output, exit };
};

const stop = async ({ child, exit }: Started, signal: NodeJS.Signals = "SIGTERM") => {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  await exit;
};

/** Sends one RPC request over a server's WebSocket and resolves with its Exit. */
const dispatch = (port: number, command: Record<string, unknown>) =>
  new Promise<{ readonly _tag: string }>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload: command,
          headers: [],
        }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const parsed: unknown = JSON.parse(String(event.data));
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const exit = messages.find((message) => message?._tag === "Exit");
      if (exit === undefined) return;
      socket.close();
      resolve(exit.exit);
    });
    socket.addEventListener("error", () => reject(new Error(`WebSocket to port ${port} failed`)));
  });

const projectsForWorkspace = () => {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT project_id FROM projection_projects WHERE workspace_root = ? AND deleted_at IS NULL",
      )
      .all(workspace).length;
  } finally {
    db.close();
  }
};

await runE2e(out, async (run) => {
  const startServer = async (name: string) => {
    const port = await freePort();
    const server = spawnLogged(
      `server-${name}`,
      ["--port", String(port), "--base-dir", baseDir, workspace],
      "ignore",
    );
    run.defer(() => stop(server, "SIGKILL"));
    return { ...server, port };
  };
  const waitListening = (server: Started, label: string) =>
    waitFor(
      label,
      () => {
        if (server.child.exitCode !== null) throw new Error(`${label}: exited\n${server.output()}`);
        return server.output().includes("Listening on") ? true : undefined;
      },
      60_000,
    );

  // first
  const first = await startServer("first");
  await waitListening(first, "the first server to listen");
  const created = await dispatch(first.port, {
    type: "project.create",
    commandId: NodeCrypto.randomUUID(),
    projectId: NodeCrypto.randomUUID(),
    title: "first",
    workspaceRoot: workspace,
    createdAt: new Date().toISOString(),
  });
  run.check("the first server creates a project", created._tag === "Success", { created });

  // second
  const second = await startServer("second");
  const secondExit = await second.exit;
  const message = second.output();
  run.check(
    "a second server on the folder exits with the lock code",
    secondExit === SERVER_STORE_LOCKED_EXIT_CODE,
    {
      secondExit,
    },
  );
  run.check("the second server never listens", !message.includes("Listening on"), { message });
  run.check(
    "its message names the folder and the first server's PID, with no stack trace",
    message.includes(NodePath.dirname(dbPath)) &&
      message.includes(`(PID ${first.child.pid})`) &&
      !/^\s+at /m.test(message),
    { message, firstPid: first.child.pid },
  );
  run.check("the store still has one project for the folder", projectsForWorkspace() === 1, {
    projects: projectsForWorkspace(),
  });

  // mcp
  const mcp = spawnLogged("mcp-stderr", ["mcp", "--base-dir", baseDir], "pipe");
  run.defer(() => stop(mcp, "SIGKILL"));
  const replies: Array<{ id?: number; result?: { tools?: unknown[] } }> = [];
  let buffered = "";
  mcp.child.stdout?.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line.startsWith("{")) replies.push(JSON.parse(line));
    }
  });
  const send = (message: Record<string, unknown>) =>
    mcp.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "server-store-lock-e2e", version: "1" },
    },
  });
  await waitFor("mcp initialize", () => replies.find((reply) => reply.id === 1), 30_000);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  const tools = await waitFor(
    "mcp tools/list",
    () => replies.find((reply) => reply.id === 2),
    30_000,
  );
  const mcpBackendStarted = await waitFor(
    "the mcp backend to listen",
    () => {
      if (mcp.child.exitCode !== null) return false;
      return mcp.output().includes("Listening on") ? true : undefined;
    },
    60_000,
  );
  run.check(
    "cadsense mcp on the locked folder starts its backend and lists tools",
    mcpBackendStarted && (tools.result?.tools?.length ?? 0) > 0,
    { toolCount: tools.result?.tools?.length ?? 0, mcpExit: mcp.child.exitCode },
  );
  mcp.child.stdin?.end();
  await stop(mcp);

  // after-kill
  await stop(first, "SIGKILL");
  const third = await startServer("after-kill");
  await waitListening(third, "a server after the first was killed");
  run.check("a server starts on the folder after the holder is killed with SIGKILL", true, {
    pid: third.child.pid,
  });
  await stop(third);
});
