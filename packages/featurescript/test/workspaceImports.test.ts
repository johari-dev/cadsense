import { describe, expect, it } from "vite-plus/test";
import { workspaceImports } from "../src/index.ts";

/**
 * `workspaceImports` tells the server which other workspace files a script loads. Failure modes:
 * - An import written with single quotes, or with `version` before `path`, is missed.
 * - A commented-out import is listed.
 * - A std import, or an import of another Onshape document's element, is listed.
 * - A workspace folder that only looks like std (`onshape/stdx/`) is left out.
 * - A source that doesn't parse throws, or lists imports from the part that did parse.
 */
describe("workspaceImports", () => {
  it("lists workspace paths in either quote style and argument order", () => {
    const source = `FeatureScript 3083;
import(path : "onshape/std/geometry.fs", version : "3083.0");
import(path : "double.fs", version : "");
import(path : 'single.fs', version : '');
import(version : "", path : "wiring/reordered.fs");
ns::import(path : "../named.fs", version : "");
// import(path : "line-comment.fs", version : "");
/* import(path : "block-comment.fs", version : ""); */
import(path : "onshape/stdx/x.fs", version : "");
import(path : "0123456789abcdef01234567", version : "89abcdef0123456789abcdef");
import(path : "0123456789abcdef01234567/89abcdef0123456789abcdef/fedcba9876543210fedcba98", version : "");
`;
    expect(workspaceImports(source)).toEqual([
      "double.fs",
      "single.fs",
      "wiring/reordered.fs",
      "../named.fs",
      "onshape/stdx/x.fs",
    ]);
  });

  it("lists nothing for a source with only std imports, or none", () => {
    expect(
      workspaceImports(
        'FeatureScript 3083;\nimport(path : "onshape/std/geometry.fs", version : "3083.0");\n',
      ),
    ).toEqual([]);
    expect(workspaceImports("")).toEqual([]);
  });

  it("lists nothing for a source that doesn't parse", () => {
    expect(
      workspaceImports(
        'FeatureScript 3083;\nimport(path : "before.fs", version : "");\nfunction broken( {\n',
      ),
    ).toEqual([]);
    expect(workspaceImports('import(version : "");')).toEqual([]);
  });
});
