/**
 * `negotiate`: given what the extension and the host said about themselves in `hello`, what is on,
 * what is off, or which side to update. Both sides run it, the background for the cards and the
 * banner, the host for what its relay does.
 *
 * Ways it could decide wrong, written before the code:
 *
 * 1. An extension newer than the desktop turns off nothing, so it sends a host what the host
 *    cannot read, or it turns everything off, or it blocks on a card though the desktop works.
 * 2. A desktop too old for the extension (an older protocol than the extension works with, or no
 *    credential for the pages) runs anyway, or ends on the card that says to update the extension.
 * 3. An extension too old for the desktop runs anyway, or ends on the desktop's card.
 * 4. An old host that never said hello counts as current, so the browser gets whatever it sends.
 *    An extension that never said hello counts as current, so the host serves it.
 * 5. A capability one side does not know (a newer side's) turns something on, or fails the
 *    decision.
 * 6. A card names a version nobody gave, or drops one that was given.
 * 7. Each side too old for the other gives a card that depends on the order of the checks, not a
 *    fixed one.
 * 8. A side that says it is newer than the other's oldest, but lacks the pages' credential, is
 *    taken as able to run: the browser would get the desktop's token.
 * 9. A newer host changes the type of a field of its `hello` (its capabilities, its version), and
 *    the background, which reads it strictly, takes it for a host from before the handshake: the
 *    page says the desktop needs an update when the desktop is newer. Or the reader keeps what
 *    it cannot read, and a capability shows as on. A newer side whose capabilities cannot be
 *    read must be judged by its protocol number: neither too old nor lacking anything.
 */
import { describe, expect, it } from "vite-plus/test";

import { type Hello, negotiate, readHello } from "./protocol.ts";

describe("readHello", () => {
  it("9: reads a newer side's protocol, and drops the fields it cannot read", () => {
    expect(
      readHello({
        type: "hello",
        protocol: 2,
        oldestPeerProtocol: "one",
        minPeerVersion: { release: "2.0.0" },
        capabilities: { "page-credential": true },
        version: 2,
      }),
    ).toEqual({
      protocol: 2,
      oldestPeerProtocol: 1,
      minPeerVersion: null,
      capabilities: [],
      version: null,
    });
    expect(
      readHello({ type: "hello", protocol: 1, capabilities: ["page-credential", 3, "x"] }),
    ).toMatchObject({ capabilities: ["page-credential", "x"] });
  });

  it("9: reads nothing that is no hello, or has no protocol number", () => {
    expect(readHello({ type: "backend", httpUrl: "x", token: "t" })).toBeNull();
    expect(readHello({ type: "hello", protocol: "2" })).toBeNull();
    expect(readHello(null)).toBeNull();
  });
});

/** A side as it says it is: protocol 1, works with peers from 1 on, with every capability. */
const side = (overrides: Partial<Hello> = {}): Hello => ({
  protocol: 1,
  oldestPeerProtocol: 1,
  minPeerVersion: "1.0.0",
  capabilities: ["onshape-call-binding", "onshape-cancel", "page-credential"],
  version: "1.0.0",
  ...overrides,
});

