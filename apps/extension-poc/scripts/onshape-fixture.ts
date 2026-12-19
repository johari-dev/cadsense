/**
 * PROTOTYPE. A stand-in for Onshape, for end-to-end runs that must not depend on Onshape or on
 * an Onshape account: one document with one Part Studio that holds one part, a box. Each
 * `change()` is a new revision of the document in which the box is 0.1 m longer, as if the
 * student edited it.
 *
 *   const onshape = onshapeFixture();
 *   await onshape.install(browser);        // the browser's https://cad.onshape.com is this
 *   await page.goto(onshape.tabUrl);
 *   onshape.change();                     // Onshape has a new revision
 *   onshape.unanswered;                   // each call this stand-in had no answer for
 *
 * It answers inside the browser, as a route on the whole browser context, so the rest of the
 * path is real: the content script on the "Onshape" page, the extension's background making the
 * server's calls, the native host and its relay, and the server reading the model through them.
 * The browser is signed in as a fixture user, so the model downloads and syncs as it does for a
 * signed-in student. It proves nothing about Onshape's real answers.
 */
import type { BrowserContext, Route } from "playwright-core";

const DOCUMENT_ID = "0f1e2d3c4b5a69788796a5b4";
const WORKSPACE_ID = "1f1e2d3c4b5a69788796a5b4";
const ELEMENT_ID = "2f1e2d3c4b5a69788796a5b4";
const PART_ID = "JHD";
const USER_ID = "3f1e2d3c4b5a69788796a5b4";

/**
 * A binary glTF of one box, `length` meters along x and 0.05 m across, as Onshape exports one
 * part: positions, indices, one mesh, one node.
 */
function boxGlb(length: number) {
  const [x, y, z] = [length / 2, 0.025, 0.025];
  const corners = [
    [-x, -y, -z],
    [x, -y, -z],
    [x, y, -z],
    [-x, y, -z],
    [-x, -y, z],
    [x, -y, z],
    [x, y, z],
    [-x, y, z],
  ];
  const faces = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6]
    .concat([1, 2, 6, 1, 6, 5, 3, 0, 4, 3, 4, 7])
    .flat();
  const positions = Buffer.from(new Float32Array(corners.flat()).buffer);
  const indices = Buffer.from(new Uint16Array(faces).buffer);
  const bin = Buffer.concat([positions, indices, Buffer.alloc((4 - (indices.length % 4)) % 4)]);
  const text = Buffer.from(
    JSON.stringify({
      asset: { version: "2.0", generator: "cadsense onshape fixture" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: "Roller" }],
      meshes: [{ name: "Roller", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: positions.length, target: 34962 },
        { buffer: 0, byteOffset: positions.length, byteLength: indices.length, target: 34963 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: corners.length,
          type: "VEC3",
          min: [-x, -y, -z],
          max: [x, y, z],
        },
        { bufferView: 1, componentType: 5123, count: faces.length, type: "SCALAR" },
      ],
    }),
  );
  const json = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const chunk = (type: number, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, body]);
  };
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  return Buffer.concat([header, chunk(0x4e4f534a, json), chunk(0x004e4942, bin)]);
}

/** The page Onshape serves for the tab, titled "Document | Tab" as the content script reads. */
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>Fixture roller | Part Studio 1</title></head>
<body style="margin:0;font:14px system-ui;background:#f4f5f7">
<main style="padding:24px"><h1>Fixture roller</h1>
<p>A stand-in for an Onshape Part Studio, for end-to-end runs.</p></main></body></html>`;

/** The stand-in. See the top of this file. */
export function onshapeFixture() {
  let revision = 1;
  /** The current revision's id: 24 hexadecimal characters, as Onshape's are. */
  const microversion = () => revision.toString(16).padStart(24, "a");
  /** Each call it had no answer for, with its query. */
  const unanswered: string[] = [];

  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const answer = (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith(`/documents/${DOCUMENT_ID}/`))
      return route.fulfill({ status: 200, contentType: "text/html", body: PAGE });
    // `/api/v17/...`, `/api/v10/...` or `/api/...`: the version does not matter here.
    const api = url.pathname.replace(/^\/api(?:\/v\d+)?/, "");
    const workspace = `/d/${DOCUMENT_ID}/w/${WORKSPACE_ID}`;
    const revisionPath = `/d/${DOCUMENT_ID}/m/${microversion()}`;
    const element = {
      id: ELEMENT_ID,
      name: "Part Studio 1",
      elementType: "PARTSTUDIO",
      microversionId: microversion(),
    };
    const part = {
      partId: PART_ID,
      name: "Roller",
      bodyType: "solid",
      isHidden: false,
      isMesh: false,
      elementId: ELEMENT_ID,
      appearance: { color: { red: 35, green: 110, blue: 190 }, opacity: 255 },
    };
    switch (api) {
      case "/users/sessioninfo":
        return json(route, { id: USER_ID, name: "Fixture Student" });
      case `/documents/${DOCUMENT_ID}`:
        return json(route, {
          id: DOCUMENT_ID,
          name: "Fixture roller",
          defaultWorkspace: { id: WORKSPACE_ID, microversion: microversion() },
        });
      case `/documents${workspace}/currentmicroversion`:
        return json(route, { microversion: microversion() });
      case `/documents${workspace}/elements`:
      case `/documents${revisionPath}/elements`:
        return json(route, [element]);
      case `/parts${revisionPath}/e/${ELEMENT_ID}`:
      case `/parts${revisionPath}`:
        return json(route, [part]);
      case `/parts${revisionPath}/e/${ELEMENT_ID}/partid/${PART_ID}/gltf`:
      case `/partstudios${revisionPath}/e/${ELEMENT_ID}/gltf`:
        return route.fulfill({
          status: 200,
          contentType: "model/gltf-binary",
          body: boxGlb(0.2 + 0.1 * (revision - 1)),
        });
    }
    if (!url.pathname.startsWith("/api/")) return route.fulfill({ status: 404, body: "" });
    unanswered.push(`${route.request().method()} ${url.pathname}?${url.searchParams}`);
    return json(route, { message: "Not in the Onshape fixture", status: 404 }, 404);
  };

  return {
    tabUrl: `https://cad.onshape.com/documents/${DOCUMENT_ID}/w/${WORKSPACE_ID}/e/${ELEMENT_ID}`,
    documentId: DOCUMENT_ID,
    microversion,
    unanswered,
    /** Onshape has a new revision: the box is 0.1 m longer. Gives the revision's id. */
    change: () => {
      revision += 1;
      return microversion();
    },
    /** Makes the browser's https://cad.onshape.com this stand-in, for every page and worker. */
    install: (browser: BrowserContext) =>
      browser.route((url) => url.hostname === "cad.onshape.com", answer),
  };
}
