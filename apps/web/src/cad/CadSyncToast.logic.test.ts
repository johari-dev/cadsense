/**
 * The one sentence a finished Onshape sync's toast says about how it reached Onshape, or why it
 * stopped.
 *
 * Ways this can fail, written before the code:
 *
 * 1. A browser sync shows the built-in connection's own count ("9,999,960 left") as if a key had
 *    been spent, or calls its calls metered.
 * 2. A key sync does not name the key, or loses its calls and what is left of its year.
 * 3. A sync that fell back to the key does not say why, or says a reason the data does not hold.
 * 4. A fallback for a refused account names no one, or names an account that is not known, or
 *    prints "undefined".
 * 5. A failure is worded from the server's reason string instead of its typed error, so a change
 *    of that string changes the toast.
 * 6. A browser-only project is told to use a key, or a key-only project is told to open a tab
 *    for a sync that never uses one.
 * 7. A rate limit loses its wait, says "1 seconds", or says "undefined seconds" when Onshape gave
 *    no wait.
 * 8. A key's spent budget loses its name, limit or year, or a key-only project is told to sync
 *    through the browser.
 * 9. Numbers lose their thousands separators, or "1 calls" shows.
 * 10. A new error tag, fallback reason, browser reason or access mode in the contracts gets no
 *     sentence and the toast shows nothing, or "undefined".
 * 11. A failure that is not the access's (an export that failed) loses the server's reason, or
 *     loses the key calls it spent.
 * 12. Any sentence has an em dash.
 * 13. A key's spent budget on a host other than cad.onshape.com, which a browser cannot read,
 *     tells the user to sync through the browser.
 * 14. A failure after the browser was passed over (the tab could not open the document, then the
 *     key's budget was spent) hides why the browser was not used, or blames the browser for the
 *     key's failure.
 * 15. An access passed over that is not the browser (a kind the product does not name) is worded
 *     as the browser.
 * 16. A key that failed before it was chosen is not named, though the outcome names it.
 */
import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  type CadOperationApiCalls,
  type CadOperationOnshapeFailure,
  OnshapeAccessMode,
  OnshapeAnnualQuotaExceededError,
  OnshapeApiBudgetError,
  OnshapeBrowserRefusedError,
  OnshapeBrowserUnavailableError,
  OnshapeBuiltInConnectionError,
  OnshapeConnectionConflictError,
  OnshapeConnectionError,
  OnshapeConnectionId,
  OnshapeConnectionNotFoundError,
  OnshapeConnectionPersistenceError,
  OnshapeFallbackReason,
  OnshapeInsufficientPermissionsError,
  OnshapeInvalidCredentialsError,
  OnshapeInvalidHostError,
  OnshapeNetworkError,
  OnshapeRateLimitError,
  OnshapeRedirectError,
  OnshapeResponseError,
  OnshapeVerificationThrottledError,
} from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cadSyncFailureText, cadSyncRouteSentence } from "./CadSyncToast.logic";

const KEY_ID = OnshapeConnectionId.make("22222222-2222-4222-8222-222222222222");
const browser: CadOperationApiCalls = {
  calls: 41,
  // The built-in connection's row: no key, and a limit that means "none".
  usage: { year: 2026, used: 40, limit: 10_000_000 },
  route: "browser-session",
  account: { id: "u1", name: "Aadi", email: "aadi@example.com" },
};
const withKey: CadOperationApiCalls = {
  calls: 38,
  usage: { year: 2026, used: 450, limit: 2_500 },
  route: "api-key",
  connectionName: "Team CAD key",
};
const fellBack = (
  reason: OnshapeFallbackReason,
  account?: { id: string; name?: string; email?: string },
): CadOperationApiCalls => ({
  ...withKey,
  fallback: { from: "browser-session", reason, ...(account ? { account } : {}) },
});

