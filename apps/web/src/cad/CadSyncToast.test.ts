/**
 * What a finished Onshape sync's toast says about the calls it made.
 *
 * Ways this can fail, written before the code:
 *
 * 1. A sync that read through the browser shows the built-in connection's own count, "9,999,960
 *    remaining this year", as if an API key had been spent.
 * 2. A sync that used the API key does not say so, or loses the count that remains on that key.
 * 3. An outcome recorded before syncs chose a route claims a browser or a key it never named.
 * 4. Calls made through the browser are called "API calls", as if Onshape metered them.
 */
import type { CadOperationApiCalls } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cadSyncCallsText, cadSyncFailureText, cadSyncRouteText } from "./CadSyncToast";

const usage = { year: 2026, used: 100, limit: 2_500 };
const throughBrowser: CadOperationApiCalls = {
  calls: 85,
  // The built-in connection's row: no key, and a limit that means "none".
  usage: { year: 2026, used: 40, limit: 10_000_000 },
  route: "browser-session",
};
const withKey: CadOperationApiCalls = { calls: 9, usage, route: "api-key" };
const before: CadOperationApiCalls = { calls: 9, usage };

describe("a sync's route in its toast", () => {
  it("says a browser sync went through the browser, with no yearly count (1)", () => {
    expect(cadSyncRouteText(throughBrowser)).toBe("Through your browser, not metered");
    expect(cadSyncRouteText(throughBrowser)).not.toMatch(/remaining|\d/);
  });

  it("says a key sync used the key, with what remains on it (2)", () => {
    expect(cadSyncRouteText(withKey)).toBe("With your API key, 2,400 remaining this year");
  });

  it("names no route for an outcome that recorded none (3)", () => {
    expect(cadSyncRouteText(before)).toBe("2,400 remaining this year");
  });

  it("calls only a key's calls API calls (4)", () => {
    expect(cadSyncCallsText(throughBrowser)).toBe("85 calls");
    expect(cadSyncCallsText(withKey)).toBe("9 API calls");
    expect(cadSyncCallsText({ ...before, calls: 1 })).toBe("1 API call");
  });

  it("says the same in a failed sync's text (1, 2, 4)", () => {
    expect(cadSyncFailureText("Sign in to Onshape.", throughBrowser, true)).toBe(
      "Sign in to Onshape. Used 85 calls. Through your browser, not metered.",
    );
    expect(cadSyncFailureText("Onshape is limiting requests.", withKey, false)).toBe(
      "Onshape is limiting requests. With your API key, 2,400 remaining this year.",
    );
    expect(cadSyncFailureText("The sync failed.", undefined, true)).toBe("The sync failed.");
  });
});
