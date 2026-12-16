/**
 * PROTOTYPE. Finds the Onshape session socket of a host that a browser started, for the scripts
 * that reach Onshape through it: `open-bench.ts` and `mesh-compare.ts`.
 */
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const accepts = (path: string) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/**
 * The newest session socket that accepts a connection. A host that was killed leaves its socket
 * file behind, so the newest file is not always a live one.
 */
export async function relaySocket() {
  const sockets = NodeFS.readdirSync(NodeOS.tmpdir())
    .filter((name) => name.startsWith("cadsense-extension-poc-"))
    .map((name) => NodePath.join(NodeOS.tmpdir(), name, "onshape-session.sock"))
    .filter((path) => NodeFS.existsSync(path))
    .sort((a, b) => NodeFS.statSync(b).mtimeMs - NodeFS.statSync(a).mtimeMs);
  for (const path of sockets) if (await accepts(path)) return path;
  throw new Error("No host is running. Open an Onshape tab and press its Cadsense button.");
}
