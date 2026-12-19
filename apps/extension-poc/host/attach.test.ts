/**
 * The host's attach mode, through the real host: each test starts `host.ts` as a browser does,
 * speaks native messaging to it over its standard input and output, and stands in for the desktop
 * app with a runtime file in a temporary folder and a small HTTP server that answers as the
 * Cadsense server does (`/api/auth/session` and the session relay routes).
 *
 * Ways attach mode could fail, written before the code:
 *
 *  1. With no runtime file the host starts a server of its own, and the extension and the desktop
 *     app are two databases again. Or it never answers, and the page spins for good.
 *  2. The desktop crashed and left its file: the host hands the page the address of a server that
 *     is gone, and the page frames nothing.
 *  3. The file's process runs, but another program now holds the port and says yes to any token.
 *     The host sends it the real token.
 *  4. The file's token is not the server's (a file from before a restart). The host answers with
 *     it, and the app loads and then fails every call.
 *  5. The server does not answer at all, and the host answers with its address anyway.
 *  6. With a good file the host answers some other address or token than the file's.
 *  7. The host never gives the server its relay, or gives it a secret its own relay refuses, so
 *     the desktop's server cannot read Onshape through this browser.
 *  8. The desktop restarted on a new port with a new token while the browser stayed open. The
 *     host keeps answering the old server, or does not give the new one its relay.
 *  9. The desktop closed while the browser stayed open, and the host still answers its address.
 * 10. A server that has no relay routes (an older desktop) makes the host fail, though the app
 *     itself would work.
 * 11. The host exits without taking its relay back, or hangs at exit when the server is gone.
 * 12. The runtime file is looked for in the wrong place: not where `--runtime-file` says, or not
 *     under `CADSENSE_HOME` or `~/.cadsense`.
 * 13. The server's token or the relay's secret is written to the host's log.
 *
 * And a desktop whose server starts while the browser stays open and no page asks. The desktop
 * writes its file each time its server is ready, and the host watches for that:
 *
 * 15. The desktop's server stops and starts again on the same port with the same token (its
 *     server process crashed). The new server has no relay, the app in an open page reconnects
 *     by itself, and nothing asks the host, so the desktop reads Onshape without this browser.
 * 16. The desktop starts after the host did. Its server gets no relay until a page asks.
 * 17. The host's own log is in the folder it watches. It takes each line it writes for a new
 *     runtime file and gives the relay again, without end.
 * 18. A file the host cannot prove (another program holds its port) gets the relay and its
 *     secret when it appears, because the watch skips the checks an asked-for answer makes.
 * 19. The host sends the browser an answer nobody asked for when the file changes.
 * 20. The watch keeps the host from exiting when the browser goes (covered by 11).
 *
 * And a server that ties an operation to one browser and one Onshape account:
 *
 * 29. The host drops what the browser reports about its Onshape user, or its relay answers
 *     under an id its calls do not carry. A server that asks who the relay is cannot use it.
 *
 * And a host the browser starts for an Onshape tab, with no page that asks:
 *
 * 25. The desktop already runs, and its server gets no relay until a page asks. A sync started
 *     in the desktop app then runs on the API key, though the document is open in the browser.
 * 26. The host offers its relay before the relay listens, so the server's first call finds no
 *     socket and drops the relay for good.
 * 27. The host is let go while its first offer is still on the way (a tab that opened and closed
 *     at once). It exits without taking the relay back, and the server keeps a relay to nobody.
 * 28. The host tells the browser something at its start that nobody asked for.
 *
 * And a launcher that was written wrong:
 *
 * 21. `--runtime-file` has no path after it. The host takes the desktop's default folder instead,
 *     and the extension is on the user's real database with nothing to say so. Or it takes the
 *     argument a browser adds after the launcher's own for the path.
 *
 * And the one thing an attached host writes, its log in the desktop's data folder:
 *
 * 22. The log grows without end, in a folder the user never looks in.
 * 23. A log that cannot be written (a full disk, something else in its place) stops the host, and
 *     the page waits for an answer that never comes.
 * 24. Other users of the computer can read the log, which names Onshape documents.
 *
 * And the credential the extension's pages get, which is never the desktop's token:
 *
 * 30. The host answers a page with the token in the runtime file, the desktop's full authority
 *     for its whole run.
 * 31. A page that checks its server gets a new credential each time, or keeps one the server no
 *     longer accepts (the server started again and forgot it), or keeps a value it made up. Or
 *     the check issues a credential the page never uses: it starts over and asks again.
 * 32. The host exits and leaves the credentials it issued alive.
 * 33. A server that issues none (an older one) makes the host fall back to the desktop's token.
 * 38. A server that answers nothing holds the host's exit for one wait per step, one after the
 *     other: revoking, then taking the relay back.
 * 39. A credential the server issues as the host starts to exit is handed to the page anyway, and
 *     is never revoked. *
 * And the handshake, from the host's side:
 *
 * 34. The host does not say what it is, or says it after something else, or without the desktop
 *     version its launcher gave it.
 * 35. An extension from before the handshake, or one too old for the host, gets a server and a
 *     credential anyway. Or it gets nothing it can show: it can only show a failure's text.
 * 36. Something the launcher should have named reads as a version: a browser's own argument.
 * 40. A newer extension changes the type of a field of its `hello`. The host cannot decode it,
 *     takes the extension for one from before the handshake, and serves it nothing.
 *
 * Later: an extension with no compatible hello gets no server, yet the desktop's server gets the
 * relay (at the start, or when the desktop writes its file) and reads Onshape through a browser
 * that shows the card. A fix that waits for the hello must still act on one that comes late.
 *
 * And standalone mode, which development and the end-to-end run still use:
 *
 * 14. `CADSENSE_POC_HOME` is set and the host attaches anyway: it reads a runtime file, or keeps
 *     its log somewhere other than `<home>/host.log`.
 * 37. The desktop's launcher names a runtime file, and `CADSENSE_POC_HOME`, left in the user's
 *     shell from an `install-host.ts` run, makes the host start a server of its own anyway.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { hostMode, launcherDesktopVersion } from "./attach.ts";
import {
  deadPid,
  publishRuntimeFile,
  sleep,
  TEST_EXTENSION,
  until,
  useHostTestKit,
  writeRuntimeFile,
} from "./host-test-support.ts";

const { makeHome, startDesktopServer, startHost } = useHostTestKit();
const notRunning = { type: "backend_failed", reason: "desktop_not_running" };

describe("where the host looks for the desktop's runtime file", () => {
  const home = NodePath.join(NodePath.sep, "home", "user");

  it("12: takes the launcher's --runtime-file, in either spelling", () => {
    const file = NodePath.join(NodePath.sep, "work tree", ".cadsense", "runtime", "server.json");
    expect(hostMode({}, ["--runtime-file", file], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
    expect(hostMode({}, [`--runtime-file=${file}`], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
    // What a browser adds to the host's arguments is not a path.
    expect(hostMode({}, ["chrome-extension://abc/", "--runtime-file", file], home)).toEqual({
      kind: "attach",
      runtimeFile: file,
    });
  });

  it("21: refuses --runtime-file with no path, and never falls back to the default", () => {
    for (const args of [
      ["--runtime-file"],
      ["--runtime-file="],
      ["--runtime-file", ""],
      // What a browser adds after the launcher's own arguments.
      ["--runtime-file", "chrome-extension://abc/"],
      ["--runtime-file", "--parent-window=0"],
    ])
      expect(() => hostMode({ CADSENSE_HOME: "/data" }, args, home)).toThrow(
        "--runtime-file needs the path of a runtime file",
      );
  });

  it("12: else looks under CADSENSE_HOME, else under ~/.cadsense", () => {
    expect(hostMode({ CADSENSE_HOME: NodePath.join(NodePath.sep, "data") }, [], home)).toEqual({
      kind: "attach",
      runtimeFile: NodePath.join(NodePath.sep, "data", "runtime", "server.json"),
    });
    expect(hostMode({ CADSENSE_HOME: "  " }, ["chrome-extension://abc/"], home)).toEqual({
      kind: "attach",
      runtimeFile: NodePath.join(home, ".cadsense", "runtime", "server.json"),
    });
  });

  it("14: is standalone when CADSENSE_POC_HOME is set and the launcher names no runtime file", () => {
    const pocHome = NodePath.join(NodePath.sep, "poc");
    expect(hostMode({ CADSENSE_POC_HOME: pocHome, CADSENSE_HOME: "/data" }, [], home)).toEqual({
      kind: "standalone",
      home: pocHome,
    });
    expect(hostMode({ CADSENSE_POC_HOME: "" }, [], home).kind).toBe("attach");
  });

  it("37: attaches to the runtime file a launcher names, whatever CADSENSE_POC_HOME says", () => {
    expect(
      hostMode(
        { CADSENSE_POC_HOME: NodePath.join(NodePath.sep, "poc") },
        ["--runtime-file", "/x"],
        home,
      ),
    ).toEqual({ kind: "attach", runtimeFile: "/x" });
  });
});

describe("the host in attach mode", () => {
  it("21: with --runtime-file and no path, exits with an error and touches no folder", async () => {
    const home = makeHome();
    const host = startHost(home, ["--runtime-file"]);

    expect(await host.end()).not.toBe(0);
    expect(host.errors()).toContain("--runtime-file needs the path of a runtime file");
    expect(NodeFS.readdirSync(home)).toEqual([]);
  });

  it("22, 24: starts a new log when the old one passed 1 MiB, and keeps one older file", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const log = NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log");
    NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
    // Over the host's limit, with a file from a rotation before this one beside it.
    const old = "an earlier host's line\n".repeat(50_000);
    expect(old.length).toBeGreaterThan(1024 ** 2);
    NodeFS.writeFileSync(log, old);
    NodeFS.writeFileSync(`${log}.1`, "from two rotations ago\n");
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(await host.end()).toBe(0);
    expect(NodeFS.readFileSync(`${log}.1`, "utf8")).toBe(old);
    const fresh = NodeFS.readFileSync(log, "utf8");
    expect(fresh).toContain("the desktop is not running");
    expect(fresh.length).toBeLessThan(10_000);
    expect(NodeFS.statSync(log).mode & 0o777).toBe(0o600);
    // Its folder holds the two logs and nothing else.
    expect(NodeFS.readdirSync(NodePath.dirname(log)).sort()).toEqual([
      "extension-host.log",
      "extension-host.log.1",
    ]);
  });

  it("23: answers though its log cannot be written", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    // A folder where the log should be.
    NodeFS.mkdirSync(NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"), {
      recursive: true,
    });
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(await host.end()).toBe(0);
  });

  it("1: with no runtime file, says the desktop is not running and starts no server", async () => {
    const home = makeHome();
    const host = startHost(home, []);

    expect(await host.ask()).toMatchObject(notRunning);
    // It looked where the desktop app keeps its file by default, and made no data folder of the
    // kind a server of its own would need.
    expect(
      NodeFS.existsSync(NodePath.join(home, ".cadsense", "runtime", "extension-host.log")),
    ).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(home, ".cadsense-extension-poc"))).toBe(false);
    expect(await host.end()).toBe(0);
  });

  it("2: with a file whose desktop is gone, says not running and asks its server nothing", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server, deadPid());
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(server.tokens).toEqual([]);
  });

  it("3: never sends the token to a program that accepts any token", async () => {
    const home = makeHome();
    const impostor = await startDesktopServer("desktop-token", { anyToken: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, impostor);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(impostor.tokens.length).toBeGreaterThan(0);
    expect(impostor.tokens).not.toContain("desktop-token");
    expect(impostor.relayCalls).toEqual([]);
  });

  it("4, 5: says not running for a token the server refuses, and for a server that is down", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, { httpUrl: server.httpUrl, token: "a-token-from-before" });
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject(notRunning);
    expect(server.relayCalls).toEqual([]);

    writeRuntimeFile(runtimeFile, server);
    await server.stop();
    expect(await host.ask()).toMatchObject(notRunning);
  });

  it("6, 7, 29: answers with the file's server, and gives it a relay that takes its calls", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base dir & %x%", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    // 30: with a credential of the pages' own, not the desktop's token.
    expect(await host.ask()).toEqual({
      type: "backend",
      httpUrl: server.httpUrl,
      token: "page-1",
      serverVersion: "1.0.0",
    });

    // The relay was registered before the answer, so the app's first Onshape read finds it. The
    // host gave it for the ask, and maybe first when it started: the same relay each time.
    expect(server.relayCalls.length).toBeGreaterThan(0);
    for (const call of server.relayCalls) expect(call).toEqual(server.relayCalls[0]);
    const { method, body } = server.relayCalls[0]!;
    expect(method).toBe("PUT");
    expect(Object.keys(body).sort()).toEqual(["secret", "socketPath"]);
    const { socketPath, secret } = body;
    if (typeof socketPath !== "string" || typeof secret !== "string")
      throw new Error("The registration is not a socket path and a secret.");

    // The server's side of one relayed call: the host passes it to the browser, which has no
    // Onshape tab here.
    const relayed = new Promise<{ status: number; verdict: unknown }>((resolve, reject) => {
      NodeHttp.request(
        {
          socketPath,
          path: `/?url=${encodeURIComponent("https://cad.onshape.com/api/v17/users/sessioninfo")}`,
          headers: { "x-cadsense-relay-secret": secret },
        },
        (response) => {
          response.resume();
          resolve({
            status: response.statusCode ?? 0,
            verdict: response.headers["x-cadsense-relay"],
          });
        },
      )
        .on("error", reject)
        .end();
    });
    const request = await host.next();
    expect(request).toMatchObject({
      type: "onshape_request",
      method: "GET",
      url: "https://cad.onshape.com/api/v17/users/sessioninfo",
    });
    if (request.type !== "onshape_request") throw new Error("Not an Onshape call.");
    host.send({
      type: "onshape_response",
      id: request.id,
      status: 0,
      contentType: null,
      retryAfter: null,
      refused: "no-tab",
    });
    expect(await relayed).toEqual({ status: 503, verdict: "no-tab" });

    // 29: the server asks who the relay is. The call above carried the relay's id, and the
    // relay names the Onshape user the browser reported, once the host has read that message.
    const whoIs = () =>
      new Promise<unknown>((resolve, reject) => {
        NodeHttp.request(
          { socketPath, path: "/relay", headers: { "x-cadsense-relay-secret": secret } },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          },
        )
          .on("error", reject)
          .end();
      });
    const relayId = request.id.split(":")[0];
    expect(await whoIs()).toEqual({ id: relayId, userId: null });
    host.send({ type: "onshape_user", userId: "onshape-user-a" });
    let said = await whoIs();
    for (let tries = 0; tries < 200 && JSON.stringify(said).includes("null"); tries++) {
      await sleep(25);
      said = await whoIs();
    }
    expect(said).toEqual({ id: relayId, userId: "onshape-user-a" });

    // 13: the log beside the runtime file names the server, and neither of its secrets.
    const log = NodeFS.readFileSync(
      NodePath.join(NodePath.dirname(runtimeFile), "extension-host.log"),
      "utf8",
    );
    expect(log).toContain(server.httpUrl);
    expect(log).not.toContain("desktop-token");
    expect(log).not.toContain(secret);
  });

  it("8, 9: follows the desktop to a new server, and notices when it closes", async () => {
    const home = makeHome();
    const first = await startDesktopServer("first-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, first);
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: first.httpUrl });

    // The desktop restarts its server: a new port and a new token.
    await first.stop();
    const second = await startDesktopServer("second-token");
    writeRuntimeFile(runtimeFile, second);
    // 31: the page's credential was the first server's. The new server does not accept it, and
    // the page is told so. It starts over, and its fresh ask gets one of the new server's.
    expect(await host.ask("page-1")).toEqual({
      type: "backend",
      httpUrl: second.httpUrl,
      token: "page-1",
      stale: true,
      serverVersion: "1.0.0",
    });
    expect(second.issued).toEqual([]);
    expect(await host.ask()).toMatchObject({ httpUrl: second.httpUrl, token: "page-1" });
    expect(second.issued).toEqual(["session-1"]);
    // Given for the ask, and once more if the watch on the file saw the write first.
    expect(second.relayCalls.length).toBeGreaterThan(0);
    for (const call of second.relayCalls) expect(call).toEqual(first.relayCalls[0]);

    // The desktop closes: it removes its file and its server stops.
    NodeFS.rmSync(runtimeFile);
    await second.stop();
    expect(await host.ask()).toMatchObject(notRunning);
  });

  it("15, 17, 19: gives its relay to a server that starts again in the same place, unasked", async () => {
    const home = makeHome();
    const first = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    publishRuntimeFile(runtimeFile, first);
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    await host.ask();

    // The desktop's server process stops and starts again: the desktop takes its file away, and
    // writes the same one when the new server is ready.
    NodeFS.rmSync(runtimeFile);
    await first.stop();
    const again = await startDesktopServer("desktop-token", { port: first.port });
    expect(again.httpUrl).toBe(first.httpUrl);
    publishRuntimeFile(runtimeFile, again);

    await until(() => again.relayCalls.length > 0);
    expect(again.relayCalls[0]).toEqual(first.relayCalls[0]);
    // 17: and then the host is quiet, though it wrote its log into the watched folder.
    await sleep(300);
    const given = again.relayCalls.length;
    await sleep(700);
    expect(again.relayCalls).toHaveLength(given);
    expect(again.relayCalls.every((call) => call.method === "PUT")).toBe(true);
    // 19: the browser was told nothing, and an ask is still answered.
    expect(host.unread()).toBe(0);
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: again.httpUrl });
  }, 20_000);

  it("16: gives its relay to a desktop that starts after the host, unasked", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject(notRunning);

    const server = await startDesktopServer("desktop-token");
    publishRuntimeFile(runtimeFile, server);

    await until(() => server.relayCalls.length > 0);
    expect(server.relayCalls[0]?.method).toBe("PUT");
    expect(host.unread()).toBe(0);
  }, 20_000);

  it("25, 26, 28: gives its relay to a running desktop when it starts, with no page asking", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    // The browser starts the host for an Onshape tab. Nothing is sent to it.
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    await until(() => server.relayCalls.length > 0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT"]);
    // 26: the relay listened when the server heard of it.
    expect(server.listening).toEqual([true]);
    // 28: and the browser was told nothing.
    expect(host.unread()).toBe(0);
    // A page that asks later gets the same relay again.
    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: server.httpUrl });
    expect(server.relayCalls[1]).toEqual(server.relayCalls[0]);
    expect(await host.end()).toBe(0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT", "PUT", "DELETE"]);
  }, 20_000);

  it("27: takes its relay back when it is let go while its first offer is on the way", async () => {
    const home = makeHome();
    const hold = Promise.withResolvers<void>();
    const server = await startDesktopServer("desktop-token", { holdRelayCalls: hold.promise });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    // The offer has reached the server, which has not answered it yet.
    await until(() => server.relayCalls.length > 0);
    // The last tab closes: the browser closes the port.
    const exited = host.end();
    // Now the server takes the relay. The host, on its way out, must take it back.
    hold.resolve();
    expect(await exited).toBe(0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
    expect(server.relayCalls[1]!.body).toEqual({
      socketPath: server.relayCalls[0]!.body.socketPath,
    });
  }, 20_000);

  it("18: gives nothing to a file it cannot prove when one appears", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    expect(await host.ask()).toMatchObject(notRunning);

    const impostor = await startDesktopServer("desktop-token", { anyToken: true });
    publishRuntimeFile(runtimeFile, impostor);

    // The host asked it, with tokens that are not the file's.
    await until(() => impostor.tokens.length > 0);
    await sleep(500);
    expect(impostor.tokens.length).toBeGreaterThan(0);
    expect(impostor.tokens).not.toContain("desktop-token");
    expect(impostor.relayCalls).toEqual([]);
  }, 20_000);

  it("10: still answers when the server has no relay routes", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token", { withoutRelayRoutes: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    expect(await host.ask()).toMatchObject({ type: "backend", httpUrl: server.httpUrl });
  });

  it("11: takes its relay back when the browser goes, and exits without the server too", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const leaving = startHost(home, ["--runtime-file", runtimeFile]);
    await leaving.ask();

    expect(await leaving.end()).toBe(0);
    // Given for the ask, and maybe first when the host started. Taken back once, at the end.
    const methods = server.relayCalls.map((call) => call.method);
    expect(methods.at(-1)).toBe("DELETE");
    expect(methods.slice(0, -1).every((method) => method === "PUT")).toBe(true);
    expect(server.relayCalls.at(-1)!.body).toEqual({
      socketPath: server.relayCalls[0]!.body.socketPath,
    });

    const orphan = startHost(home, ["--runtime-file", runtimeFile]);
    await orphan.ask();
    await server.stop();
    expect(await orphan.end()).toBe(0);
  });
});

describe("the extension pages' credential", () => {
  it("30-32: keeps a page's credential while it works, and revokes what it issued at exit", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    const first = await host.ask();
    expect(first).toMatchObject({ type: "backend", token: "page-1" });
    // 31: a page that checks its server sends what it has, and keeps it.
    const kept = await host.ask("page-1");
    expect(kept).toMatchObject({ token: "page-1" });
    expect(kept).not.toHaveProperty("stale");
    // Something it did not get from this server, or the desktop's own token, is stale. Nothing
    // is issued for a check: the page starts over and asks afresh.
    expect(await host.ask("made-up")).toMatchObject({ token: "made-up", stale: true });
    expect(await host.ask("desktop-token")).toMatchObject({ token: "desktop-token", stale: true });
    expect(server.issued).toEqual(["session-1"]);
    expect(await host.ask()).toMatchObject({ token: "page-2" });

    // 32: the browser goes. What the host issued is revoked.
    expect(await host.end()).toBe(0);
    expect(server.revoked.toSorted()).toEqual(["session-1", "session-2"]);
  });

  it("38: lets go of a server that answers nothing in one wait, not one per step", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token", { hangDeletes: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);
    await host.ask();

    const leaving = Date.now();
    expect(await host.end()).toBe(0);
    const took = Date.now() - leaving;
    // It tried both, each with its 2 second limit, at the same time.
    expect(server.revocations).toEqual(["session-1"]);
    expect(server.relayCalls.at(-1)?.method).toBe("DELETE");
    expect(took).toBeLessThan(3_500);
  }, 20_000);

  it("39: revokes a credential issued as it exits, and hands it to no page", async () => {
    const home = makeHome();
    const hold = Promise.withResolvers<void>();
    const server = await startDesktopServer("desktop-token", {
      holdIssues: hold.promise,
      hangDeletes: true,
    });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    // A page asks, and the server takes its time to issue.
    host.send({ type: "open_backend" });
    await until(() => server.issuesAsked.length > 0);
    // The browser goes. The host is letting go (its relay's removal hangs) when the issue lands.
    const exited = host.end();
    await until(() => server.relayCalls.some((call) => call.method === "DELETE"));
    hold.resolve();
    expect(await exited).toBe(0);

    expect(server.issued).toEqual(["session-1"]);
    expect(server.revocations).toEqual(["session-1"]);
    expect(JSON.stringify(host.unreadMessages())).not.toContain("page-1");
  }, 20_000);

  it("33: never hands out the desktop's token when the server issues no credential", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token", { withoutCredentialRoute: true });
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile]);

    const answer = await host.ask();
    expect(answer).toMatchObject({ type: "backend_failed" });
    expect(JSON.stringify(answer)).not.toContain("desktop-token");
  });
});

describe("the handshake, from the host's side", () => {
  it("34: says what it is first, with the version its launcher names", async () => {
    const home = makeHome();
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    const host = startHost(home, [
      "--runtime-file",
      runtimeFile,
      "--desktop-version",
      "0.0.1-nightly.20261218.19",
      "chrome-extension://abc/",
    ]);
    expect(await host.hostHello()).toEqual({
      type: "hello",
      protocol: 1,
      oldestPeerProtocol: 1,
      // The first extension release it works with is its own (`MIN_EXTENSION_VERSION`).
      minPeerVersion: "0.0.1-nightly.20261218.19",
      capabilities: ["onshape-call-binding", "onshape-cancel", "page-credential"],
      version: "0.0.1-nightly.20261218.19",
    });
    // 36: a launcher with no version names none, whatever the browser adds.
    expect(launcherDesktopVersion(["--runtime-file", "/x", "chrome-extension://abc/"])).toBeNull();
    expect(launcherDesktopVersion(["--desktop-version", "--parent-window=0"])).toBeNull();
    expect(launcherDesktopVersion(["--desktop-version=1.2.3"])).toBe("1.2.3");
  });

  it("35: gives an extension from before the handshake, or a too old one, no server", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const args = ["--runtime-file", runtimeFile, "--desktop-version", "2.0.0"];

    const legacy = startHost(home, args, {}, { extension: null });
    const legacyAnswer = await legacy.ask();
    expect(legacyAnswer).toEqual({
      type: "backend_failed",
      message:
        "This Cadsense extension is too old for Cadsense desktop 2.0.0. Update it on your browser's extensions page.",
    });

    const tooOld = startHost(
      home,
      args,
      {},
      {
        extension: { ...TEST_EXTENSION, protocol: 0, capabilities: ["onshape-cancel"] },
      },
    );
    expect(await tooOld.ask()).toMatchObject({ type: "backend_failed" });
    // Neither got a credential.
    expect(server.issued).toEqual([]);
  });

  it("gives no relay for an extension from before the handshake, or a too old one", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    publishRuntimeFile(runtimeFile, server);
    const args = ["--runtime-file", runtimeFile];
    const legacy = startHost(home, args, {}, { extension: null });
    const tooOld = startHost(
      home,
      args,
      {},
      { extension: { ...TEST_EXTENSION, protocol: 0, capabilities: ["onshape-cancel"] } },
    );
    await tooOld.hostHello();
    // A current host gives a running desktop its relay at once (25). These give none, also when
    // the desktop writes its file again.
    await sleep(1_000);
    publishRuntimeFile(runtimeFile, server);
    await sleep(1_000);
    expect(server.relayCalls).toEqual([]);
    expect(legacy.unread()).toBe(0);
    expect(tooOld.unread()).toBe(0);
  }, 20_000);

  it("gives its relay once a hello that comes late says the extension works with it", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile], {}, { extension: null });
    // The relay listens long before this.
    await sleep(1_000);
    expect(server.relayCalls).toEqual([]);
    host.send({ type: "hello", ...TEST_EXTENSION });
    await until(() => server.relayCalls.length > 0);
    expect(server.relayCalls.map((call) => call.method)).toEqual(["PUT"]);
    expect(server.listening).toEqual([true]);
  }, 20_000);
});

describe("a newer extension", () => {
  it("40: whose hello changed a field's type is served, judged by its protocol", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, "base", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const host = startHost(home, ["--runtime-file", runtimeFile], {}, { extension: null });
    host.sendRaw({
      type: "hello",
      protocol: 2,
      oldestPeerProtocol: 1,
      minPeerVersion: "1.0.0",
      capabilities: { "page-credential": { since: 1 } },
      version: { release: "2.0.0" },
    });
    expect(await host.ask()).toMatchObject({ type: "backend", token: "page-1" });
  });
});

describe("the host in standalone mode", () => {
  it("14: with CADSENSE_POC_HOME, keeps its own data folder and never looks for the desktop", async () => {
    const home = makeHome();
    const server = await startDesktopServer("desktop-token");
    const runtimeFile = NodePath.join(home, ".cadsense", "runtime", "server.json");
    writeRuntimeFile(runtimeFile, server);
    const pocHome = NodePath.join(home, "poc-home");
    // A launcher of `install-host.ts`, which names no runtime file. The desktop's default one is
    // there, and must not be used.
    const host = startHost(home, [], { CADSENSE_POC_HOME: pocHome });

    // No `open_backend` here: that starts the real Cadsense server, which the end-to-end run does.
    // The host writes its first log line once its relay listens.
    const hostLog = NodePath.join(pocHome, "host.log");
    const started = /host started in standalone mode, relay at /;
    for (let waited = 0; waited < 20_000; waited += 100) {
      if (NodeFS.existsSync(hostLog) && started.test(NodeFS.readFileSync(hostLog, "utf8"))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(NodeFS.readFileSync(hostLog, "utf8")).toMatch(started);
    expect(await host.end()).toBe(0);
    expect(NodeFS.statSync(pocHome).mode & 0o777).toBe(0o700);
    expect(
      NodeFS.existsSync(NodePath.join(home, ".cadsense", "runtime", "extension-host.log")),
    ).toBe(false);
    expect(server.tokens).toEqual([]);
  });
});