describe("how a sync that finished reached Onshape", () => {
  it("says a browser sync is not counted, with no numbers (1)", () => {
    expect(cadSyncRouteSentence(browser)).toBe(
      "Synced through your browser. Onshape does not count these calls.",
    );
  });

  it("names the key, its calls and what is left this year (2, 9)", () => {
    expect(cadSyncRouteSentence(withKey)).toBe(
      "Synced with Team CAD key: 38 calls, 2,050 left this year.",
    );
    expect(cadSyncRouteSentence({ ...withKey, calls: 1 })).toBe(
      "Synced with Team CAD key: 1 call, 2,050 left this year.",
    );
    // A key count past its limit (counted before the budget existed) leaves none, not less.
    expect(
      cadSyncRouteSentence({ ...withKey, usage: { year: 2026, used: 3_000, limit: 2_500 } }),
    ).toBe("Synced with Team CAD key: 38 calls, 0 left this year.");
    // A key the outcome does not name.
    const { connectionName: _name, ...unnamed } = withKey;
    expect(cadSyncRouteSentence(unnamed)).toBe(
      "Synced with your API key: 38 calls, 2,050 left this year.",
    );
  });

  // Every fallback reason the contracts allow, with its sentence. A new reason is a type error
  // here and in the code (10).
  const fallbacks = {
    "no-browser":
      "No Onshape tab was open, so it used Team CAD key: 38 calls, 2,050 left this year.",
    "no-tab": "No Onshape tab was open, so it used Team CAD key: 38 calls, 2,050 left this year.",
    "signed-out":
      "Your Onshape tab was signed out, so it used Team CAD key: 38 calls, 2,050 left this year.",
    "not-answering":
      "Your Onshape tab did not answer, so it used Team CAD key: 38 calls, 2,050 left this year.",
    gone: "Your browser closed before the sync started, so it used Team CAD key: 38 calls, 2,050 left this year.",
    "account-changed":
      "Your browser switched Onshape accounts before the sync started, so it used Team CAD key: 38 calls, 2,050 left this year.",
    refused:
      "Your browser could not open this document, so it used Team CAD key: 38 calls, 2,050 left.",
    "refused-before":
      "Onshape refused your browser this document in the last 12 hours, so it used Team CAD key: 38 calls, 2,050 left.",
    failed:
      "Onshape could not read this document through your browser, so it used Team CAD key: 38 calls, 2,050 left this year.",
  } satisfies Record<OnshapeFallbackReason, string>;

  it.each(OnshapeFallbackReason.literals)(
    "says why it fell back to the key: %s (3, 10)",
    (reason) => {
      expect(cadSyncRouteSentence(fellBack(reason))).toBe(fallbacks[reason]);
    },
  );

  it("names the refused account by email, else by name, else not at all (4)", () => {
    expect(
      cadSyncRouteSentence(
        fellBack("refused", { id: "u2", name: "Sam", email: "sam@example.com" }),
      ),
    ).toBe(
      "Your browser is signed in as sam@example.com, which can't open this document, so it used Team CAD key: 38 calls, 2,050 left.",
    );
    expect(cadSyncRouteSentence(fellBack("refused", { id: "u2", name: "Sam" }))).toBe(
      "Your browser is signed in as Sam, which can't open this document, so it used Team CAD key: 38 calls, 2,050 left.",
    );
    expect(cadSyncRouteSentence(fellBack("refused", { id: "u2" }))).toBe(fallbacks.refused);
    expect(
      cadSyncRouteSentence(fellBack("refused-before", { id: "u2", email: "sam@example.com" })),
    ).toBe(
      "Onshape refused sam@example.com this document in the last 12 hours, so it used Team CAD key: 38 calls, 2,050 left.",
    );
  });

  it("words only the browser as passed over, not another kind (15)", () => {
    expect(
      cadSyncRouteSentence({ ...withKey, fallback: { from: "official-app", reason: "no-tab" } }),
    ).toBe("Synced with Team CAD key: 38 calls, 2,050 left this year.");
  });

  it("says nothing for an outcome recorded before syncs chose a route (1, 2)", () => {
    expect(cadSyncRouteSentence({ calls: 9, usage: withKey.usage })).toBeNull();
  });
});

const failed = (
  error: CadOperationOnshapeFailure["error"],
  mode: OnshapeAccessMode = "browser-then-key",
  apiCalls?: CadOperationApiCalls,
) => ({
  reason: "The server's own words. Existing downloaded CAD is unchanged.",
  onshapeFailure: { mode, error },
  ...(apiCalls ? { apiCalls } : {}),
});
const text = (outcome: Parameters<typeof cadSyncFailureText>[0]) =>
  cadSyncFailureText(outcome, "The sync failed.");
