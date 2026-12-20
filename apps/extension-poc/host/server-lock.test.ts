/**
 * Ways `server-lock.ts` could fail, written before the code. The lock decides which host runs the
 * one server of a data directory, and which server another host hands its pages, with the token.
 *
 * Taking the lock:
 *
 *  1. Two hosts both take over a lock a killed host left, and both start a server on one
 *     database.
 *  2. A lock whose host is gone is never taken over, so no server starts again.
 *  3. A lock whose process id now belongs to another user's process (the signal fails with EPERM)
 *     counts as a running host, and blocks every start.
 *  4. A host that died while it took a lock over leaves the takeover marker, and blocks every
 *     later takeover.
 *  5. A lock file that was created and never written counts as held forever.
 *  6. A host waits forever on a running host whose server never answers.
 *  7. The lock can be read by other users. It holds the server's token.
 *
 * Using another host's server:
 *
 *  8. The port in the lock now belongs to a program that accepts any token. The host takes it
 *     for the server, and sends it the real token.
 *  9. The server in the lock no longer accepts the token (it is another server, or a new one),
 *     and the host hands it out anyway.
 * 10. The lock names a server that is not on this machine, and the host sends the token there.
 * 11. A server that answers nothing, or not JSON, counts as proven.
 * 13. The owning host started its server again, on a new port with a new token. A host that
 *     reused the old one keeps handing out the old address and token, because the lock's new
 *     server answers.
 *
 * Giving the lock up:
 *
 * 12. A host removes a lock that another host has taken since.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  claimServerLock,
  lockedServerAnswers,
  provesToken,
  recordServer,
  releaseServerLock,
} from "./server-lock.ts";

/** Windows has no file modes and no EPERM on a signal, so those checks run elsewhere. */
const onWindows = typeof process.getuid !== "function";

const directories: string[] = [];
const servers: NodeHttp.Server[] = [];
const children: NodeChildProcess.ChildProcess[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const child of children.splice(0)) child.kill();
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

const baseDir = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-lock-test-"));
  directories.push(directory);
  return directory;
};
const lockPath = (directory: string) => NodePath.join(directory, "extension-host.lock");
const writeLock = (directory: string, lock: unknown) =>
  NodeFS.writeFileSync(lockPath(directory), JSON.stringify(lock));

/** The id of a process that has just exited. */
const deadPid = () => {
  const child = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
};

/**
 * A stand-in for the server's session endpoint. `answer` decides what it says to each
 * bearer token. `seen` lists the tokens it was sent.
 */
