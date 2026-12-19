/**
 * Ways the sidebar's contract could fail, written before the code:
 *
 *  1. The extension's decoder and the Schema disagree on a message, so one hop passes what the
 *     next drops, or the other way round.
 *  2. A message passes with a value no sender sends: another panel state, a route with a query,
 *     fragment, host or backslash, a tab of another site or with no tab id, a title that is not
 *     text. Any script in the Onshape page can post to desktop.html, so this must hold there.
 *  3. A decoded message keeps keys it did not declare, which would then travel on.
 *  4. Text, null or a number throws instead of decoding to nothing.
 *  5. The address the content script builds does not read back as the same tab and name in the
 *     app, for names with spaces, `&`, `#` or `+`.
 *  6. desktop.html opens the app at a route from `?path=` that is not one of the app's, or passes
 *     `path` on to the app, or drops the rest of its query.
 *  7. The token does not read back, or the fragment keeps it, or loses what else it held.
 *  8. A tab's `opened` flag or Onshape session is dropped on the way, so the app never learns that
 *     the user opened the sidebar there, or who is signed in. Or a broken one passes: an `opened`
 *     that is not true or false, a session with no sign-in flag, a name that is not text, a key
 *     present with no value. The two decoders must agree on each.
 * 10. A tab's configuration names (`configurationNames`, Onshape's names and display values for
 *     the configuration its address names) are dropped on the way, so the header shows only the
 *     address's ids. Or a broken list passes: not an array, an entry that is not an object, a
 *     name or value that is not text, a missing key. Or an entry keeps a key it did not declare.
 *     A message without the list, from a content script older than it, must still pass.
 *  9. The app's word on its server ("connected", "lost") is dropped on the way to desktop.html,
 *     so a page whose server went away stays a dead frame. Or another word passes, and
 *     desktop.html starts over for nothing. Or the word carries an address along.
 * 10. The app is not told the desktop is older than the extension, or the desktop's version does
 *     not read back (so a dismissal cannot be kept for that version), or an unknown version reads
 *     as nothing to tell.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SidebarEmbedMessage } from "./browserExtension.ts";
import {
  decodeSidebarEmbedMessage,
  embeddedAppUrl,
  fullTabSearch,
  readEmbedSearch,
  sidebarEmbedSearch,
  takeEmbedToken,
} from "./sidebarEmbed.ts";
import { readDesktopUpdate, withDesktopUpdate } from "./desktopUpdate.ts";

const tabUrl = `https://cad.onshape.com/documents/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;
const decodeWithSchema = Schema.decodeUnknownOption(SidebarEmbedMessage);

const messages: ReadonlyArray<readonly [string, unknown]> = [
  ["ready", { cadsensePanel: "ready" }],
  ["close", { cadsensePanel: "close" }],
  ["another panel state", { cadsensePanel: "open" }],
  ["a route", { cadsenseOpenTab: "/env/thread" }],
  ["the index", { cadsenseOpenTab: "/" }],
  ["a route with a query", { cadsenseOpenTab: "/env/thread?x=1" }],
  ["a route with a fragment", { cadsenseOpenTab: "/env#x" }],
  ["another host", { cadsenseOpenTab: "//evil.example/x" }],
  ["a backslash host", { cadsenseOpenTab: "/\\evil.example" }],
  ["a full address", { cadsenseOpenTab: "https://evil.example/" }],
  ["a route that is not text", { cadsenseOpenTab: 3 }],
  ["a tab", { cadsenseTab: { url: tabUrl, title: "Part Studio 1" } }],
  ["a tab with no name yet", { cadsenseTab: { url: `${tabUrl}?x=1`, title: "" } }],
  [
    "an upper-case tab",
    {
      cadsenseTab: {
        url: tabUrl.toUpperCase().replace("HTTPS://CAD.ONSHAPE.COM", "https://cad.onshape.com"),
        title: "x",
      },
    },
  ],
  [
    "a tab of another site",
    { cadsenseTab: { url: tabUrl.replace("cad.onshape.com", "evil.example"), title: "x" } },
  ],
  ["a tab of another stack", { cadsenseTab: { url: tabUrl.replace("cad.", "acme."), title: "x" } }],
  ["a document with no tab", { cadsenseTab: { url: tabUrl.replace(/\/e\/.*/, ""), title: "x" } }],
  ["a tab with no title", { cadsenseTab: { url: tabUrl } }],
  ["a title that is not text", { cadsenseTab: { url: tabUrl, title: null } }],
  ["a tab that is not an object", { cadsenseTab: tabUrl }],
  ["extra keys", { cadsensePanel: "ready", from: "page", cadsenseTab: 1 }],
  ["a bad panel and a good route", { cadsensePanel: "x", cadsenseOpenTab: "/a" }],
  ["an extra key in a tab", { cadsenseTab: { url: tabUrl, title: "x", extra: 1 } }],
  ["an opened tab", { cadsenseTab: { url: tabUrl, title: "x", opened: true } }],
  [
    "a tab with a session",
    { cadsenseTab: { url: tabUrl, title: "x", session: { signedIn: true, name: "Ada L" } } },
  ],
  [
    "a tab with a nameless session",
    { cadsenseTab: { url: tabUrl, title: "", session: { signedIn: false, name: null } } },
  ],
  ["an opened flag that is text", { cadsenseTab: { url: tabUrl, title: "x", opened: "yes" } }],
  ["an opened key with no value", { cadsenseTab: { url: tabUrl, title: "x", opened: undefined } }],
  [
    "a session with no sign-in flag",
    { cadsenseTab: { url: tabUrl, title: "x", session: { name: "Ada" } } },
  ],
  [
    "a session name that is not text",
    { cadsenseTab: { url: tabUrl, title: "x", session: { signedIn: true, name: 3 } } },
  ],
  [
    "a session with no name key",
    { cadsenseTab: { url: tabUrl, title: "x", session: { signedIn: true } } },
  ],
  ["a session that is not an object", { cadsenseTab: { url: tabUrl, title: "x", session: true } }],
  [
    "an extra key in a session",
    {
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        session: { signedIn: true, name: null, token: "t" },
      },
    },
  ],
  [
    "a tab with configuration names",
    {
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        configurationNames: [{ id: "Length", name: "Length", value: "30 in" }],
      },
    },
  ],
  [
    "a tab with no configuration names",
    { cadsenseTab: { url: tabUrl, title: "x", configurationNames: [] } },
  ],
  [
    "configuration names that are not a list",
    { cadsenseTab: { url: tabUrl, title: "x", configurationNames: { Length: "30 in" } } },
  ],
  [
    "a configuration name that is not an object",
    { cadsenseTab: { url: tabUrl, title: "x", configurationNames: ["Length = 30 in"] } },
  ],
  [
    "a configuration value that is not text",
    {
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        configurationNames: [{ id: "Length", name: "Length", value: 30 }],
      },
    },
  ],
  [
    "a configuration name with no id",
    { cadsenseTab: { url: tabUrl, title: "x", configurationNames: [{ name: "L", value: "1" }] } },
  ],
  [
    "an extra key in a configuration name",
    {
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        configurationNames: [{ id: "L", name: "L", value: "1", html: "<b>" }],
      },
    },
  ],
  ["a connected server", { cadsenseServer: "connected" }],
  ["a lost server", { cadsenseServer: "lost" }],
  ["another word on the server", { cadsenseServer: "reconnecting" }],
  ["a server word that is not text", { cadsenseServer: true }],
  ["a lost server with an address", { cadsenseServer: "lost", httpUrl: "http://evil.example/" }],
  ["a bad route and a lost server", { cadsenseOpenTab: "//evil.example", cadsenseServer: "lost" }],
  ["nothing known", { type: "other" }],
  ["an array", [{ cadsensePanel: "ready" }]],
  ["text", "cadsensePanel"],
  ["null", null],
  ["a number", 1],
  ["undefined", undefined],
];