const budget = new OnshapeApiBudgetError({
  connectionId: KEY_ID,
  connectionName: "Team CAD key",
  host: "https://cad.onshape.com",
  year: 2026,
  used: 2_500,
  limit: 2_500,
});

/**
 * One failure for every tag and every variant of it the contracts allow, with the mode it ran
 * in and its sentence. `satisfies` makes a new error tag a type error here (10).
 */
const failures = {
  OnshapeBrowserUnavailableError: [
    [
      new OnshapeBrowserUnavailableError({ reason: "no-browser" }),
      "browser-only",
      "This project syncs only through your browser. Open the document in Onshape, then sync again.",
    ],
    [
      new OnshapeBrowserUnavailableError({ reason: "no-browser" }),
      "browser-then-key",
      "No Onshape tab was open. Open the document in Onshape, then sync again.",
    ],
    [
      new OnshapeBrowserUnavailableError({ reason: "not-answering" }),
      "browser-only",
      "This project syncs only through your browser, and your Onshape tab did not answer. Reload it, then sync again.",
    ],
    [
      new OnshapeBrowserUnavailableError({ reason: "not-answering" }),
      "browser-then-key",
      "Your Onshape tab stopped answering part way. Nothing changed. Reload it, then sync again.",
    ],
    [
      new OnshapeBrowserUnavailableError({ reason: "gone" }),
      "browser-only",
      "The browser running this sync was closed part way. Nothing changed. Sync again from an open Onshape tab.",
    ],
    [
      new OnshapeBrowserUnavailableError({ reason: "wrong-user" }),
      "browser-then-key",
      "Your browser signed in to Onshape as another account part way through. Nothing changed. Sync again.",
    ],
  ],
  OnshapeResponseError: [
    [
      new OnshapeResponseError({ reason: "no-browser-tab" }),
      "browser-only",
      "This project syncs only through your browser. Open the document in Onshape, then sync again.",
    ],
    [
      new OnshapeResponseError({ reason: "no-browser-tab" }),
      "browser-then-key",
      "Your Onshape tab closed part way. Nothing changed. Open the document in Onshape, then sync again.",
    ],
    [
      new OnshapeResponseError({ reason: "timeout" }),
      "key-only",
      "Onshape took too long to answer. Nothing changed. Sync again.",
    ],
    [
      new OnshapeResponseError({ reason: "too-large" }),
      "key-only",
      "Onshape sent more than Cadsense can download for this model. Nothing changed.",
    ],
  ],
  OnshapeBrowserRefusedError: [
    [
      new OnshapeBrowserRefusedError({}),
      "browser-only",
      "This project syncs only through your browser, and your Onshape tab is signed out. Sign in, then sync again.",
    ],
    [
      new OnshapeBrowserRefusedError({ account: { id: "u2", email: "sam@example.com" } }),
      "browser-only",
      "This project syncs only through your browser, and your browser is signed in as sam@example.com, which can't open this document. Sign in as someone who can, then sync again.",
    ],
    [
      new OnshapeBrowserRefusedError({ account: { id: "u2", name: "Sam" } }),
      "browser-then-key",
      "Your browser is signed in as Sam, which can't open this document. Nothing changed. Sync again to use this project's API key.",
    ],
    [
      new OnshapeBrowserRefusedError({}),
      "browser-then-key",
      "Onshape refused your browser this document part way through. Nothing changed. Sync again to use this project's API key.",
    ],
  ],
  OnshapeRateLimitError: [
    [
      new OnshapeRateLimitError({ retryAfterSeconds: 40, route: "browser-session" }),
      "browser-only",
      "Onshape is limiting requests from your browser. Try again in 40 seconds.",
    ],
    [
      new OnshapeRateLimitError({ retryAfterSeconds: 1, route: "api-key" }),
      "key-only",
      "Onshape is limiting requests from your API key. Try again in 1 second.",
    ],
    [
      new OnshapeRateLimitError({ retryAfterSeconds: 3_600 }),
      "browser-then-key",
      "Onshape is limiting requests. Try again in 3,600 seconds.",
    ],
    [
      new OnshapeRateLimitError({ route: "browser-session" }),
      "browser-then-key",
      "Onshape is limiting requests from your browser. Try again in a few minutes.",
    ],
  ],
  OnshapeVerificationThrottledError: [
    [
      new OnshapeVerificationThrottledError({ retryAfterSeconds: 12 }),
      "key-only",
      "Onshape is limiting requests. Try again in 12 seconds.",
    ],
  ],
  OnshapeApiBudgetError: [
    [
      budget,
      "browser-then-key",
      "Team CAD key has used its 2,500 calls for 2026. Open the document in Onshape to sync through your browser, or raise the limit in Settings.",
    ],
    [
      budget,
      "key-only",
      "Team CAD key has used its 2,500 calls for 2026, and this project syncs only with that key. Raise the limit in Settings.",
    ],
  ],
  OnshapeAnnualQuotaExceededError: [
    [
      new OnshapeAnnualQuotaExceededError(),
      "browser-then-key",
      "Onshape says the account behind your API key has used its yearly API calls. Open the document in Onshape to sync through your browser.",
    ],
    [
      new OnshapeAnnualQuotaExceededError(),
      "key-only",
      "Onshape says the account behind your API key has used its yearly API calls. Change this project to sync through your browser in its settings.",
    ],
  ],
  OnshapeInvalidCredentialsError: [
    [
      new OnshapeInvalidCredentialsError(),
      "key-only",
      "Onshape refused the credentials of your API key. Replace them in Settings.",
    ],
  ],
  OnshapeInsufficientPermissionsError: [
    [
      new OnshapeInsufficientPermissionsError(),
      "key-only",
      "Onshape says your API key cannot open this document. Check that its account can, then sync again.",
    ],
  ],
  OnshapeRedirectError: [
    [
      new OnshapeRedirectError(),
      "key-only",
      "Onshape answered in a way Cadsense did not expect. Nothing changed. Sync again.",
    ],
  ],
  OnshapeNetworkError: [
    [
      new OnshapeNetworkError(),
      "browser-then-key",
      "Could not reach Onshape. Check your network, then sync again.",
    ],
  ],
  OnshapeInvalidHostError: [
    [new OnshapeInvalidHostError(), "key-only", "This project's Onshape address is not valid."],
  ],
  OnshapeConnectionNotFoundError: [
    [
      new OnshapeConnectionNotFoundError({ connectionId: BROWSER_SESSION_ONSHAPE_CONNECTION_ID }),
      "browser-only",
      "No browser is connected to Cadsense. Open the document in Onshape, then sync again.",
    ],
    [
      new OnshapeConnectionNotFoundError({ connectionId: KEY_ID }),
      "key-only",
      "This project's API key is no longer saved. Choose another in project settings.",
    ],
  ],
  OnshapeConnectionConflictError: [
    [
      new OnshapeConnectionConflictError(),
      "key-only",
      "Cadsense could not use this project's Onshape connection. Check it in project settings, then sync again.",
    ],
  ],
  OnshapeBuiltInConnectionError: [
    [
      new OnshapeBuiltInConnectionError(),
      "browser-only",
      "Cadsense could not use this project's Onshape connection. Check it in project settings, then sync again.",
    ],
  ],
  OnshapeConnectionPersistenceError: [
    [
      new OnshapeConnectionPersistenceError({ operation: "list" }),
      "key-only",
      "Cadsense could not use this project's Onshape connection. Check it in project settings, then sync again.",
    ],
  ],
} satisfies {
  [Tag in OnshapeConnectionError["_tag"]]: ReadonlyArray<
    readonly [Extract<OnshapeConnectionError, { _tag: Tag }>, OnshapeAccessMode, string]
  >;
};
const failureRows = Object.values(failures).flat();

