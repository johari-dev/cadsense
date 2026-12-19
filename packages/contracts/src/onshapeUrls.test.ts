/**
 * Ways `parseOnshapeTabUrl` and `onshapeTabKey` could fail, written before the code:
 *
 *  1. Ids keep the address's case, so an upper-case address names another document than the
 *     lower-case one a project saved (the sidebar then never finds its project).
 *  2. It reads ids out of another site's address, or out of a query or fragment.
 *  3. It accepts an address with a user name, password or port, or plain http.
 *  4. It accepts more path after the tab, or a path with the wrong id length.
 *  5. It drops the workspace type, or accepts one other than w, v or m.
 *  6. A link with no tab is refused, though the server opens one as a document's workspace.
 *  7. Two addresses of one tab, with different queries or case, get different keys, a link
 *     with no tab gets a key, or a version and a workspace share one.
 *  8. It throws on text that is not an address.
 *
 * Ways `onshapeUrlConfiguration` and `onshapeSourceKey` could fail. The server keeps two
 * configurations of one tab as two projects, so the key must tell apart exactly what it does:
 *
 *  9. Two configurations of one tab get one key, so the sidebar stays on the first one's project
 *     while the page shows the second.
 * 10. An address that names no configuration gets a key other than its tab's key, or another key
 *     than the same tab with an empty `configuration`.
 * 11. The key changes with what the server ignores: the case of the ids, another query parameter,
 *     the order of the query, or the fragment. The sidebar would then start over for nothing.
 * 12. A configuration is trimmed or put in lower case. The server keeps it as written.
 * 13. A configuration that holds `&`, `=`, `;`, `+`, `?` or a space is written into the key as
 *     it is, so two configurations can share a key.
 * 14. Several `configuration` parameters are read as the first, though the server refuses such an
 *     address.
 * 15. A link with no tab, or text that is no address, gets a key, or throws.
 *
 * `allowedOnshapeCall` runs a call with the user's Onshape session, so a wrong yes is the failure
 * that counts. It must allow exactly what the server sends through a tab:
 *
 * C1. It allows another site: another host, a look-alike host, another scheme or port, or
 *     `cad.onshape.com` placed in the user-info part of an address.
 * C2. It allows a path outside the API version the server calls: `/api/` with no version,
 *     another version, or a path that only starts with the same letters.
 * C3. It judges the address as written, so `/api/v17/../../signout` passes as an API path.
 * C4. It misses an encoded `..` (`%2e%2e`), or one hidden behind an encoded slash or backslash.
 * C5. Broken percent-encoding throws, or passes unjudged.
 * C6. It allows a method that changes something: DELETE, PUT, PATCH, or a method in another case.
 * C7. It allows POST anywhere but the one export the server may start (a 3MF translation),
 *     or to one of those addresses with more path or a query after it.
 * C8. It allows an export with a body the server never sends: one that stores the result in the
 *     document, emails the user, translates to another format than 3MF, is not JSON, or is
 *     missing.
 * C9. It throws on text that is not an address.
 * C10. It returns the address as written, not the parsed one it judged, or drops the body.
 * C11. It refuses a read it should allow, such as one whose query holds dots or a document id,
 *     or allows a read that carries a body.
 * C12. The server's own check (`allowedOnshapeExport`) and the tab's disagree about an export.
 *
 * `onshapeConfigurationParameters` turns the configuration an address names into text for the
 * sidebar's header when Onshape gave no names for it. Ways it could fail:
 *
 * K1. Several parameters come back as one, one is lost, or their order changes.
 * K2. A quantity keeps Onshape's `+` ("0.762+meter") instead of the space it stands for.
 * K3. The float noise of Onshape's encoder shows ("0.7620000000000001"). Or the tidying changes a
 *     number as a person wrote it (0.0254, 1.5, 20), or touches a value that is not a number
 *     (List_a, true, "M5 bolt", 1e-4 written in a word).
 * K4. A unit is guessed or converted: meter shown as inch, or a unit added to a bare number.
 * K5. An encoded character in a value (%3B, %2B, %3D) shows encoded, or broken encoding throws.
 * K6. A value that holds `=` is cut at its second `=`.
 * K7. An empty configuration, an empty piece (`a=1;;b=2`, a trailing `;`) or a piece with no `=`
 *     throws, shows an empty entry, or loses the piece's text.
 *
 * `onshapeConfigurationNamesUrl` is Onshape's read of the names and display values a person sees
 * for that configuration. Ways it could fail:
 *
 * K8. It is built for an address that names no configuration, several, or no tab.
 * K9. The configuration reaches Onshape changed: `=`, `;`, `+`, `/`, a space or a letter outside
 *     ASCII is not encoded in the path, so Onshape decodes another configuration.
 * K10. It is not a read `allowedOnshapeCall` allows, so every tab refuses it, or it asks Onshape
 *      without display values (`includeDisplay`).
 * K11. It reads the workspace when the tab shows a version or a microversion.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  allowedOnshapeCall,
  allowedOnshapeExport,
  onshapeConfigurationNamesUrl,
  onshapeConfigurationParameters,
  onshapeSourceKey,
  onshapeTabKey,
  onshapeUrlConfiguration,
  parseOnshapeTabUrl,
} from "./onshapeUrls.ts";

const D = "a1".repeat(12);
const W = "b2".repeat(12);
const E = "c3".repeat(12);
const tab = `https://cad.onshape.com/documents/${D}/w/${W}/e/${E}`;

describe("parseOnshapeTabUrl", () => {
  it("reads the ids of a tab", () => {
    expect(parseOnshapeTabUrl(tab)).toEqual({
      documentId: D,
      workspaceType: "w",
      workspaceId: W,
      elementId: E,
    });
  });

  it("1: reads an upper-case address as the lower-case ids", () => {
    const upper = `https://CAD.Onshape.com/DOCUMENTS/${D.toUpperCase()}/V/${W.toUpperCase()}/E/${E.toUpperCase()}`;
    expect(parseOnshapeTabUrl(upper)).toEqual({
      documentId: D,
      workspaceType: "v",
      workspaceId: W,
      elementId: E,
    });
  });

  it("2: ignores the query and fragment, and refuses another site", () => {
    expect(parseOnshapeTabUrl(`${tab}?renderMode=0&uiState=x#frag`)).toEqual(
      parseOnshapeTabUrl(tab),
    );
    for (const url of [
      `https://evil.example/documents/${D}/w/${W}/e/${E}`,
      `https://cad.onshape.com.evil.example/documents/${D}/w/${W}/e/${E}`,
      `https://evil.example/?next=${tab}`,
      `https://cad.onshape.com/signin#/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });

  it("2: reads an enterprise stack's tab, which the server checks against its connection", () => {
    expect(parseOnshapeTabUrl(`https://acme.onshape.com/documents/${D}/w/${W}/e/${E}`)).toEqual(
      parseOnshapeTabUrl(tab),
    );
  });

  it("3: refuses credentials, a port and plain http", () => {
    for (const url of [
      `https://user:pass@cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
      `https://cad.onshape.com:8443/documents/${D}/w/${W}/e/${E}`,
      `http://cad.onshape.com/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });

  it("4: refuses another path", () => {
    for (const url of [
      `${tab}/extra`,
      `https://cad.onshape.com/documents/${D}/w/${W}/e/${E.slice(1)}`,
      `https://cad.onshape.com/documents/${D}`,
      `https://cad.onshape.com/x/documents/${D}/w/${W}/e/${E}`,
    ])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
    expect(parseOnshapeTabUrl(`${tab}/`)).toEqual(parseOnshapeTabUrl(tab));
  });

  it("5: keeps the workspace type, and refuses another", () => {
    expect(parseOnshapeTabUrl(tab.replace("/w/", "/m/"))?.workspaceType).toBe("m");
    expect(parseOnshapeTabUrl(tab.replace("/w/", "/x/"))).toBeNull();
  });

  it("6: reads a link with no tab", () => {
    expect(parseOnshapeTabUrl(`https://cad.onshape.com/documents/${D}/v/${W}`)).toEqual({
      documentId: D,
      workspaceType: "v",
      workspaceId: W,
    });
  });

  it("8: refuses text that is not an address, without throwing", () => {
    for (const url of ["", "not an address", `/documents/${D}/w/${W}/e/${E}`])
      expect(parseOnshapeTabUrl(url), url).toBeNull();
  });
});

describe("onshapeTabKey", () => {
  it("7: names a tab the same for every spelling of its address", () => {
    expect(onshapeTabKey(tab)).toBe(`${D}/w/${W}/${E}`);
    expect(onshapeTabKey(`${tab.replace(D, D.toUpperCase())}?renderMode=0`)).toBe(
      `${D}/w/${W}/${E}`,
    );
  });

  it("7: tells a version from a workspace", () => {
    expect(onshapeTabKey(tab.replace("/w/", "/v/"))).toBe(`${D}/v/${W}/${E}`);
    expect(onshapeTabKey(tab.replace("/w/", "/M/"))).toBe(`${D}/m/${W}/${E}`);
  });

  it("7: has no key for a link with no tab, or another address", () => {
    expect(onshapeTabKey(`https://cad.onshape.com/documents/${D}/w/${W}`)).toBeNull();
    expect(onshapeTabKey("https://cad.onshape.com/documents")).toBeNull();
  });
});

describe("onshapeUrlConfiguration", () => {
  const configuration = (url: string) => onshapeUrlConfiguration(new URL(url));

  it("10: reads no configuration as empty", () => {
    expect(configuration(tab)).toBe("");
    expect(configuration(`${tab}?configuration=`)).toBe("");
    expect(configuration(`${tab}?renderMode=0`)).toBe("");
  });

  it("12: keeps a configuration as written", () => {
    expect(configuration(`${tab}?configuration=Size%3DLarge`)).toBe("Size=Large");
    expect(configuration(`${tab}?configuration=%20size%3Dlarge%20`)).toBe(" size=large ");
    expect(configuration(`${tab}?configuration=Length%3D0.762%2Bmeter%3BHex%3DList_a`)).toBe(
      "Length=0.762+meter;Hex=List_a",
    );
  });

  it("14: has no answer for several", () => {
    expect(configuration(`${tab}?configuration=a&configuration=b`)).toBeNull();
    expect(configuration(`${tab}?configuration=a&configuration=a`)).toBeNull();
  });
});

describe("onshapeConfigurationParameters", () => {
  it.each([
    ["one quantity", "Length=0.508+meter", [["Length", "0.508 meter"]]],
    [
      "K1, K2: a quantity and a list option, in order",
      "Length=0.762+meter;Hex=List_a",
      [
        ["Length", "0.762 meter"],
        ["Hex", "List_a"],
      ],
    ],
    [
      "K1: four parameters",
      "Length=0.508+meter;Hook=Wide;Motor=List_k60;Spool=0.0381+meter",
      [
        ["Length", "0.508 meter"],
        ["Hook", "Wide"],
        ["Motor", "List_k60"],
        ["Spool", "0.0381 meter"],
      ],
    ],
    [
      "K3: the encoder's float noise",
      "EffectiveLength=0.7620000000000001+meter",
      [["EffectiveLength", "0.762 meter"]],
    ],
    ["K3: noise in an exponent", "Bore=1.0160000000000002E-4+meter", [["Bore", "0.0001016 meter"]]],
    [
      "K3: numbers as written",
      "A=0.0254+meter;B=1.5;C=20;D=-3.25+degree",
      [
        ["A", "0.0254 meter"],
        ["B", "1.5"],
        ["C", "20"],
        ["D", "-3.25 degree"],
      ],
    ],
    [
      "K3: values that are not numbers",
      "A=true;B=M5+bolt;C=List_1e4;D=1e-4mm;E=0x10",
      [
        ["A", "true"],
        ["B", "M5 bolt"],
        ["C", "List_1e4"],
        ["D", "1e-4mm"],
        ["E", "0x10"],
      ],
    ],
    ["K4: no unit is added", "Count=4", [["Count", "4"]]],
    [
      "K5: encoded characters",
      "Name=a%3Bb%2Bc%3Dd;Bad=50%",
      [
        ["Name", "a;b+c=d"],
        ["Bad", "50%"],
      ],
    ],
    ["K6: a value with =", "Expr=a=b", [["Expr", "a=b"]]],
    [
      "K7: empty pieces and a piece with no =",
      "a=1;;b=2;Lonely;",
      [
        ["a", "1"],
        ["b", "2"],
        ["Lonely", ""],
      ],
    ],
    ["K7: nothing", "", []],
  ])("%s", (_name, configuration, expected) => {
    expect(
      onshapeConfigurationParameters(configuration).map(({ id, value }) => [id, value]),
    ).toEqual(expected);
  });
});

describe("onshapeConfigurationNamesUrl", () => {
  const api = "https://cad.onshape.com/api/v17";

  it("K10: is a read of the configuration's display values that a tab may make", () => {
    const url = onshapeConfigurationNamesUrl(
      `${tab}?configuration=${encodeURIComponent("EffectiveLength=0.762+meter")}`,
    );
    expect(url).toBe(
      `${api}/elements/d/${D}/w/${W}/e/${E}/configurationencodings/EffectiveLength%3D0.762%2Bmeter?includeDisplay=true`,
    );
    expect(allowedOnshapeCall("GET", url ?? "")).toEqual({ method: "GET", url });
  });

  it("K9: encodes every character Onshape could read as another configuration", () => {
    const configuration = "Name=a b/c;Size=Grö+ße&x?y#z";
    const url = onshapeConfigurationNamesUrl(
      `${tab}?configuration=${encodeURIComponent(configuration)}`,
    );
    const last = new URL(url ?? "").pathname.split("/").at(-1) ?? "";
    expect(last).toMatch(/^[\w%.~!*'()-]+$/);
    expect(decodeURIComponent(last)).toBe(configuration);
  });

  it("K11: reads the version or microversion the tab shows", () => {
    for (const type of ["v", "m"]) {
      const url = onshapeConfigurationNamesUrl(
        `https://cad.onshape.com/documents/${D}/${type}/${W}/e/${E}?configuration=a%3D1`,
      );
      expect(url).toContain(`/elements/d/${D}/${type}/${W}/e/${E}/`);
    }
  });

  it.each([
    ["no configuration", tab],
    ["an empty configuration", `${tab}?configuration=`],
    ["several", `${tab}?configuration=a%3D1&configuration=b%3D2`],
    ["no tab", `https://cad.onshape.com/documents/${D}/w/${W}?configuration=a%3D1`],
    ["no address", "configuration=a%3D1"],
  ])("K8: is none for %s", (_name, url) => {
    expect(onshapeConfigurationNamesUrl(url)).toBeNull();
  });
});

describe("onshapeSourceKey", () => {
  const short = `${tab}?configuration=Length%3DShort`;
  const long = `${tab}?configuration=Length%3DLong`;

  it("9: tells two configurations of one tab apart", () => {
    expect(onshapeSourceKey(short)).not.toBe(onshapeSourceKey(long));
    expect(onshapeSourceKey(short)).not.toBe(onshapeSourceKey(tab));
  });

  it("10: is the tab's key for an address that names no configuration", () => {
    expect(onshapeSourceKey(tab)).toBe(onshapeTabKey(tab));
    expect(onshapeSourceKey(`${tab}?configuration=`)).toBe(onshapeTabKey(tab));
  });

  it("11: is the same for every spelling of one source's address", () => {
    const key = onshapeSourceKey(long);
    expect(key).toBe(`${D}/w/${W}/${E}?configuration=Length%3DLong`);
    expect(onshapeSourceKey(long.replace(D, D.toUpperCase()))).toBe(key);
    expect(onshapeSourceKey(`${tab}?renderMode=0&configuration=Length%3DLong&uiState=1#x`)).toBe(
      key,
    );
    expect(onshapeSourceKey(`${tab}?renderMode=0#x`)).toBe(onshapeTabKey(tab));
  });

  it("12: keeps a configuration's case and spaces", () => {
    expect(onshapeSourceKey(`${tab}?configuration=length%3Dlong`)).not.toBe(onshapeSourceKey(long));
    expect(onshapeSourceKey(`${tab}?configuration=Length%3DLong%20`)).not.toBe(
      onshapeSourceKey(long),
    );
  });

  it("13: encodes a configuration, so no two share a key", () => {
    const keys = ["a=1&b", "a=1", "a=1;b=2", "a=1 b", "a=1+b", "a=1?configuration=b"].map((value) =>
      onshapeSourceKey(`${tab}?configuration=${encodeURIComponent(value)}`),
    );
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[0-9a-fw/]+\?configuration=[\w%.~!*'()-]+$/);
  });

  it("14: has no key for an address with several configurations", () => {
    expect(onshapeSourceKey(`${tab}?configuration=a&configuration=b`)).toBeNull();
  });

  it("15: has no key for a link with no tab, or text that is no address", () => {
    expect(
      onshapeSourceKey(`https://cad.onshape.com/documents/${D}/w/${W}?configuration=a`),
    ).toBeNull();
    expect(onshapeSourceKey("not an address")).toBeNull();
    expect(onshapeSourceKey("")).toBeNull();
  });
});

describe("allowedOnshapeCall", () => {
  const api = "https://cad.onshape.com/api/v17";
  const exportPath = (kind = "assemblies", version = "w", end = "translations") =>
    `${api}/${kind}/d/${D}/${version}/${W}/e/${E}/${end}`;
  /** The body the server sends to start an export (`OnshapeBulkAcquisition.ts`). */
  const serverBody = {
    storeInDocument: false,
    notifyUser: false,
    grouping: true,
    formatName: "3MF",
    resolution: "coarse",
    unit: "METER",
    allowFaultyParts: true,
    configuration: "",
    correlationId: "key",
  };
  const json = (body: unknown) => JSON.stringify(body);

  it("allows a read of the API and returns the parsed address", () => {
    expect(allowedOnshapeCall("GET", `${api}/documents/d/${D}/w/${W}/elements`)).toEqual({
      method: "GET",
      url: `${api}/documents/d/${D}/w/${W}/elements`,
    });
    // C11: dots and ids in the query are not path segments.
    expect(
      allowedOnshapeCall("GET", `${api}/documents?q=..&linkDocumentId=${D}&v=1.2`),
    ).not.toBeNull();
    expect(allowedOnshapeCall("GET", `${api}/users/sessioninfo`)).not.toBeNull();
  });

  it("C11: refuses a read that carries a body", () => {
    expect(allowedOnshapeCall("GET", `${api}/users/sessioninfo`, "{}")).toBeNull();
    expect(allowedOnshapeCall("GET", `${api}/users/sessioninfo`, "")).toBeNull();
  });

  it.each([
    "https://evil.example/api/v17/users/sessioninfo",
    "https://cad.onshape.com.evil.example/api/v17/users/sessioninfo",
    "https://cad.onshape.com@evil.example/api/v17/users/sessioninfo",
    "https://user:pass@cad.onshape.com/api/v17/users/sessioninfo",
    "http://cad.onshape.com/api/v17/users/sessioninfo",
    "https://cad.onshape.com:8443/api/v17/users/sessioninfo",
    "https://team.onshape.com/api/v17/users/sessioninfo",
  ])("C1: refuses another site: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it.each([
    "https://cad.onshape.com/api/users/sessioninfo",
    "https://cad.onshape.com/api/v/users",
    "https://cad.onshape.com/api/vx/users",
    "https://cad.onshape.com/api/v16/users/sessioninfo",
    "https://cad.onshape.com/api/v170/users/sessioninfo",
    "https://cad.onshape.com/apix/v17/users",
    "https://cad.onshape.com/api/v17",
    "https://cad.onshape.com/signout",
    "https://cad.onshape.com/",
  ])("C2: refuses a path outside the API version the server calls: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it.each([
    "https://cad.onshape.com/api/../signout",
    "https://cad.onshape.com/api/v17/../../signout",
    "https://cad.onshape.com/api/%2e%2e/signout",
    "https://cad.onshape.com/api/v17/%2E%2E/%2e%2e/signout",
    "https://cad.onshape.com/api/v17/..%2f..%2f..%2fsignout",
    "https://cad.onshape.com/api/v17/..%5c..%5csignout",
    "https://cad.onshape.com/api/v17/x%2f..%2f..%2f..%2fsignout",
    "https://cad.onshape.com/api/v17/.%2fusers",
    "https://cad.onshape.com\\@evil.example/api/v17/users",
  ])("C3, C4: refuses traversal, plain or encoded: %s", (url) => {
    expect(allowedOnshapeCall("GET", url)).toBeNull();
  });

  it("C3, C10: a traversal that stays inside the API is judged, and returned, as the parsed path", () => {
    expect(allowedOnshapeCall("GET", `${api}/documents/../users/sessioninfo`)).toEqual({
      method: "GET",
      url: `${api}/users/sessioninfo`,
    });
  });

  it("C5, C9: refuses broken encoding and text that is not an address, without throwing", () => {
    expect(allowedOnshapeCall("GET", `${api}/users/%zz`)).toBeNull();
    expect(allowedOnshapeCall("GET", `${api}/users/%`)).toBeNull();
    expect(allowedOnshapeCall("GET", "")).toBeNull();
    expect(allowedOnshapeCall("GET", "/api/v17/users/sessioninfo")).toBeNull();
    expect(allowedOnshapeCall("GET", "not an address")).toBeNull();
  });

  it.each(["DELETE", "PUT", "PATCH", "HEAD", "OPTIONS", "get", "post", ""])(
    "C6: refuses the method %s",
    (method) => {
      expect(allowedOnshapeCall(method, `${api}/documents/${D}`)).toBeNull();
      expect(allowedOnshapeCall(method, exportPath(), json(serverBody))).toBeNull();
    },
  );

  it("C7, C10: allows the export POSTs the server may send, and returns the body", () => {
    for (const kind of ["assemblies", "partstudios"])
      for (const version of ["w", "v"])
        expect(
          allowedOnshapeCall("POST", exportPath(kind, version, "translations"), json(serverBody)),
        ).toEqual({
          method: "POST",
          url: exportPath(kind, version, "translations"),
          body: json(serverBody),
        });
    // The server never starts a glTF export.
    const gltf = json({ storeInDocument: false, notifyUser: false });
    expect(allowedOnshapeCall("POST", exportPath("assemblies", "w", "export/gltf"), gltf)).toBe(
      null,
    );
  });

  it.each([
    `${api}/partstudios/d/${D}/w/${W}/e/${E}/features`,
    `${api}/assemblies/d/${D}/w/${W}/e/${E}/export/gltf/extra`,
    `${api}/assemblies/d/${D}/w/${W}/e/${E}/export/step`,
    `${api}/assemblies/d/${D}/w/${W}/e/${E}/translations/../../x`,
    `${api}/assemblies/d/${D}/w/${W}/e/${E}/translations/extra`,
    `${api}/assemblies/d/${D}/w/${W}/e/${E}/translations?x=1`,
    `${api}/assemblies/d/${D}/m/${W}/e/${E}/translations`,
    `${api}/documents/d/${D}/w/${W}/e/${E}/translations`,
    `${api}/documents`,
    `${api}/assemblies/d/short/w/${W}/e/${E}/translations`,
    `https://cad.onshape.com/api/v16/assemblies/d/${D}/w/${W}/e/${E}/translations`,
  ])("C7: refuses POST anywhere else: %s", (url) => {
    expect(allowedOnshapeCall("POST", url, json(serverBody))).toBeNull();
  });

  it.each([
    ["stored in the document", json({ ...serverBody, storeInDocument: true })],
    ["with no storeInDocument", json({ ...serverBody, storeInDocument: undefined })],
    ["that emails the user", json({ ...serverBody, notifyUser: true })],
    ["in another format", json({ ...serverBody, formatName: "STEP" })],
    ["with no format", json({ ...serverBody, formatName: undefined })],
    ["with storeInDocument as text", json({ ...serverBody, storeInDocument: "false" })],
    ["that is an array", json([serverBody])],
    ["that is null", "null"],
    ["that is not JSON", "{storeInDocument:false"],
  ])("C8: refuses an export body %s", (_name, body) => {
    expect(allowedOnshapeCall("POST", exportPath(), body)).toBeNull();
  });

  it("C8: refuses an export with no body", () => {
    expect(allowedOnshapeCall("POST", exportPath())).toBeNull();
  });

  it("C12: the server's check agrees with the tab's on each export", () => {
    const path = new URL(exportPath()).pathname;
    expect(allowedOnshapeExport(path, serverBody)).toBe(true);
    expect(allowedOnshapeExport(path, { ...serverBody, notifyUser: true })).toBe(false);
    expect(allowedOnshapeExport(path.replace("/translations", "/features"), serverBody)).toBe(
      false,
    );
  });
});
