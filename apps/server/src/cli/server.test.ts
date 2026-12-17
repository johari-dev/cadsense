// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * Real `cadsense` server processes on one data folder. Each test starts `src/bin.ts` on a fresh
 * temporary base dir and stops every process it started.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { SERVER_STORE_LOCKED_EXIT_CODE } from "@cadsense/contracts";
import { afterEach, assert, it } from "@effect/vitest";

const serverBin = NodePath.resolve(import.meta.dirname, "../bin.ts");
const started: NodeChildProcess.ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const makeBaseDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cadsense-two-servers-"));
  tempDirs.push(dir);
  return dir;
};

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

/** Starts a server on `baseDir`. `listening` settles when it logs "Listening on" or exits. */
const startServer = async (baseDir: string) => {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [serverBin, "--port", String(await freePort()), "--base-dir", baseDir],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CADSENSE_HOME: "" } },
  );
  started.push(child);
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const listening = new Promise<boolean>((resolve) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("Listening on")) resolve(true);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    void exited.then(() => resolve(false));
  });
  return { child, exited, listening, output: () => output };
};

const killAndWait = async (server: Awaited<ReturnType<typeof startServer>>) => {
  server.child.kill("SIGKILL");
  await server.exited;
};

it("a second server on a data folder exits with the holder's PID, and starts once it is killed", async () => {
  const baseDir = makeBaseDir();
  const first = await startServer(baseDir);
  assert.isTrue(await first.listening, first.output());

  const second = await startServer(baseDir);
  assert.equal(await second.exited, SERVER_STORE_LOCKED_EXIT_CODE, second.output());
  assert.notInclude(second.output(), "Listening on");
  // One readable line: which folder, who holds it, and what to do. No stack trace.
  assert.include(second.output(), `(PID ${first.child.pid})`);
  assert.include(second.output(), NodePath.join(baseDir, "userdata"));
  assert.include(second.output(), "--base-dir");
  assert.notMatch(second.output(), /^\s+at /m);

  // kill -9 runs no cleanup; the operating system still releases the lock.
  await killAndWait(first);
  const third = await startServer(baseDir);
  assert.isTrue(await third.listening, third.output());
  await killAndWait(third);
}, 120_000);