describe("why a sync stopped", () => {
  it.each(failureRows)("words %o in %s from its data (5, 6, 7, 8, 10)", (error, mode, expected) => {
    expect(text(failed(error, mode))).toBe(expected);
  });

  it("covers every error tag the contracts allow (10)", () => {
    // The type above makes each tag a key. This checks the rows under it are that tag, and that
    // the union has no member the keys miss.
    for (const [tag, rows] of Object.entries(failures))
      for (const [error] of rows) expect(error._tag).toBe(tag);
    expect(Object.keys(failures)).toHaveLength(OnshapeConnectionError.members.length);
  });

  it("covers every browser reason and every mode, with no em dash or undefined (6, 10, 12)", () => {
    const browserReasons = new Set(
      failureRows.flatMap(([error]) =>
        error._tag === "OnshapeBrowserUnavailableError" ? [error.reason] : [],
      ),
    );
    expect(browserReasons).toEqual(new Set(["no-browser", "not-answering", "gone", "wrong-user"]));
    for (const mode of OnshapeAccessMode.literals)
      for (const [error] of failureRows) {
        const sentence = text(failed(error, mode));
        expect(sentence).not.toMatch(/—|–|undefined|null|NaN/);
        expect(sentence).toMatch(/^[A-Z].*\.$/);
      }
  });

  it("names a key the operation chose, in a key's failure (2)", () => {
    expect(text(failed(new OnshapeInvalidCredentialsError(), "key-only", withKey))).toBe(
      "Onshape refused the credentials of Team CAD key. Replace them in Settings. It used Team CAD key: 38 calls, 2,050 left this year.",
    );
    expect(
      text(
        failed(new OnshapeRateLimitError({ retryAfterSeconds: 30, route: "api-key" }), "key-only", {
          ...withKey,
          calls: 0,
        }),
      ),
    ).toBe("Onshape is limiting requests from Team CAD key. Try again in 30 seconds.");
  });

  it("never adds a key's calls to a browser failure or to a spent budget (1, 8)", () => {
    expect(
      text(failed(new OnshapeBrowserUnavailableError({ reason: "gone" }), "browser-only", browser)),
    ).toBe(
      "The browser running this sync was closed part way. Nothing changed. Sync again from an open Onshape tab.",
    );
    expect(text(failed(budget, "key-only", withKey))).toBe(
      "Team CAD key has used its 2,500 calls for 2026, and this project syncs only with that key. Raise the limit in Settings.",
    );
  });

  it("suggests the browser for a spent budget only on cad.onshape.com (13)", () => {
    const elsewhere = new OnshapeApiBudgetError({ ...budget, host: "https://acme.onshape.com" });
    for (const mode of OnshapeAccessMode.literals)
      expect(text(failed(elsewhere, mode))).toBe(
        "Team CAD key has used its 2,500 calls for 2026. Raise its limit in Settings.",
      );
  });

  it("says why the browser was passed over before the key failed, in the same voice (14, 16)", () => {
    const after = (reason: OnshapeFallbackReason, error: CadOperationOnshapeFailure["error"]) => ({
      reason: "The server's own words.",
      onshapeFailure: {
        mode: "browser-then-key" as const,
        error,
        fallback: { from: "browser-session", reason },
      },
      // A key that failed before it was chosen: named, with no route.
      apiCalls: { calls: 1, usage: withKey.usage, connectionName: "Team CAD key" },
    });
    expect(text(after("refused", budget))).toBe(
      "Your browser could not open this document, and Team CAD key has used its 2,500 calls for 2026. Sign in to Onshape as someone who can open it, or raise the limit in Settings.",
    );
    expect(text(after("no-tab", budget))).toBe(
      "No Onshape tab was open, and Team CAD key has used its 2,500 calls for 2026. Open the document in Onshape to sync through your browser, or raise the limit in Settings.",
    );
    expect(
      text(after("no-tab", new OnshapeRateLimitError({ retryAfterSeconds: 30, route: "api-key" }))),
    ).toBe(
      "No Onshape tab was open. Onshape is limiting requests from Team CAD key. Try again in 30 seconds.",
    );
    // The failure keeps its own record of it, for a key whose usage could not be read.
    const { apiCalls: _gone, ...removed } = after(
      "signed-out",
      new OnshapeConnectionNotFoundError({ connectionId: KEY_ID }),
    );
    expect(text(removed)).toBe(
      "Your Onshape tab was signed out. This project's API key is no longer saved. Choose another in project settings.",
    );
  });

  it("keeps the server's reason for a failure that is not the access's, with the key calls it spent (11)", () => {
    const exportFailed = { reason: "Onshape could not export this CAD.", apiCalls: withKey };
    expect(text(exportFailed)).toBe(
      "Onshape could not export this CAD. It used Team CAD key: 38 calls, 2,050 left this year.",
    );
    expect(text({ reason: "Onshape could not export this CAD.", apiCalls: browser })).toBe(
      "Onshape could not export this CAD.",
    );
    expect(text({ reason: null })).toBe("The sync failed.");
  });
});
