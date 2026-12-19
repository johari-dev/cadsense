/**
 * What the host's tests share: a stand-in for the desktop app (a runtime file in a temporary
 * folder, and a small HTTP server that answers as the Cadsense server does), and the host started
 * as a browser starts it, spoken to in native messaging over its standard input and output.
 *
 *   const kit = useHostTestKit();      // in a test file: everything it starts goes after each test
 *   const home = kit.makeHome();
 *   const server = await kit.startDesktopServer("desktop-token");
 *   kit.writeRuntimeFile(runtimeFile, server);
 *   const host = kit.startHost(home, ["--runtime-file", runtimeFile]);
 *   await host.ask();                  // open_backend, and the host's answer
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach } from "vite-plus/test";

import {
  type ExtensionMessage,
  type Hello,
  type HostMessage,
  OWN_PROTOCOL,
} from "../src/protocol.ts";

/** The extension a test's host talks to unless told otherwise: this build's, at "1.0.0". */
export const TEST_EXTENSION: Hello = { ...OWN_PROTOCOL, minPeerVersion: "1.0.0", version: "1.0.0" };

const RELAY_PATH = "/api/onshape/session-relay";
const CREDENTIAL_PATH = "/api/auth/extension-session";

/** The host's source, which the tests run unless told to run another script. */
export const HOST_SOURCE = NodePath.join(import.meta.dirname, "host.ts");

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Waits until `done` holds, for at most 10 seconds. */
export const until = async (done: () => boolean) => {
  for (let waited = 0; !done() && waited < 10_000; waited += 25) await sleep(25);
};

/** The id of a process that has exited. */
export const deadPid = () => NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;

/** Writes the desktop's runtime file for `server`, owned by the process `pid`. */
export const writeRuntimeFile = (
  path: string,
  server: { readonly httpUrl: string; readonly token: string },
  pid = process.pid,
) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(path, JSON.stringify({ httpUrl: server.httpUrl, token: server.token, pid }));
};

/** Writes the runtime file as the desktop does: a temporary file, then a rename over it. */
export const publishRuntimeFile = (
  path: string,
  server: { readonly httpUrl: string; readonly token: string },
) => {
  writeRuntimeFile(`${path}.${process.pid}.tmp`, server);
  NodeFS.renameSync(`${path}.${process.pid}.tmp`, path);
};