describe("negotiate", () => {
  it.each([
    {
      name: "same versions: everything on",
      extension: side(),
      host: side(),
      verdict: {
        kind: "compatible",
        on: ["onshape-call-binding", "onshape-cancel", "page-credential"],
        desktopLacks: [],
        extensionLacks: [],
      },
    },
    {
      name: "1: extension newer, desktop lacks call binding: that one is off, the rest runs",
      extension: side({ protocol: 2, version: "2.0.0" }),
      host: side({ capabilities: ["onshape-cancel", "page-credential"] }),
      verdict: {
        kind: "compatible",
        on: ["onshape-cancel", "page-credential"],
        desktopLacks: ["onshape-call-binding"],
        extensionLacks: [],
      },
    },
    {
      name: "1: desktop newer, extension lacks cancel: off, and no card",
      extension: side({ capabilities: ["onshape-call-binding", "page-credential"] }),
      host: side({ protocol: 2 }),
      verdict: {
        kind: "compatible",
        on: ["onshape-call-binding", "page-credential"],
        desktopLacks: [],
        extensionLacks: ["onshape-cancel"],
      },
    },
    {
      name: "5: a capability one side does not know is on for neither",
      extension: side({ capabilities: ["page-credential", "from-the-future"] }),
      host: side({ capabilities: ["page-credential", "from-the-future", "also-new"] }),
      verdict: {
        kind: "compatible",
        on: ["page-credential"],
        desktopLacks: [],
        extensionLacks: [],
      },
    },
    {
      name: "9: a newer desktop whose capabilities this extension cannot read: runs, nothing to update",
      extension: side(),
      host: side({ protocol: 2, capabilities: [], version: null }),
      verdict: { kind: "compatible", on: [], desktopLacks: [], extensionLacks: [] },
    },
    {
      name: "9: a newer extension whose capabilities the host cannot read: runs, nothing to update",
      extension: side({ protocol: 2, capabilities: [] }),
      host: side(),
      verdict: { kind: "compatible", on: [], desktopLacks: [], extensionLacks: [] },
    },
    {
      name: "2, 6: desktop older than the extension works with: update the desktop, with both versions",
      extension: side({ protocol: 3, oldestPeerProtocol: 2, minPeerVersion: "0.15.0" }),
      host: side({ version: "0.14.2" }),
      verdict: { kind: "update-desktop", needs: "0.15.0", found: "0.14.2" },
    },
    {
      name: "8: desktop that issues the pages no credential: update the desktop",
      extension: side(),
      host: side({ capabilities: ["onshape-call-binding", "onshape-cancel"], version: "1.0.0" }),
      verdict: { kind: "update-desktop", needs: "1.0.0", found: "1.0.0" },
    },
    {
      name: "4, 6: an old host that never said hello: update the desktop, no found version",
      extension: side({ minPeerVersion: "0.15.0" }),
      host: null,
      verdict: { kind: "update-desktop", needs: "0.15.0", found: null },
    },
    {
      name: "3, 6: extension older than the desktop works with: update the extension",
      extension: side({ version: "0.15.1" }),
      host: side({
        protocol: 2,
        oldestPeerProtocol: 2,
        minPeerVersion: "0.16.0",
        version: "0.16.0",
      }),
      verdict: { kind: "update-extension", needs: "0.16.0", desktop: "0.16.0", found: "0.15.1" },
    },
    {
      name: "4: an old extension that never said hello: update the extension",
      extension: null,
      host: side({ minPeerVersion: "0.16.0", version: "0.16.1" }),
      verdict: { kind: "update-extension", needs: "0.16.0", desktop: "0.16.1", found: null },
    },
    {
      name: "8: an extension that takes no credential of its own: update the extension",
      extension: side({ capabilities: ["onshape-call-binding"] }),
      host: side(),
      verdict: { kind: "update-extension", needs: "1.0.0", desktop: "1.0.0", found: "1.0.0" },
    },
    {
      name: "6: versions nobody gave stay unnamed",
      extension: side({ oldestPeerProtocol: 2, minPeerVersion: null }),
      host: side({ version: null }),
      verdict: { kind: "update-desktop", needs: null, found: null },
    },
    {
      name: "7: each too old for the other: the desktop's card, which comes first",
      extension: side({ protocol: 1, oldestPeerProtocol: 3 }),
      host: side({ protocol: 2, oldestPeerProtocol: 2 }),
      verdict: { kind: "update-desktop", needs: "1.0.0", found: "1.0.0" },
    },
    {
      name: "7: neither said hello: the desktop's card",
      extension: null,
      host: null,
      verdict: { kind: "update-desktop", needs: null, found: null },
    },
  ])("$name", ({ extension, host, verdict }) => {
    expect(negotiate(extension, host)).toEqual(verdict);
  });
});