describe("decodeSidebarEmbedMessage", () => {
  it.each(messages)("1, 3, 4: gives the Schema's answer for %s", (_name, data) => {
    expect(decodeSidebarEmbedMessage(data)).toEqual(Option.getOrNull(decodeWithSchema(data)));
  });

  it("2: passes only what senders send", () => {
    const passed = messages
      .filter(([, data]) => decodeSidebarEmbedMessage(data) !== null)
      .map(([name]) => name);
    expect(passed).toEqual([
      "ready",
      "close",
      "a route",
      "the index",
      "a tab",
      "a tab with no name yet",
      "an upper-case tab",
      "extra keys",
      "a bad panel and a good route",
      "an extra key in a tab",
      "an opened tab",
      "a tab with a session",
      "a tab with a nameless session",
      "an extra key in a session",
      "a tab with configuration names",
      "a tab with no configuration names",
      "an extra key in a configuration name",
      "a connected server",
      "a lost server",
      "a lost server with an address",
      "a bad route and a lost server",
    ]);
  });

  it("9: keeps the app's word on its server, and nothing else", () => {
    expect(
      decodeSidebarEmbedMessage({ cadsenseServer: "lost", httpUrl: "http://evil.example/" }),
    ).toEqual({ cadsenseServer: "lost" });
    expect(decodeSidebarEmbedMessage({ cadsenseServer: "connected" })).toEqual({
      cadsenseServer: "connected",
    });
  });

  it("8: keeps a tab's opened flag and session, and nothing else", () => {
    expect(
      decodeSidebarEmbedMessage({
        cadsenseTab: {
          url: tabUrl,
          title: "x",
          opened: true,
          session: { signedIn: true, name: "Ada L", token: "t" },
          extra: 1,
        },
      }),
    ).toEqual({
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        opened: true,
        session: { signedIn: true, name: "Ada L" },
      },
    });
  });

  it("10: keeps a tab's configuration names, and nothing else in them", () => {
    expect(
      decodeSidebarEmbedMessage({
        cadsenseTab: {
          url: tabUrl,
          title: "x",
          configurationNames: [
            { id: "EffectiveLength", name: "EffectiveLength", value: "30 in", explicit: true },
            { id: "List_a", name: "Hex Material", value: "7075" },
          ],
        },
      }),
    ).toEqual({
      cadsenseTab: {
        url: tabUrl,
        title: "x",
        configurationNames: [
          { id: "EffectiveLength", name: "EffectiveLength", value: "30 in" },
          { id: "List_a", name: "Hex Material", value: "7075" },
        ],
      },
    });
  });
});

