/**
 * The host's attach mode, through the real host: each test starts `host.ts` as a browser does,
 * speaks native messaging to it over its standard input and output, and stands in for the desktop
 * app with a runtime file in a temporary folder and a small HTTP server that answers as the
 * Cadsense server does (`/api/auth/session` and the session relay routes).
 *
 * Ways attach mode could fail, written before the code:
 *
 *  1. With no runtime file the host starts a server of its own, and the extension and the desktop
 *     app are two databases again. Or it never answers, and the page spins for good.
 *  2. The desktop crashed and left its file: the host hands the page the address of a server that
 *     is gone, and the page frames nothing.
 *  3. The file's process runs, but another program now holds the port and says yes to any token.
 *     The host sends it the real token.
 *  4. The file's token is not the server's (a file from before a restart). The host answers with
 *     it, and the app loads and then fails every call.
 *  5. The server does not answer at all, and the host answers with its address anyway.
 *  6. With a good file the host answers some other address or token than the file's.
 *  7. The host never gives the server its relay, or gives it a secret its own relay refuses, so
 *     the desktop's server cannot read Onshape through this browser.
 *  8. The desktop restarted on a new port with a new token while the browser stayed open. The
 *     host keeps answering the old server, or does not give the new one its relay.
 *  9. The desktop closed while the browser stayed open, and the host still answers its address.
 * 10. A server that has no relay routes (an older desktop) makes the host fail, though the app
 *     itself would work.
 * 11. The host exits without taking its relay back, or hangs at exit when the server is gone.
 * 12. The runtime file is looked for in the wrong place: not where `--runtime-file` says, or not
 *     under `CADSENSE_HOME` or `~/.cadsense`.
 * 13. The server's token or the relay's secret is written to the host's log.
 *
 * And standalone mode, which development and the end-to-end run still use:
 *
 * 14. `CADSENSE_POC_HOME` is set and the host attaches anyway: it reads a runtime file, or keeps
 *     its log somewhere other than `<home>/host.log`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { ExtensionMessage, HostMessage } from "../src/protocol.ts";
import { hostMode } from "./attach.ts";

const hostPath = NodePath.join(import.meta.dirname, "host.ts");
const RELAY_PATH = "/api/onshape/session-relay";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A new folder that stands in for the user's home. Nothing outside it is read or written. */
const makeHome = () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-attach-test-"));
  cleanups.push(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  return home;
};

/**
 * A stand-in for the desktop's server, with `token` as its bearer token. `anyToken` makes it say
 * yes to every token, as a program that is not a Cadsense server might. `withoutRelayRoutes`
 * makes it a server from before the relay routes.
 */
async function startDesktopServer(
  token: string,
  options: { readonly anyToken?: boolean; readonly withoutRelayRoutes?: boolean } = {},
) {
  /** Every token a request carried, and each relay registration and removal that was accepted. */
  const tokens: string[] = [];
  const relayCalls: Array<{ readonly method: string; readonly body: Record<string, unknown> }> = [];
  const server = NodeHttp.createServer((request, response) => {
    const bearer = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    tokens.push(bearer);
    const authenticated = options.anyToken === true || bearer === token;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/api/auth/session")
        return response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ authenticated }));
      if (request.url !== RELAY_PATH || options.withoutRelayRoutes)
        return response.writeHead(404).end();
      if (!authenticated) return response.writeHead(401).end();
      relayCalls.push({
        method: request.method ?? "",
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
      });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("No port.");
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  cleanups.push(stop);
  return { httpUrl: `http://127.0.0.1:${address.port}/`, token, tokens, relayCalls, stop };
}

/** Writes the desktop's runtime file for `server`, owned by the process `pid`. */
const writeRuntimeFile = (
  path: string,
  server: { readonly httpUrl: string; readonly token: string },
  pid = process.pid,
) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(path, JSON.stringify({ httpUrl: server.httpUrl, token: server.token, pid }));
};

/** The id of a process that has exited. */
const deadPid = () => {
  const child = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
};

/**
 * Starts the host as a browser does, with `home` as the user's home and only the environment
 * given. `ask` sends `open_backend` and gives the host's answer. `next` waits for one more
 * message from the host. `end` closes the port, as a browser that goes away does, and gives the
 * host's exit code.
 */
