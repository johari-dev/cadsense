/**
 * PROTOTYPE. For a machine where `claude` only signs in through environment variables, such as a
 * gateway's ANTHROPIC_BASE_URL and key. A browser starts the native host with none of them.
 *
 *   node scripts/lend-claude-env.ts
 *
 * Run it in a shell that has the variables and leave it running. It serves them on a unix socket in
 * the temp directory that only this user can open, and the host reads them from there before each
 * run. The values are never written to disk, and stopping this script ends the loan.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { claudeEnvSocketPath } from "../src/protocol.ts";

const socketPath = claudeEnvSocketPath(NodeOS.tmpdir(), process.getuid?.());
const lent = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.startsWith("ANTHROPIC_")),
);
if (Object.keys(lent).length === 0) throw new Error("This shell has no ANTHROPIC_* variables.");

NodeFS.rmSync(socketPath, { force: true });
const server = NodeNet.createServer((socket) => socket.end(JSON.stringify(lent)));
// Created under a tight umask so no other user can connect, even for a moment.
const umask = process.umask(0o177);
server.listen(socketPath, () => {
  process.umask(umask);
  console.log(`Lending ${Object.keys(lent).join(", ")} on ${socketPath}`);
});
const stop = () => {
  server.close();
  NodeFS.rmSync(socketPath, { force: true });
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
