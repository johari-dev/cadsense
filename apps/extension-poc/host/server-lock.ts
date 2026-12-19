/**
 * PROTOTYPE. For the host's standalone mode (`host.ts`), and `provesToken` for both modes. One
 * Cadsense server per data directory. A lock file in the directory names the host
 * that owns the server, and the server once it is ready, so a second host on the same directory
 * uses the first one's server and never starts a second on the same database.
 *
 *   const other = await claimServerLock(baseDir);
 *   // null: this process owns the directory and starts the server, then:
 *   recordServer(baseDir, server);
 *   // or `other`: the running server of the host that owns it. Later:
 *   await lockedServerAnswers(baseDir, other)   // whether that server is still the one to use
 *   releaseServerLock(baseDir);          // when this process owned it and its server is gone
 *
 * Hidden behind that:
 *
 * - Taking the lock is atomic. A new lock is created exclusively. A lock a killed host left is
 *   removed only inside a takeover, which one host at a time can be in, so two hosts cannot both
 *   take the same stale lock.
 * - Another host's server is used only after `provesToken`: the lock alone is not trusted.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as Schema from "effect/Schema";

import { writeFileAtomic } from "./files.ts";

/** Where a server listens, and the bearer token it requires on every call. */
export const Server = Schema.Struct({ httpUrl: Schema.String, token: Schema.String });
export type Server = typeof Server.Type;

/** How long a host waits for the host that holds the lock to have its server ready. */
const CLAIM_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
/** A lock file this old with nothing in it was left by a host that died while creating it. */
const UNWRITTEN_LOCK_MS = 2_000;
/** A takeover is a few file calls. A marker this old was left by a host that died inside one. */
const TAKEOVER_STALE_MS = 10_000;

// --- Proving a server ----------------------------------------------------------------------------

const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ authenticated: Schema.Boolean }));

/**
 * What the server at `httpUrl` says of `token` on its session endpoint: authenticated or not, or
 * null when it gives no such answer. Each call gets two seconds, because a server still starting
 * can accept the connection and not answer.
 */
export const sessionFor = (httpUrl: string, token: string) =>
  fetch(new URL("api/auth/session", httpUrl), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  }).then(
    async (response) => {
      if (!response.ok) return null;
      const session = decodeSession(await response.json().catch(() => null));
      return session._tag === "Some" ? session.value.authenticated : null;
    },
    () => null,
  );

const decodeDescriptor = Schema.decodeUnknownOption(
  Schema.Struct({ serverVersion: Schema.String }),
);

/**
 * The version the server at `httpUrl` says it is, on its environment descriptor, which needs no
 * token. Null when it says none in two seconds.
 */
export const serverVersionOf = (httpUrl: string) =>
  fetch(new URL(".well-known/cadsense/environment", httpUrl), {
    signal: AbortSignal.timeout(2_000),
  }).then(
    async (response) => {
      const descriptor = decodeDescriptor(
        response.ok ? await response.json().catch(() => null) : null,
      );
      return descriptor._tag === "Some" ? descriptor.value.serverVersion : null;
    },
    () => null,
  );

/** Whether `httpUrl` is a server of this machine, as `backend.ts` writes one. */
const isLoopback = (httpUrl: string) => {
  if (!URL.canParse(httpUrl)) return false;
  const url = new URL(httpUrl);
  return url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.username && !url.password;
};

/**
 * Whether `server` is a Cadsense server on this machine that requires its token: it refuses a
 * random token, then accepts its own. A program that accepts any token, or a server started with
 * no token, fails the first call, so the real token is never sent to it.
 */
export const provesToken = async ({ httpUrl, token }: Server) =>
  isLoopback(httpUrl) &&
  (await sessionFor(httpUrl, NodeCrypto.randomBytes(32).toString("base64url"))) === false &&
  (await sessionFor(httpUrl, token)) === true;

// --- The lock file -------------------------------------------------------------------------------

/** The lock file's content: the host that owns the directory, and its server once that is ready. */
const Lock = Schema.fromJsonString(
  Schema.Struct({ pid: Schema.Number, server: Schema.optionalKey(Server) }),
);
const decodeLock = Schema.decodeUnknownOption(Lock);
const encodeLock = Schema.encodeSync(Lock);

const lockPath = (baseDir: string) => NodePath.join(baseDir, "extension-host.lock");

const errorCode = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;

/**
 * Whether a process of this user has that id. A process the signal may not reach (EPERM) is
 * another user's, so it is not a host of this user's directory: its id was reused.
 */