function startHost(home: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) {
  const child = NodeChildProcess.spawn(process.execPath, [hostPath, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  cleanups.push(async () => {
    child.kill();
    await exited;
  });
  const received: HostMessage[] = [];
  const waiting: Array<(message: HostMessage) => void> = [];
  let buffered: Buffer = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
      const length = buffered.readUInt32LE(0);
      const message = JSON.parse(buffered.subarray(4, 4 + length).toString("utf8")) as HostMessage;
      buffered = buffered.subarray(4 + length);
      const waiter = waiting.shift();
      if (waiter) waiter(message);
      else received.push(message);
    }
  });
  const send = (message: ExtensionMessage) => {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([header, body]));
  };
  const next = () =>
    new Promise<HostMessage>((resolve, reject) => {
      const ready = received.shift();
      if (ready) return resolve(ready);
      const timer = setTimeout(() => reject(new Error("The host sent nothing for 20 s.")), 20_000);
      waiting.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  return {
    send,
    next,
    ask: () => {
      send({ type: "open_backend" });
      return next();
    },
    end: () => {
      child.stdin.end();
      return exited;
    },
  };
}

const notRunning = { type: "backend_failed", reason: "desktop_not_running" };

describe("where the host looks for the desktop's runtime file", () => {
  const home = NodePath.join(NodePath.sep, "home", "user");

  it("12: takes the launcher's --runtime-file, in either spelling", () => {
    const file = NodePath.join(NodePath.sep, "work tree", ".cadsense", "runtime", "server.json");
    expect(hostMode({}, ["--runtime-file", file], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
    expect(hostMode({}, [`--runtime-file=${file}`], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
    // What a browser adds to the host's arguments is not a path.
    expect(hostMode({}, ["chrome-extension://abc/", "--runtime-file", file], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
  });

  it("12: else looks under CADSENSE_HOME, else under ~/.cadsense", () => {
    expect(hostMode({ CADSENSE_HOME: NodePath.join(NodePath.sep, "data") }, [], home)).toEqual({
      kind: "attach",
      runtimeFile: NodePath.join(NodePath.sep, "data", "runtime", "server.json"),
    });
    expect(hostMode({ CADSENSE_HOME: "  " }, ["chrome-extension://abc/"], home)).toEqual({
      kind: "attach",
      runtimeFile: NodePath.join(home, ".cadsense", "runtime", "server.json"),
    });
  });

  it("14: is standalone exactly when CADSENSE_POC_HOME is set, whatever else is", () => {
    const pocHome = NodePath.join(NodePath.sep, "poc");
    expect(
      hostMode(
        { CADSENSE_POC_HOME: pocHome, CADSENSE_HOME: "/data" },
        ["--runtime-file", "/x"],
        home,
      ),
    ).toEqual({ kind: "standalone", home: pocHome });
    expect(hostMode({ CADSENSE_POC_HOME: "" }, [], home).kind).toBe("attach");
  });
});

describe("the host in attach mode", () => {
  it("1: with no runtime file, says the desktop is not running and starts no server", async () => {
    const home = makeHome();
    const host = startHost(home, []);

    expect(await host.ask()).toMatchObject(notRunning);
    // It looked where the desktop app keeps its file by default, and made no data folder of the
    // kind a server of its own would need.
    expect(
      NodeFS.existsSync(NodePath.join(home, ".cadsense", "runtime", "extension-host.log")),
    ).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(home, ".cadsense-extension-poc"))).toBe(false);
    expect(await host.end()).toBe(0);
  });

  it("2: with a file whose desktop is gone, says not running and asks its server nothing", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server, deadPid());
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(server.tokens).toEqual([]);
  });

  it("3: never sends the token to a program that accepts any token", async () => {
    const home = makeHome();
    const impostor = await startDesktopServer("desktop-token", { anyToken: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, impostor);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(impostor.tokens.length).toBeGreaterThan(0);
    expect(impostor.tokens).not.toContain("desktop-token");
    expect(impostor.relayCalls).toEqual([]);
  });

  it("4, 5: says not running for a token the server refuses, and for a server that is down", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, { httpUrl: server.httpUrl, token: "a-token-from-before" });
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(server.relayCalls).toEqual([]);

    writeRuntimeFile(runtimeFile, server);
    await server.stop();
    expect(await host.ask()).toMatchObject(notRunning);
  });

  it("6, 7: answers with the file's server, and gives it a relay that takes its calls", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base dir & %x%", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toEqual({
      type: "backend",
      httpUrl: server.httpUrl,
      token: "desktop-token",
    });

    // The relay was registered before the answer, so the app's first Onshape read finds it.
    expect(server.relayCalls).toHaveLength(1);
    const { method, body } = server.relayCalls[0]!;
    expect(method).toBe("PUT");
    expect(Object.keys(body).sort()).toEqual(["secret", "socketPath"]);
    const { socketPath, secret } = body;
    if (typeof socketPath !== "string" || typeof secret !== "string")
      throw new Error("The registration is not a socket path and a secret.");

    // The server's side of one relayed call: the host passes it to the browser, which has no
    // Onshape tab here.
    const relayed = new Promise<{ status: number; verdict: unknown }>((resolve, reject) => {
      NodeHttp.request(
        {
          socketPath,
          path: `/?url=${encodeURIComponent("https://cad.onshape.com/api/v17/users/sessioninfo")}`,
          headers: { "x-cadsense-relay-secret": secret },
        },
        (response) => {
          response.resume();
          resolve({
            status: response.statusCode ?? 0,
            verdict: response.headers["x-cadsense-relay"],
          });
        },
      )
        .on("error", reject)
        .end();
    });
    const request = await host.next();
    expect(request).toMatchObject({
      type: "onshape_request",
      method: "GET",
      url: "https://cad.onshape.com/api/v17/users/sessioninfo",
    });
    if (request.type !== "onshape_request") throw new Error("Not an Onshape call.");
    host.send({
      type: "onshape_response",
      id: request.id,
      status: 0,
      contentType: null,
      retryAfter: null,
      noTab: true,
    });
    expect(await relayed).toEqual({ status: 503, verdict: "no-tab" });

    // 13: the log beside the runtime file names the server, and neither of its secrets.
    const log = NodeFS.readFileSync(
      NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"),
      "utf8",
    );
    expect(log).toContain(server.httpUrl);
    expect(log).not.toContain("desktop-token");
    expect(log).not.toContain(secret);
  });

  it("8, 9: follows the desktop to a new server, and notices when it closes", async () => {
    const home = makeHome();
    const first = await startDesktopServer("first-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, first);
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: first.httpUrl });

    // The desktop restarts its server: a new port and a new token.
    await first.stop();
    const second = await startDesktopServer("second-token");
    writeRuntimeFile(runtimeFile, second);
    expect(await host.ask()).toEqual({
      type: "backend",
      httpUrl: second.httpUrl,
      token: "second-token",
    });
    expect(second.relayCalls.map((call) => call.method)).toEqual(["PUT"]);
    expect(second.relayCalls[0]!.body.socketPath).toBe(first.relayCalls[0]!.body.socketPath);

    // The desktop closes: it removes its file and its server stops.
    NodeFS.rmSync(runtimeFile);
    await second.stop();
    expect(await host.ask()).toMatchObject(notRunning);
  });

  it("10: still answers when the server has no relay routes", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token", { withoutRelayRoutes: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: server.httpUrl });
  });

  it("11: takes its relay back when the browser goes, and exits without the server too", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const leaving = startHost(home, ["--runtime-file", runtimeFile]);
    await leaving.ask();

    expect(await leaving.end()).toBe(0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
    expect(server.relayCalls[1]!.body).toEqual({
      socketPath: server.relayCalls[0]!.body.socketPath,
    });

    const orphan = startHost(home, ["--runtime-file", runtimeFile]);
    await orphan.ask();
    await server.stop();
    expect(await orphan.end()).toBe(0);
  });
});

describe("the host in standalone mode", () => {
  it("14: with CADSENSE_POC_HOME, keeps its own data folder and never looks for the desktop", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, ".cadsense", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const pocHome = NodePath.join(home, "poc-home");
    const host = startHost(home, ["--runtime-file", runtimeFile], { CADSENSE_POC_HOME: pocHome });

    // No `open_backend` here: that starts the real Cadsense server, which the end-to-end run does.
    // The host writes its first log line once its relay listens.
    const hostLog = NodePath.join(pocHome, "host.log");
    const started = /host started in standalone mode, relay at /;
    for (let waited = 0; waited < 20_000; waited += 100) {
      if (NodeFS.existsSync(hostLog) && started.test(NodeFS.readFileSync(hostLog, "utf8"))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(NodeFS.readFileSync(hostLog, "utf8")).toMatch(started);
    expect(await host.end()).toBe(0);
    expect(NodeFS.statSync(pocHome).mode & 0o777).toBe(0o700);
    expect(
      NodeFS.existsSync(NodePath.join(home, ".cadsense", "runtime", "extension-host.log")),
    ).toBe(false);
    expect(server.tokens).toEqual([]);
  });
});
