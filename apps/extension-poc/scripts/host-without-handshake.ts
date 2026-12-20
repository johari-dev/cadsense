/**
 * PROTOTYPE. For `e2e-attach.ts` only: a stand-in for a native host from a desktop released
 * before the handshake (`src/protocol.ts`). Such a host never says `hello` and does not know the
 * extension's: it answers each `open_backend` with the server in the desktop's runtime file and
 * that file's own token, the desktop's, as hosts did before pages got credentials of their own.
 * Every other message it ignores. It exits when the browser closes its standard input.
 *
 *   node scripts/host-without-handshake.ts --runtime-file <desktop's runtime/server.json>
 *
 * The extension must drop that answer: frame nothing, keep and show no token, and say the
 * desktop needs an update.
 */
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const { values } = NodeUtil.parseArgs({
  options: { "runtime-file": { type: "string" } },
  // A browser adds the extension's origin as an argument.
  allowPositionals: true,
});
const runtimeFile = values["runtime-file"];
if (!runtimeFile) throw new Error("No --runtime-file.");

/** Writes one native message: a 4-byte little-endian length, then UTF-8 JSON. */
const send = (message: unknown) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
};

/** The type of one message from the browser, or "" when it has none. */
const typeOf = (body: string) => {
  const parsed: unknown = JSON.parse(body);
  return typeof parsed === "object" &&
    parsed !== null &&
    "type" in parsed &&
    typeof parsed.type === "string"
    ? parsed.type
    : "";
};

let buffered = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32LE(0)) {
    const length = buffered.readUInt32LE(0);
    const body = buffered.subarray(4, 4 + length).toString("utf8");
    buffered = buffered.subarray(4 + length);
    if (typeOf(body) !== "open_backend") continue;
    const server: unknown = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8"));
    if (typeof server !== "object" || server === null) continue;
    const httpUrl = "httpUrl" in server ? server.httpUrl : undefined;
    const token = "token" in server ? server.token : undefined;
    send({ type: "backend", httpUrl, token });
  }
});
process.stdin.on("end", () => process.exit(0));
