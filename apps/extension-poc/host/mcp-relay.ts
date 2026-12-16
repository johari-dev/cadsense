/**
 * PROTOTYPE. Claude Code starts this as its `viewer` MCP server. It only joins Claude's stdio to
 * the host's unix socket, where the real MCP server runs: `node mcp-relay.ts <socket path>`.
 */
import * as NodeNet from "node:net";

const socketPath = process.argv[2];
if (!socketPath) throw new Error("Usage: mcp-relay.ts <socket path>");
const socket = NodeNet.connect(socketPath);
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("error", () => process.exit(1));