export const processRuns = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The lock as it is now, or null when there is none or it is not whole. */
const readLock = (path: string) => {
  try {
    const lock = decodeLock(NodeFS.readFileSync(path, "utf8"));
    return lock._tag === "Some" ? lock.value : null;
  } catch {
    return null;
  }
};

const mtime = (path: string) => {
  try {
    return NodeFS.statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/** Creates `path` with `data` if nothing is there. False when something is. */
const createExclusive = (path: string, data: string) => {
  try {
    NodeFS.writeFileSync(path, data, { flag: "wx", mode: 0o600 });
    return true;
  } catch (cause) {
    if (errorCode(cause) !== "EEXIST") throw cause;
    return false;
  }
};

/**
 * Replaces the lock at `path` with this process's, if its host is gone. True when this process
 * now holds the lock.
 *
 * Only a host that created the takeover marker removes a lock, and it reads the lock again once
 * it has the marker. So the lock it removes is the stale one: a running host never removes its
 * own lock here, and no other host can remove or replace it meanwhile. Everything inside is
 * synchronous, so the marker is held for a few file calls.
 */
const takeOverStale = (path: string) => {
  const marker = `${path}.takeover`;
  if (!createExclusive(marker, String(process.pid))) {
    // Left by a host that died inside a takeover. Renamed aside first, so that of several hosts
    // that see it, one removes it.
    if (Date.now() - mtime(marker) > TAKEOVER_STALE_MS) {
      const aside = `${marker}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
      try {
        NodeFS.renameSync(marker, aside);
        NodeFS.rmSync(aside, { force: true });
      } catch {
        // Another host removed it first.
      }
    }
    return false;
  }
  try {
    const lock = readLock(path);
    // No whole lock: another host created the file and is about to write it, unless it is old.
    const stale = lock ? !processRuns(lock.pid) : Date.now() - mtime(path) > UNWRITTEN_LOCK_MS;
    if (!stale) return false;
    NodeFS.rmSync(path, { force: true });
    return createExclusive(path, encodeLock({ pid: process.pid }));
  } finally {
    NodeFS.rmSync(marker, { force: true });
  }
};

/**
 * Takes the lock on `baseDir` for this process. Returns null when this process now owns the
 * directory, or the running server of the host that does, once `provesToken` holds for it. A lock
 * whose host is gone, left by a host that was killed, is taken over. Fails when a running host
 * holds the lock and its server does not answer within `timeoutMs`.
 */
export async function claimServerLock(
  baseDir: string,
  { timeoutMs = CLAIM_TIMEOUT_MS }: { readonly timeoutMs?: number } = {},
): Promise<Server | null> {
  const path = lockPath(baseDir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (createExclusive(path, encodeLock({ pid: process.pid }))) return null;
    const lock = readLock(path);
    if (lock?.server && processRuns(lock.pid) && (await provesToken(lock.server)))
      return lock.server;
    if (takeOverStale(path)) return null;
    if (Date.now() > deadline)
      throw new Error(
        `Another Cadsense host (process ${lock?.pid ?? "unknown"}) holds ${baseDir}, and its server does not answer. Close the other browser, or delete ${path}.`,
      );
    await NodeTimersPromises.setTimeout(POLL_MS);
  }
}

/** Records this process's ready server in the lock it holds, for other hosts to use. */
export const recordServer = (baseDir: string, server: Server) =>
  writeFileAtomic(lockPath(baseDir), encodeLock({ pid: process.pid, server }));

/**
 * Whether `server`, which another host recorded for `baseDir`, is still the one to use: the lock
 * still names it, that host runs, and the server proves its token again. Asked on every reuse,
 * because the lock outlives a killed host, its port can pass to another program, and the owning
 * host starts its server again on a new port with a new token. On false, claim again: that gives
 * the server the lock names now.
 */
export const lockedServerAnswers = async (baseDir: string, server: Server) => {
  const lock = readLock(lockPath(baseDir));
  return (
    lock?.server?.httpUrl === server.httpUrl &&
    lock.server.token === server.token &&
    processRuns(lock.pid) &&
    (await provesToken(server))
  );
};

/** Gives the lock up, if this process still holds it. */
export const releaseServerLock = (baseDir: string) => {
  const path = lockPath(baseDir);
  if (readLock(path)?.pid === process.pid) NodeFS.rmSync(path, { force: true });
};