describe("the sidebar's addresses", () => {
  it("5: a tab and its name read back in the app", () => {
    const tab = { url: `${tabUrl}?config=a&b`, title: "Gear & shaft #2 + 3 " };
    expect(readEmbedSearch(`?${sidebarEmbedSearch(tab)}`)).toEqual({
      embed: "sidebar",
      onshapeTab: tab,
    });
    expect(readEmbedSearch("?embed=sidebar")).toEqual({ embed: "sidebar", onshapeTab: null });
    expect(readEmbedSearch(`?onshape=${encodeURIComponent(tabUrl)}`).onshapeTab).toEqual({
      url: tabUrl,
      title: "",
    });
    expect(readEmbedSearch("").embed).toBeNull();
    expect(readEmbedSearch("?embed=other").embed).toBeNull();
  });

  it("10: a desktop older than the extension reads back with its version, and an unknown one as empty", () => {
    const search = withDesktopUpdate(
      `?${sidebarEmbedSearch({ url: tabUrl, title: "A" })}`,
      "1.2&3",
    );
    expect(readDesktopUpdate(search)).toBe("1.2&3");
    expect(readEmbedSearch(search)).toEqual({
      embed: "sidebar",
      onshapeTab: { url: tabUrl, title: "A" },
    });
    expect(readDesktopUpdate(withDesktopUpdate("", ""))).toBe("");
    expect(readDesktopUpdate(`?${sidebarEmbedSearch({ url: tabUrl, title: "A" })}`)).toBeNull();
    // Through desktop.html to the app, as the rest of its query goes.
    const app = new URL(embeddedAppUrl({ server: "http://127.0.0.1:1/", search, token: "t" }));
    expect(readDesktopUpdate(app.search)).toBe("1.2&3");
  });

  it("6: desktop.html opens the app at its route, with the rest of its query and the token", () => {
    const server = "http://127.0.0.1:3773/";
    const app = new URL(
      embeddedAppUrl({ server, search: `?${fullTabSearch("/env/thread one")}`, token: "t&k=1" }),
    );
    expect(app.origin).toBe("http://127.0.0.1:3773");
    expect(app.pathname).toBe("/env/thread%20one");
    expect(app.search).toBe("?embed=off");
    expect(takeEmbedToken(app.hash).token).toBe("t&k=1");

    const sidebar = new URL(
      embeddedAppUrl({
        server,
        search: `?${sidebarEmbedSearch({ url: tabUrl, title: "A" })}`,
        token: "t",
      }),
    );
    expect(sidebar.pathname).toBe("/");
    expect(readEmbedSearch(sidebar.search).onshapeTab).toEqual({ url: tabUrl, title: "A" });

    for (const path of ["//evil.example/x", "https://evil.example/", "/a?b", "x"])
      expect(
        new URL(embeddedAppUrl({ server, search: `?path=${encodeURIComponent(path)}`, token: "t" }))
          .href,
        path,
      ).toBe("http://127.0.0.1:3773/#cadsense-token=t");
  });

  it("7: the token leaves the fragment and the rest stays", () => {
    expect(takeEmbedToken("#cadsense-token=abc")).toEqual({ token: "abc", hash: "" });
    expect(takeEmbedToken("#a=1&cadsense-token=abc")).toEqual({ token: "abc", hash: "#a=1" });
    expect(takeEmbedToken("#a=1")).toEqual({ token: null, hash: "#a=1" });
    expect(takeEmbedToken("")).toEqual({ token: null, hash: "" });
  });
});