/** Registers an `afterEach` that stops and removes all the kit started in a test. */
export function useHostTestKit() {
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
   * A stand-in for the desktop's server, with `token` as its bearer token. `anyToken` makes it
   * say yes to every token, as a program that is not a Cadsense server might.
   * `withoutRelayRoutes` makes it a server from before the relay routes, and
   * `withoutCredentialRoute` one that issues the extension's pages no credential. It issues each
   * page credential as `page-<n>`, and accepts it until it is revoked.
   */
  async function startDesktopServer(
    token: string,
    options: {
      readonly anyToken?: boolean;
      readonly withoutRelayRoutes?: boolean;
      readonly withoutCredentialRoute?: boolean;
      /** The port to listen on. Any free one without it. */
      readonly port?: number;
      /** Each relay call is answered only once this resolves, to hold a registration on its way. */
      readonly holdRelayCalls?: Promise<void>;
      /** Each issue of a page credential is answered only once this resolves. */
      readonly holdIssues?: Promise<void>;
      /** Never answer a DELETE (a revocation or a relay's removal): it is recorded, and hangs. */
      readonly hangDeletes?: boolean;
    } = {},
  ) {
    /**
     * Every token a request carried, and each relay registration and removal that arrived with
     * the right token. `listening` says, for each registration, whether something listened on
     * the socket it named when it arrived. `issued` and `revoked` are the page credentials'
     * session ids, and `pageTokens` their tokens, by session id. `revocations` is each session id
     * a revocation named as it arrived, answered or not.
     */
    const tokens: string[] = [];
    const revocations: string[] = [];
    /** When each issue of a page credential arrived, before it is answered. */
    const issuesAsked: number[] = [];
    const relayCalls: Array<{ readonly method: string; readonly body: Record<string, unknown> }> =
      [];
    const listening: boolean[] = [];
    const pageTokens = new Map<string, string>();
    const issued: string[] = [];
    const revoked: string[] = [];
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
      const isPage = [...pageTokens.values()].includes(bearer);
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        if (request.url === "/api/auth/session")
          return response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ authenticated: authenticated || isPage }));
        // The server's descriptor needs no token. It says the server's version.
        if (request.url === "/.well-known/cadsense/environment")
          return response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ serverVersion: "1.0.0" }));
        const body = () =>
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (request.url === CREDENTIAL_PATH && !options.withoutCredentialRoute) {
          if (!authenticated) return response.writeHead(isPage ? 403 : 401).end();
          if (request.method === "DELETE") {
            const { sessionId } = body();
            if (typeof sessionId === "string") revocations.push(sessionId);
            if (options.hangDeletes) return;
            if (typeof sessionId === "string" && pageTokens.delete(sessionId))
              revoked.push(sessionId);
            return response.writeHead(204).end();
          }
          issuesAsked.push(Date.now());
          await options.holdIssues;
          const sessionId = `session-${issued.length + 1}`;
          pageTokens.set(sessionId, `page-${issued.length + 1}`);
          issued.push(sessionId);
          return response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              token: pageTokens.get(sessionId),
              sessionId,
              idleTimeoutMs: 600_000,
            }),
          );
        }
        if (request.url !== RELAY_PATH || options.withoutRelayRoutes)
          return response.writeHead(404).end();
        if (!authenticated) return response.writeHead(isPage ? 403 : 401).end();
        const relay = body();
        if (request.method === "PUT") listening.push(await listens(relay.socketPath));
        relayCalls.push({ method: request.method ?? "", body: relay });
        if (options.hangDeletes && request.method === "DELETE") return;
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
      issued,
      revoked,
      revocations,
      issuesAsked,
      stop,
    };
  }

  /**
   * Starts the host as a browser does, with `home` as the user's home and only the environment
   * given. `script` is what node runs: the host's source unless told otherwise. As a current
   * background does, it first sends `hello` with this build's protocol, as `extension` (an
   * extension of version "1.0.0" unless given); with `extension: null` it sends none, as an
   * extension from before the handshake. The host's own `hello` is kept apart (`hostHello`), so
   * `next` and `ask` see what comes after it.
   *
   * `ask` sends `open_backend` and gives the host's answer. `next` waits for one more message
   * from the host. `unread` counts the messages the host sent that no one waited for. `end`
   * closes the port, as a browser that goes away does, and gives the host's exit code. `errors`
   * is what the host wrote to its standard error so far, and `stray` what it wrote to its
   * standard output that is no native message.
   */
  function startHost(
    home: string,
    args: ReadonlyArray<string>,
    env: Record<string, string> = {},
    options: {
      readonly script?: string;
      readonly cwd?: string;
      readonly extension?: Hello | null;
    } = {},
  ) {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [options.script ?? HOST_SOURCE, ...args],
      {
        env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...env },
        stdio: ["pipe", "pipe", "pipe"],
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
    );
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
    const hello = Promise.withResolvers<Extract<HostMessage, { type: "hello" }>>();
    let stray = "";
    let buffered: Buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
        const length = buffered.readUInt32LE(0);
        const text = buffered.subarray(4, 4 + length).toString("utf8");
        buffered = buffered.subarray(4 + length);
        let message: HostMessage;
        try {
          message = JSON.parse(text) as HostMessage;
        } catch {
          stray += text;
          continue;
        }
        if (message.type === "hello") {
          hello.resolve(message);
          continue;
        }
        const waiter = waiting.shift();
        if (waiter) waiter(message);
        else received.push(message);
      }
    });
    /** Sends `message` as it is, whatever its shape: what a newer extension might send. */
    const sendRaw = (message: unknown) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([header, body]));
    };
    const send = (message: ExtensionMessage) => {
      const body = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      child.stdin.write(Buffer.concat([header, body]));
    };
    const extension = options.extension === undefined ? TEST_EXTENSION : options.extension;
    if (extension !== null) send({ type: "hello", ...extension });
    const next = () =>
      new Promise<HostMessage>((resolve, reject) => {
        const ready = received.shift();
        if (ready) return resolve(ready);
        const timer = setTimeout(
          () => reject(new Error("The host sent nothing for 20 s.")),
          20_000,
        );
        waiting.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    return {
      send,
      sendRaw,
      next,
      /** The host's `hello`, once it has said it. */
      hostHello: () => hello.promise,
      unread: () => received.length,
      /** The messages the host sent that no one waited for, still unread. */
      unreadMessages: () => [...received],
      errors: () => errors,
      stray: () => stray,
      /** Sends `open_backend`, with the credential a page already has if given. */
      ask: (credential?: string) => {
        send({ type: "open_backend", ...(credential === undefined ? {} : { credential }) });
        return next();
      },
      end: () => {
        child.stdin.end();
        return exited;
      },
    };
  }

  return { makeHome, startDesktopServer, startHost, cleanups };
}
