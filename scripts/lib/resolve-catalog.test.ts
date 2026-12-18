import { assert, describe, it } from "@effect/vitest";

import { resolveCatalogDependencies } from "./resolve-catalog.ts";

describe("resolveCatalogDependencies", () => {
  const catalog = { effect: "4.0.0-beta.1", react: "^19.0.0", "react-alias": "19.1.0" };

  it("replaces catalog specs and leaves every other spec untouched", () => {
    assert.deepStrictEqual(
      resolveCatalogDependencies(
        {
          effect: "catalog:",
          react: "catalog: react-alias ",
          "@cadsense/shared": "workspace:*",
          yaml: "^2.0.0",
        },
        catalog,
        "@cadsense/server",
      ),
      {
        effect: "4.0.0-beta.1",
        react: "19.1.0",
        "@cadsense/shared": "workspace:*",
        yaml: "^2.0.0",
      },
    );
  });

  it("does not mutate the input record", () => {
    const dependencies = { effect: "catalog:" };
    resolveCatalogDependencies(dependencies, catalog, "@cadsense/server");
    assert.deepStrictEqual(dependencies, { effect: "catalog:" });
  });

  it("names the package, dependency and catalog key when an entry is missing", () => {
    assert.throws(
      () => resolveCatalogDependencies({ zod: "catalog:" }, catalog, "@cadsense/server"),
      "Unable to resolve 'catalog:' for @cadsense/server dependency 'zod'. Expected key 'zod' in root workspace catalog.",
    );
    assert.throws(
      () => resolveCatalogDependencies({ zod: "catalog:validation" }, catalog, "@cadsense/server"),
      "Expected key 'validation'",
    );
  });

  it("rejects an empty catalog entry instead of emitting an empty version", () => {
    assert.throws(
      () => resolveCatalogDependencies({ effect: "catalog:" }, { effect: "" }, "@cadsense/web"),
      "Expected key 'effect'",
    );
  });
});