const sessionServer = async (answer: (token: string) => unknown) => {
  const seen: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    seen.push(token);
    const body = answer(token);
    if (body === undefined) return response.writeHead(500).end();
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(typeof body === "string" ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return { httpUrl: `http://127.0.0.1:${port}/`, seen };
};

const TOKEN = "the-real-token";

describe("provesToken", () => {
  it("accepts a server that authenticates its token and no other", async () => {
    const { httpUrl, seen } = await sessionServer((token) => ({ authenticated: token === TOKEN }));
    expect(await provesToken({ httpUrl, token: TOKEN })).toBe(true);
    // The wrong token goes first.
    expect(seen.at(-1)).toBe(TOKEN);
    expect(seen).toHaveLength(2);
  });

  it("8: refuses a program that accepts any token, and never sends it the real one", async () => {
    const { httpUrl, seen } = await sessionServer(() => ({ authenticated: true }));
    expect(await provesToken({ httpUrl, token: TOKEN })).toBe(false);
    expect(seen).not.toContain(TOKEN);
  });

  it("9: refuses a server that does not accept the token", async () => {
    const { httpUrl } = await sessionServer(() => ({ authenticated: false }));
    expect(await provesToken({ httpUrl, token: TOKEN })).toBe(false);
  });

  it("10: refuses a server that is not on this machine, without calling it", async () => {
    const { httpUrl, seen } = await sessionServer((token) => ({ authenticated: token === TOKEN }));
    const port = new URL(httpUrl).port;
    for (const elsewhere of [
      `http://localhost:${port}/`,
      `https://127.0.0.1:${port}/`,
      `http://127.0.0.1.example:${port}/`,
      `http://user@127.0.0.1:${port}/`,
      "http://example.com/",
      "not an address",
    ])
      expect(await provesToken({ httpUrl: elsewhere, token: TOKEN })).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it("11: refuses a server that fails, answers something else, or is not there", async () => {
    const failing = await sessionServer(() => undefined);
    expect(await provesToken({ httpUrl: failing.httpUrl, token: TOKEN })).toBe(false);
    const garbled = await sessionServer(() => "<html>");
    expect(await provesToken({ httpUrl: garbled.httpUrl, token: TOKEN })).toBe(false);
    const other = await sessionServer(() => ({ ok: true }));
    expect(await provesToken({ httpUrl: other.httpUrl, token: TOKEN })).toBe(false);
    const gone = await sessionServer(() => ({}));
    servers.pop()?.close();
    expect(await provesToken({ httpUrl: gone.httpUrl, token: TOKEN })).toBe(false);
  });
});

describe("claimServerLock", () => {
  it("takes a free directory, and keeps the lock to this user", async () => {
    const directory = baseDir();
    expect(await claimServerLock(directory)).toBeNull();
    const lock = JSON.parse(NodeFS.readFileSync(lockPath(directory), "utf8")) as { pid: number };
    expect(lock.pid).toBe(process.pid);
    // 7
    if (!onWindows) expect(NodeFS.statSync(lockPath(directory)).mode & 0o077).toBe(0);
    recordServer(directory, { httpUrl: "http://127.0.0.1:1/", token: TOKEN });
    if (!onWindows) expect(NodeFS.statSync(lockPath(directory)).mode & 0o077).toBe(0);
  });

  it("2: takes over the lock of a host that is gone", async () => {
    const directory = baseDir();
    writeLock(directory, {
      pid: deadPid(),
      server: { httpUrl: "http://127.0.0.1:1/", token: TOKEN },
    });
    expect(await claimServerLock(directory)).toBeNull();
    expect(JSON.parse(NodeFS.readFileSync(lockPath(directory), "utf8"))).toEqual({
      pid: process.pid,
    });
  });

  // Process 1 belongs to root, so a signal to it fails with EPERM for anyone else.
  it.skipIf(onWindows || process.getuid?.() === 0)(
    "3: takes over a lock whose process id belongs to another user's process",
    async () => {
      const directory = baseDir();
      writeLock(directory, { pid: 1 });
      expect(await claimServerLock(directory, { timeoutMs: 500 })).toBeNull();
    },
  );

  it("1: leaves a stale lock alone while another host is taking it over", async () => {
    const directory = baseDir();
    const stale = { pid: deadPid() };
    writeLock(directory, stale);
    // Another host is inside its takeover right now.
    NodeFS.writeFileSync(`${lockPath(directory)}.takeover`, "1");
    await expect(claimServerLock(directory, { timeoutMs: 600 })).rejects.toThrow(/holds/);
    expect(JSON.parse(NodeFS.readFileSync(lockPath(directory), "utf8"))).toEqual(stale);
    // That host finished and took the lock: this one must find it held, not stale.
    NodeFS.rmSync(`${lockPath(directory)}.takeover`);
    expect(await claimServerLock(directory)).toBeNull();
  });

  it("4: clears a takeover marker a dead host left", async () => {
    const directory = baseDir();
    writeLock(directory, { pid: deadPid() });
    const marker = `${lockPath(directory)}.takeover`;
    NodeFS.writeFileSync(marker, "1");
    const old = new Date(Date.now() - 60_000);
    NodeFS.utimesSync(marker, old, old);
    expect(await claimServerLock(directory, { timeoutMs: 5_000 })).toBeNull();
    expect(NodeFS.existsSync(marker)).toBe(false);
  });

  it("5: takes a lock file that was created and never written", async () => {
    const directory = baseDir();
    NodeFS.writeFileSync(lockPath(directory), "");
    const old = new Date(Date.now() - 60_000);
    NodeFS.utimesSync(lockPath(directory), old, old);
    expect(await claimServerLock(directory, { timeoutMs: 5_000 })).toBeNull();
  });

  it("6, 8: fails on a running host whose port a program that accepts any token holds", async () => {
    const directory = baseDir();
    const { httpUrl, seen } = await sessionServer(() => ({ authenticated: true }));
    // This process stands in for the running host.
    writeLock(directory, { pid: process.pid, server: { httpUrl, token: TOKEN } });
    await expect(claimServerLock(directory, { timeoutMs: 600 })).rejects.toThrow(/holds/);
    expect(await lockedServerAnswers(directory, { httpUrl, token: TOKEN })).toBe(false);
    expect(seen).not.toContain(TOKEN);
  });

  it("hands over a running host's server once it proves its token", async () => {
    const directory = baseDir();
    const { httpUrl } = await sessionServer((token) => ({ authenticated: token === TOKEN }));
    writeLock(directory, { pid: process.pid, server: { httpUrl, token: TOKEN } });
    const reused = await claimServerLock(directory);
    expect(reused).toEqual({ httpUrl, token: TOKEN });
    expect(await lockedServerAnswers(directory, { httpUrl, token: TOKEN })).toBe(true);
    // 9: the same port, and the server there no longer accepts the lock's token.
    const older = { httpUrl, token: "an-older-token" };
    writeLock(directory, { pid: process.pid, server: older });
    expect(await lockedServerAnswers(directory, older)).toBe(false);
  });

  it("13: a reused server stops counting once the owner has started another", async () => {
    const directory = baseDir();
    const first = await sessionServer((token) => ({ authenticated: token === TOKEN }));
    const reused = { httpUrl: first.httpUrl, token: TOKEN };
    writeLock(directory, { pid: process.pid, server: reused });
    expect(await claimServerLock(directory)).toEqual(reused);
    // The owner's server died, and it started another on a new port with a new token.
    const second = await sessionServer((token) => ({ authenticated: token === "a-new-token" }));
    const restarted = { httpUrl: second.httpUrl, token: "a-new-token" };
    writeLock(directory, { pid: process.pid, server: restarted });
    // The old one still listens here, which is the hard case: only the lock says it is over.
    expect(await lockedServerAnswers(directory, reused)).toBe(false);
    // Claiming again gives the new one.
    expect(await claimServerLock(directory)).toEqual(restarted);
    expect(await lockedServerAnswers(directory, restarted)).toBe(true);
  });

  it("12: gives up only its own lock", async () => {
    const directory = baseDir();
    const sleeper = NodeChildProcess.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    children.push(sleeper);
    writeLock(directory, { pid: sleeper.pid });
    releaseServerLock(directory);
    expect(NodeFS.existsSync(lockPath(directory))).toBe(true);
    writeLock(directory, { pid: process.pid });
    releaseServerLock(directory);
    expect(NodeFS.existsSync(lockPath(directory))).toBe(false);
  });

  it("1: of many hosts racing for one stale lock, exactly one takes it", async () => {
    const module = NodePath.join(import.meta.dirname, "server-lock.ts");
    const racer = `
      const [directory, startAt] = process.argv.slice(1);
      const { claimServerLock } = await import(${JSON.stringify(module)});
      while (Date.now() < Number(startAt)) {}
      const result = await claimServerLock(directory, { timeoutMs: 1500 }).then(
        (server) => (server === null ? "owner" : "attached"),
        () => "held",
      );
      process.stdout.write(result);
      // An owner stays, as a host does, so the others see a running host.
      if (result === "owner") setTimeout(() => {}, 60000);
    `;
    for (let round = 0; round < 3; round++) {
      const directory = baseDir();
      writeLock(directory, { pid: deadPid() });
      const startAt = Date.now() + 1_500;
      const results = await Promise.all(
        Array.from({ length: 8 }, () => {
          const child = NodeChildProcess.spawn(
            process.execPath,
            ["--input-type=module", "-e", racer, directory, String(startAt)],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          children.push(child);
          return new Promise<string>((resolve) =>
            child.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString())),
          );
        }),
      );
      expect(results.filter((result) => result === "owner")).toHaveLength(1);
      expect(results.filter((result) => result === "held")).toHaveLength(7);
      for (const child of children.splice(0)) child.kill();
    }
  }, 60_000);
});
