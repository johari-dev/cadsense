/**
 * `withCleanups`, which the packaged smoke's extension host part ends with: it closes the app,
 * puts back the browsers' registration, and removes its temporary folder.
 *
 * Ways it could fail, written before the code:
 *
 * 1. Putting the registration back throws, and that error hides the one that failed the check.
 * 2. It throws, and the temporary folder is never removed.
 * 3. The check passed and a cleanup failed, and the run passes anyway, leaving a user's browser
 *    registration changed.
 */
import { assert, describe, it } from "vite-plus/test";

import { withCleanups } from "./extension-host-smoke.mjs";

describe("withCleanups", () => {
  it("1, 2: keeps the check's error and the cleanup's, and runs every cleanup", async () => {
    const ran = [];
    const failure = await withCleanups(async () => {
      throw new Error("the host did not answer");
    }, [
      () => {
        ran.push("restore");
        throw new Error("the registry could not be put back");
      },
      async () => void ran.push("remove the folder"),
    ]).then(
      () => null,
      (error) => error,
    );
    assert.deepEqual(ran, ["restore", "remove the folder"]);
    assert.instanceOf(failure, AggregateError);
    assert.deepEqual(
      failure.errors.map((error) => error.message),
      ["the host did not answer", "the registry could not be put back"],
    );
    assert.include(failure.message, "the host did not answer");
  });

  it("3: fails a check that passed when a cleanup fails, after running the rest", async () => {
    const ran = [];
    const failure = await withCleanups(
      async () => "passed",
      [
        () => {
          throw new Error("the registry could not be put back");
        },
        () => void ran.push("remove the folder"),
      ],
    ).then(
      () => null,
      (error) => error,
    );
    assert.deepEqual(ran, ["remove the folder"]);
    assert.equal(failure?.message, "the registry could not be put back");
  });

  it("gives the check's result when everything worked", async () => {
    assert.equal(await withCleanups(async () => "passed", [() => undefined]), "passed");
  });
});
