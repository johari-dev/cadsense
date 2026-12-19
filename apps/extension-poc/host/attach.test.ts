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
 * And a desktop whose server starts while the browser stays open and no page asks. The desktop
 * writes its file each time its server is ready, and the host watches for that:
 *
 * 15. The desktop's server stops and starts again on the same port with the same token (its
 *     server process crashed). The new server has no relay, the app in an open page reconnects
 *     by itself, and nothing asks the host, so the desktop reads Onshape without this browser.
 * 16. The desktop starts after the host did. Its server gets no relay until a page asks.
 * 17. The host's own log is in the folder it watches. It takes each line it writes for a new
 *     runtime file and gives the relay again, without end.
 * 18. A file the host cannot prove (another program holds its port) gets the relay and its
 *     secret when it appears, because the watch skips the checks an asked-for answer makes.
 * 19. The host sends the browser an answer nobody asked for when the file changes.
 * 20. The watch keeps the host from exiting when the browser goes (covered by 11).
 *
 * And a server that ties an operation to one browser and one Onshape account:
 *
 * 29. The host drops what the browser reports about its Onshape user, or its relay answers
 *     under an id its calls do not carry. A server that asks who the relay is cannot use it.
 *
 * And a host the browser starts for an Onshape tab, with no page that asks:
 *
 * 25. The desktop already runs, and its server gets no relay until a page asks. A sync started
 *     in the desktop app then runs on the API key, though the document is open in the browser.
 * 26. The host offers its relay before the relay listens, so the server's first call finds no
 *     socket and drops the relay for good.
 * 27. The host is let go while its first offer is still on the way (a tab that opened and closed
 *     at once). It exits without taking the relay back, and the server keeps a relay to nobody.
 * 28. The host tells the browser something at its start that nobody asked for.
 *
 * And a launcher that was written wrong:
 *
 * 21. `--runtime-file` has no path after it. The host takes the desktop's default folder instead,
 *     and the extension is on the user's real database with nothing to say so. Or it takes the
 *     argument a browser adds after the launcher's own for the path.
 *
 * And the one thing an attached host writes, its log in the desktop's data folder:
 *
 * 22. The log grows without end, in a folder the user never looks in.
 * 23. A log that cannot be written (a full disk, something else in its place) stops the host, and
 *     the page waits for an answer that never comes.
 * 24. Other users of the computer can read the log, which names Onshape documents.
 *
 * And standalone mode, which development and the end-to-end run still use:
 *
 * 14. `CADSENSE_POC_HOME` is set and the host attaches anyway: it reads a runtime file, or keeps
 *     its log somewhere other than `<home>/host.log`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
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
  options: {
    readonly anyToken?: boolean;
    readonly withoutRelayRoutes?: boolean;
    /** The port to listen on. Any free one without it. */
    readonly port?: number;
    /** Each relay call is answered only once this resolves, to hold a registration on its way. */
    readonly holdRelayCalls?: Promise<void>;
  } = {},
) {
  /**
   * Every token a request carried, and each relay registration and removal that arrived with the
   * right token. `listening` says, for each registration, whether something listened on the
   * socket it named when it arrived.
   */
  const tokens: string[] = [];
  const relayCalls: Array<{ readonly method: string; readonly body: Record<string, unknown> }> = [];
  const listening: boolean[] = [];
  /** Whether a connection to the local socket `path` can be made now. */
  const listens = (path: unknown) =>
    new Promise<boolean>((resolve) => {
      if (typeof path !== "string") return resolve(false);
      const probe = NodeNet.connect(path);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
  const server = NodeHttp.createServer((request, response) => {
    const bearer = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    tokens.push(bearer);
    const authenticated = options.anyToken === true || bearer === token;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      if (request.url === "/api/auth/session")
        return response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ authenticated }));
      if (request.url !== RELAY_PATH || options.withoutRelayRoutes)
        return response.writeHead(404).end();
      if (!authenticated) return response.writeHead(401).end();
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (request.method === "PUT") listening.push(await listens(body.socketPath));
      relayCalls.push({ method: request.method ?? "", body });
      await options.holdRelayCalls;
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("No port.");
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  cleanups.push(stop);
  return {
    httpUrl: `http://127.0.0.1:${address.port}/`,
    port: address.port,
    token,
    tokens,
    relayCalls,
    listening,
    stop,
  };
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

/** Writes the runtime file as the desktop does: a temporary file, then a rename over it. */
const publishRuntimeFile = (
  path: string,
  server: { readonly httpUrl: string; readonly token: string },
) => {
  writeRuntimeFile(`${path}.${process.pid}.tmp`, server);
  NodeFS.renameSync(`${path}.${process.pid}.tmp`, path);
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Waits until `done` holds, for at most 10 seconds. */
const until = async (done: () => boolean) => {
  for (let waited = 0; !done() && waited < 10_000; waited += 25) await sleep(25);
};

/** The id of a process that has exited. */
const deadPid = () => {
  const child = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
};

/**
 * Starts the host as a browser does, with `home` as the user's home and only the environment
 * given. `ask` sends `open_backend` and gives the host's answer. `next` waits for one more
 * message from the host. `unread` counts the messages the host sent that no one waited for. `end`
 * closes the port, as a browser that goes away does, and gives the host's exit code. `errors` is
 * what the host wrote to its standard error so far.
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
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString("utf8")));
  // A host that has exited takes no more input.
  child.stdin.on("error", () => {});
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
    unread: () => received.length,
    errors: () => errors,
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

  it("21: refuses --runtime-file with no path, and never falls back to the default", () => {
    for (const args of [
      ["--runtime-file"],
      ["--runtime-file="],
      ["--runtime-file", ""],
      // What a browser adds after the launcher's own arguments.
      ["--runtime-file", "chrome-extension://abc/"],
      ["--runtime-file", "--parent-window=0"],
    ])
      expect(() => hostMode({ CADSENSE_HOME: "/data" }, args, home)).toThrow(
        "--runtime-file needs the path of a runtime file",
      );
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
  it("21: with --runtime-file and no path, exits with an error and touches no folder", async () => {
    const home = makeHome();
    const host = startHost(home, ["--runtime-file"]);

    expect(await host.end()).not.toBe(0);
    expect(host.errors()).toContain("--runtime-file needs the path of a runtime file");
    expect(NodeFS.readdirSync(home)).toEqual([]);
  });

  it("22, 24: starts a new log when the old one passed 1 MiB, and keeps one older file", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const log = NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log");
    NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
    // Over the host's limit, with a file from a rotation before this one beside it.
    const old = "an earlier host's line\n".repeat(50_000);
    expect(old.length).toBeGreaterThan(1024 ** 2);
    NodeFS.writeFileSync(log, old);
    NodeFS.writeFileSync(`${log}.1`, "from two rotations ago\n");
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(await host.end()).toBe(0);
    expect(NodeFS.readFileSync(`${log}.1`, "utf8")).toBe(old);
    const fresh = NodeFS.readFileSync(log, "utf8");
    expect(fresh).toContain("the desktop is not running");
    expect(fresh.length).toBeLessThan(10_000);
    expect(NodeFS.statSync(log).mode & 0o777).toBe(0o600);
    // Its folder holds the two logs and nothing else.
    expect(NodeFS.readdirSync(NodePath.dirname(log)).sort()).toEqual([
      "extension-host.log",
      "extension-host.log.1",
    ]);
  });

  it("23: answers though its log cannot be written", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    // A folder where the log should be.
    NodeFS.mkdirSync(NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"), {
      recursive: true,
    });
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(await host.end()).toBe(0);
  });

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

  it("6, 7, 29: answers with the file's server, and gives it a relay that takes its calls", async () => {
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

    // The relay was registered before the answer, so the app's first Onshape read finds it. The
    // host gave it for the ask, and maybe first when it started: the same relay each time.
    expect(server.relayCalls.length).toBeGreaterThan(0);
    for (const call of server.relayCalls) expect(call).toEqual(server.relayCalls[0]);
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
      refused: "no-tab",
    });
    expect(await relayed).toEqual({ status: 503, verdict: "no-tab" });

    // 29: the server asks who the relay is. The call above carried the relay's id, and the
    // relay names the Onshape user the browser reported, once the host has read that message.
    const whoIs = () =>
      new Promise<unknown>((resolve, reject) => {
        NodeHttp.request(
          { socketPath, path: "/relay", headers: { "x-cadsense-relay-secret": secret } },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          },
        )
          .on("error", reject)
          .end();
      });
    const relayId = request.id.split(":")[0];
    expect(await whoIs()).toEqual({ id: relayId, userId: null });
    host.send({ type: "onshape_user", userId: "onshape-user-a" });
    let said = await whoIs();
    for (let tries = 0; tries < 200 && JSON.stringify(said).includes("null"); tries++) {
      await sleep(25);
      said = await whoIs();
    }
    expect(said).toEqual({ id: relayId, userId: "onshape-user-a" });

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
    // Given for the ask, and once more if the watch on the file saw the write first.
    expect(second.relayCalls.length).toBeGreaterThan(0);
    for (const call of second.relayCalls) expect(call).toEqual(first.relayCalls[0]);

    // The desktop closes: it removes its file and its server stops.
    NodeFS.rmSync(runtimeFile);
    await second.stop();
    expect(await host.ask()).toMatchObject(notRunning);
  });

  it("15, 17, 19: gives its relay to a server that starts again in the same place, unasked", async () => {
    const home = makeHome();
    const first = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    publishRuntimeFile(runtimeFile, first);
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    await host.ask();

    // The desktop's server process stops and starts again: the desktop takes its file away, and
    // writes the same one when the new server is ready.
    NodeFS.rmSync(runtimeFile);
    await first.stop();
    const again = await startDesktopServer("desktop-token", { port: first.port });
    expect(again.httpUrl).toBe(first.httpUrl);
    publishRuntimeFile(runtimeFile, again);

    await until(() => again.relayCalls.length > 0);
    expect(again.relayCalls[0]).toEqual(first.relayCalls[0]);
    // 17: and then the host is quiet, though it wrote its log into the watched folder.
    await sleep(300);
    const given = again.relayCalls.length;
    await sleep(700);
    expect(again.relayCalls).toHaveLength(given);
    expect(again.relayCalls.every((call) => call.method === "PUT")).toBe(true);
    // 19: the browser was told nothing, and an ask is still answered.
    expect(host.unread()).toBe(0);
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: again.httpUrl });
  }, 20_000);

  it("16: gives its relay to a desktop that starts after the host, unasked", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject(notRunning);

    const server = await startDesktopServer("desktop-token");
    publishRuntimeFile(runtimeFile, server);

    await until(() => server.relayCalls.length > 0);
    expect(server.relayCalls[0]?.method).toBe("PUT");
    expect(host.unread()).toBe(0);
  }, 20_000);

  it("25, 26, 28: gives its relay to a running desktop when it starts, with no page asking", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    // The browser starts the host for an Onshape tab. Nothing is sent to it.
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    await until(() => server.relayCalls.length > 0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT"]);
    // 26: the relay listened when the server heard of it.
    expect(server.listening).toEqual([true]);
    // 28: and the browser was told nothing.
    expect(host.unread()).toBe(0);
    // A page that asks later gets the same relay again.
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: server.httpUrl });
    expect(server.relayCalls[1]).toEqual(server.relayCalls[0]);
    expect(await host.end()).toBe(0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT", "PUT", "DELETE"]);
  }, 20_000);

  it("27: takes its relay back when it is let go while its first offer is on the way", async () => {
    const home = makeHome();
    const hold = Promise.withResolvers<void>();
    const server = await startDesktopServer("desktop-token", { holdRelayCalls: hold.promise });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    // The offer has reached the server, which has not answered it yet.
    await until(() => server.relayCalls.length > 0);
    // The last tab closes: the browser closes the port.
    const exited = host.end();
    // Now the server takes the relay. The host, on its way out, must take it back.
    hold.resolve();
    expect(await exited).toBe(0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
    expect(server.relayCalls[1]!.body).toEqual({
      socketPath: server.relayCalls[0]!.body.socketPath,
    });
  }, 20_000);

  it("18: gives nothing to a file it cannot prove when one appears", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject(notRunning);

    const impostor = await startDesktopServer("desktop-token", { anyToken: true });
    publishRuntimeFile(runtimeFile, impostor);

    // The host asked it, with tokens that are not the file's.
    await until(() => impostor.tokens.length > 0);
    await sleep(500);
    expect(impostor.tokens.length).toBeGreaterThan(0);
    expect(impostor.tokens).not.toContain("desktop-token");
    expect(impostor.relayCalls).toEqual([]);
  }, 20_000);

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
    // Given for the ask, and maybe first when the host started. Taken back once, at the end.
    const methods = server.relayCalls.map((call) => call.method);
    expect(methods.at(-1)).toBe("DELETE");
    expect(methods.slice(0, -1).every((method) => method === "PUT")).toBe(true);
    expect(server.relayCalls.at(-1)!.body).toEqual({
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
