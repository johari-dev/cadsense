/**
 * The words of the two cards that say which side to update (`updateCard`).
 *
 * Ways they could be wrong, written before the code:
 *
 * 1. They differ from the agreed copy, which names the versions.
 * 2. A version nobody knows is shown as "null", "undefined" or a made-up number. "This computer
 *    has" must go when the desktop's version is not known, which is so for a host from before
 *    the handshake.
 * 3. The desktop's card does not offer to get the desktop, or the extension's card does.
 */
import { describe, expect, it } from "vite-plus/test";

import { updateCard } from "./update-card.ts";

describe("updateCard", () => {
  it("1: names the versions, as agreed", () => {
    expect(updateCard({ reason: "desktop_too_old", needs: "0.15.0", found: "0.14.2" })).toEqual({
      title: "Cadsense desktop needs an update",
      line: "This extension needs Cadsense desktop 0.15.0 or later. This computer has 0.14.2. Update it, then try again.",
      getDesktop: true,
    });
    expect(
      updateCard({
        reason: "extension_too_old",
        needs: "0.16.0",
        desktop: "0.16.0",
        found: "0.15.1",
      }),
    ).toEqual({
      title: "The Cadsense extension needs an update",
      line: "Cadsense desktop 0.16.0 needs extension 0.16.0 or later. This browser has 0.15.1. Update it on your browser's extensions page, then try again.",
      getDesktop: false,
    });
  });

  it("2: leaves out what is not known, and invents nothing", () => {
    expect(updateCard({ reason: "desktop_too_old", needs: "0.15.0", found: null }).line).toBe(
      "This extension needs Cadsense desktop 0.15.0 or later. Update it, then try again.",
    );
    expect(updateCard({ reason: "desktop_too_old", needs: null, found: null }).line).toBe(
      "This extension needs a newer Cadsense desktop. Update it, then try again.",
    );
    expect(
      updateCard({ reason: "extension_too_old", needs: null, desktop: null, found: null }).line,
    ).toBe(
      "Cadsense desktop needs a newer extension. Update it on your browser's extensions page, then try again.",
    );
  });
});
