/**
 * Ways the check on where a native Windows install runs from could fail, written before the
 * code. (How the launcher's lines are quoted is `@cadsense/shared/launcherQuoting`, with its own
 * tests.)
 *
 *  8. A WSL checkout seen from Windows (`\\wsl.localhost\…`, `\\wsl$\…`, or with forward
 *     slashes) is taken for a Windows drive, and the host later fails at its first import.
 *  9. A checkout on a Windows drive is refused.
 */
import { describe, expect, it } from "vite-plus/test";

import { isUncPath } from "./install-host.ts";

describe("isUncPath", () => {
  it("8: knows a WSL folder seen from Windows", () => {
    expect(isUncPath("\\\\wsl.localhost\\Ubuntu\\home\\a\\cadsense\\apps\\extension-poc")).toBe(
      true,
    );
    expect(isUncPath("\\\\wsl$\\Ubuntu\\home\\a")).toBe(true);
    expect(isUncPath("//wsl.localhost/Ubuntu/home/a")).toBe(true);
    expect(isUncPath("\\\\server\\share\\cadsense")).toBe(true);
  });

  it("9: lets a Windows drive, and a Linux path, through", () => {
    expect(isUncPath("C:\\Users\\a\\cadsense\\apps\\extension-poc")).toBe(false);
    expect(isUncPath("D:/src/cadsense")).toBe(false);
    expect(isUncPath("/home/a/cadsense")).toBe(false);
  });
});
