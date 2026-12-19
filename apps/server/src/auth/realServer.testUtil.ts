// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off
/**
 * A real server process for the auth tests: `src/bin.ts` started as the desktop starts it, with
 * its token in the bootstrap envelope on fd 3, on a data folder the test owns. Used by
 * `extensionSessionHttp.test.ts` and `extensionSessionScope.test.ts`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

const serverBin = NodePath.resolve(import.meta.dirname, "../bin.ts");

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const freePort = () =>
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

/** An RPC's outcome: its whole answer, and the tag of the error it failed with, if it failed. */
export interface RpcOutcome {
  readonly ok: boolean;
  readonly error: string | null;
  readonly text: string;
}

/**
 * Starts the server on `port` with `baseDir` as its home and `token` as the desktop's, and
 * resolves once it answers that token. `request` and `openSocket` talk to it.
 */
export const startRealServer = async (input: {
  readonly baseDir: string;
  readonly port: number;
  readonly token: string;
}) => {
  const httpUrl = `http://127.0.0.1:${input.port}/`;

  const request = (method: string, path: string, token: string | null, body?: unknown) =>
    fetch(new URL(path, httpUrl), {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });

  /** The app's websocket for `token`, opened as the web app opens it: a ticket, then the socket. */
  const openSocket = async (token: string) => {
    const issued = await request("POST", "api/auth/websocket-ticket", token);
    if (issued.status !== 200) throw new Error(`The ticket answered ${issued.status}.`);
    const body: unknown = await issued.json();
    if (typeof body !== "object" || body === null || !("ticket" in body))
      throw new Error("No ticket.");
    const socket = new WebSocket(`ws://127.0.0.1:${input.port}/ws?wsTicket=${String(body.ticket)}`);
    const messages: string[] = [];
    socket.addEventListener("message", (event) => messages.push(String(event.data)));
    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve()),
    );
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("The websocket did not open.")));
    });
    let next = 0;
    const rpc = async (tag: string, payload: unknown): Promise<RpcOutcome> => {
      const id = `${++next}`;
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      for (let waited = 0; waited < 20_000; waited += 25) {
        const text = messages.find(
          (message) => message.includes(`"requestId":"${id}"`) && message.includes('"Exit"'),
        );
        if (text !== undefined) {
          const ok = text.includes('"Success"');
          const error = ok ? null : (/"error":\{"_tag":"([A-Za-z]+)"/.exec(text)?.[1] ?? "unknown");
          return { ok, error, text };
        }
        await sleep(25);
      }
      return { ok: false, error: "timeout", text: "" };
    };
    return { rpc, closed, close: () => socket.close() };
  };

  const child = NodeChildProcess.spawn(process.execPath, [serverBin, "--bootstrap-fd", "3"], {
    cwd: input.baseDir,
    env: { ...process.env, CADSENSE_HOME: "", CADSENSE_TELEMETRY_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const bootstrap = child.stdio[3];
  if (!(bootstrap instanceof NodeStream.Writable)) throw new Error("No bootstrap pipe.");
  bootstrap.end(
    `${JSON.stringify({ port: input.port, cadsenseHome: input.baseDir, host: "127.0.0.1", desktopBootstrapToken: input.token })}\n`,
  );

  const stop = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
  };

  for (let waited = 0; ; waited += 250) {
    if (child.exitCode !== null || waited > 90_000) {
      await stop();
      throw new Error(`The server did not start: ${output.slice(-2_000)}`);
    }
    const answer = await request("GET", "api/auth/session", input.token).catch(() => null);
    const body: unknown = answer?.status === 200 ? await answer.json() : null;
    if (typeof body === "object" && body !== null && "authenticated" in body && body.authenticated)
      break;
    await sleep(250);
  }
  return { request, openSocket, stop };
};

export type RealServer = Awaited<ReturnType<typeof startRealServer>>;
