/**
 * PROTOTYPE. For the host's standalone mode. Runs inside the Cadsense server that `backend.ts`
 * starts, loaded with `node --import`
 * ahead of the server's own code. It changes nothing in the server. It does two things over the
 * pipe the host keeps open on file descriptor 3:
 *
 * - Stops the server when the pipe closes. The operating system closes it when the host goes away
 *   for any reason, including `kill -9`, an out-of-memory kill and Windows' TerminateProcess, none
 *   of which let the host run its own cleanup. On Windows the stop is itself a hard kill: Node
 *   has no SIGTERM there, so the server's own shutdown does not run.
 * - Writes `listening <port>` each time this process starts listening on a TCP port. The host
 *   waits for its port there, so it knows the server itself holds the port before it sends the
 *   token to it.
 */
import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
import * as NodeNet from "node:net";

/** The pipe from the host. `backend.ts` passes it as the fourth entry of the server's stdio. */
const LIFELINE_FD = 3;
/** How long the server gets to shut down in order before it is ended outright. */
const SHUTDOWN_GRACE_MS = 5_000;

const lifeline = new NodeNet.Socket({ fd: LIFELINE_FD });
// The pipe alone must not keep a server running that is otherwise done.
lifeline.unref();
lifeline.on("error", () => {});
lifeline.on("close", () => {
  // The server shuts down in order on SIGTERM, which also stops the agents it started.
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
});
lifeline.resume();

NodeDiagnosticsChannel.subscribe("tracing:net.server.listen:asyncEnd", (message) => {
  if (typeof message !== "object" || message === null || !("server" in message)) return;
  if (!(message.server instanceof NodeNet.Server)) return;
  const address = message.server.address();
  if (typeof address === "object" && address && !lifeline.destroyed)
    lifeline.write(`listening ${address.port}\n`);
});
