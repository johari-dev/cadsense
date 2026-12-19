import {
  BROWSER_SESSION_ONSHAPE_CONNECTION_ID,
  MAX_ONSHAPE_YEARLY_API_LIMIT,
  OnshapeConnectionId,
} from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  BROWSER_SESSION_CONNECTION_NOTE,
  missingOnshapeProjectConnectionMessage,
  onshapeConnectionRow,
  onshapeHostsDiffer,
  onshapeKeyBudget,
  parseOnshapeApiLimit,
  resolveOnshapeEnvironmentSelection,
  safeOnshapeConnectionErrorMessage,
  validateOnshapeConnectionDraft,
  validateOnshapeCredentialDraft,
} from "./OnshapeConnectionsSettings.logic";

describe("Onshape connection form logic", () => {
  it("trims a complete connection draft before it crosses the wire", () => {
    expect(
      validateOnshapeConnectionDraft({
        name: "  Team Onshape  ",
        host: " cad.onshape.com ",
        accessKeyId: "  access-id  ",
        secretKey: "  secret  ",
      }),
    ).toEqual({
      ok: true,
      value: {
        name: "Team Onshape",
        host: "cad.onshape.com",
        accessKeyId: "access-id",
        secretKey: "secret",
      },
    });
  });

  it("rejects every missing credential field before spending an Onshape request", () => {
    expect(validateOnshapeCredentialDraft({ host: " ", accessKeyId: "", secretKey: "\t" })).toEqual(
      {
        ok: false,
        errors: {
          host: "Stack host is required.",
          accessKeyId: "Access key ID is required.",
          secretKey: "Secret key is required.",
        },
      },
    );
  });

  it("rejects overlong connection data before it reaches contract decoding", () => {
    const validation = validateOnshapeConnectionDraft({
      name: "n".repeat(121),
      host: "h".repeat(254),
      accessKeyId: "a".repeat(257),
      secretKey: "s".repeat(513),
    });

    expect(validation).toEqual({
      ok: false,
      errors: {
        name: "Name must be 120 characters or fewer.",
        host: "Stack host must be 253 characters or fewer.",
        accessKeyId: "Access key ID must be 256 characters or fewer.",
        secretKey: "Secret key must be 512 characters or fewer.",
      },
    });
  });

  it("shows quota and retry guidance without reflecting unknown error content", () => {
    expect(
      safeOnshapeConnectionErrorMessage({ _tag: "OnshapeAnnualQuotaExceededError" }),
    ).toContain("annual API quota");
    expect(
      safeOnshapeConnectionErrorMessage({
        _tag: "OnshapeRateLimitError",
        retryAfterSeconds: 61,
      }),
    ).toBe("Onshape is rate limiting requests. Try again in 2 minutes.");
    expect(safeOnshapeConnectionErrorMessage(new Error("secret=do-not-render"))).not.toContain(
      "do-not-render",
    );
  });

  it("gives permission, redirect, and verification throttle failures distinct safe guidance", () => {
    expect(
      safeOnshapeConnectionErrorMessage({ _tag: "OnshapeInsufficientPermissionsError" }),
    ).toContain("document read access");
    expect(safeOnshapeConnectionErrorMessage({ _tag: "OnshapeRedirectError" })).toBe(
      "Onshape redirected the verification request. Confirm the exact stack host where this key was created before saving again.",
    );
    expect(
      safeOnshapeConnectionErrorMessage({
        _tag: "OnshapeVerificationThrottledError",
        retryAfterSeconds: 1,
      }),
    ).toBe("Too many connection verification attempts. Try again in 1 second.");
    expect(safeOnshapeConnectionErrorMessage({ _tag: "OnshapeVerificationThrottledError" })).toBe(
      "Too many connection verification attempts. Try again later.",
    );
  });

  it("keeps the active device selected until its editor or mutation releases the lock", () => {
    expect(resolveOnshapeEnvironmentSelection("primary", "workstation", true)).toBe("primary");
    expect(resolveOnshapeEnvironmentSelection("primary", "workstation", false)).toBe("workstation");
  });

  it("distinguishes a stack change from equivalent host formatting", () => {
    expect(onshapeHostsDiffer("https://cad.onshape.com", "cad.onshape.com/")).toBe(false);
    expect(onshapeHostsDiffer("https://cad.onshape.com", "team.onshape.com")).toBe(true);
  });

  it("names the built-in connection failure without the generic retry advice", () => {
    expect(safeOnshapeConnectionErrorMessage({ _tag: "OnshapeBuiltInConnectionError" })).toBe(
      "The browser session connection is built in. It cannot be changed or removed.",
    );
  });
});

describe("Onshape connection rows", () => {
  const saved = OnshapeConnectionId.make("11111111-1111-4111-8111-111111111111");

  it("offers every change on a saved API-key connection and no note", () => {
    expect(onshapeConnectionRow(saved)).toEqual({
      actions: ["rename", "limit", "replace", "remove"],
      note: null,
    });
  });

  it("offers no change on the built-in browser session connection and says how it signs in", () => {
    expect(onshapeConnectionRow(BROWSER_SESSION_ONSHAPE_CONNECTION_ID)).toEqual({
      actions: [],
      note: "Uses your Onshape sign-in through the browser extension.",
    });
    expect(BROWSER_SESSION_CONNECTION_NOTE).toBe(
      onshapeConnectionRow(BROWSER_SESSION_ONSHAPE_CONNECTION_ID).note,
    );
  });

  it("does not treat the all-zero fixture id as the built-in connection", () => {
    expect(
      onshapeConnectionRow(OnshapeConnectionId.make("00000000-0000-4000-8000-000000000001")).note,
    ).toBeNull();
  });

  it("tells a project whose saved API-key connection is gone to choose another", () => {
    expect(missingOnshapeProjectConnectionMessage(saved)).toBe(
      "This project's saved connection is unavailable for its Onshape host. Existing CAD stays available offline. Choose a compatible connection before a future sync.",
    );
  });

  it("tells a browser session project opened without the extension how to sync again", () => {
    expect(missingOnshapeProjectConnectionMessage(BROWSER_SESSION_ONSHAPE_CONNECTION_ID)).toBe(
      "This project uses your Onshape sign-in through the browser extension. Existing CAD stays available offline. To sync, open the document in Onshape in a browser that has the extension. Without it, a sync uses your saved connection when there is only one.",
    );
  });
});

/**
 * A key's yearly budget in its connection card (`onshapeKeyBudget`, `parseOnshapeApiLimit`).
 *
 * Ways this can fail, written before the code:
 *
 * 1. The label reads as Onshape's own count, not Cadsense's calls in the key's year.
 * 2. A count at or past the limit (one counted before the server enforced it) is not "at the
 *    limit", so the card never says key syncs are stopped.
 * 3. The meter fills past its track, or shows a negative width.
 * 4. Numbers lose their thousands separators.
 * 5. A limit typed as "5,000" is refused, or 0, a fraction, text, or a number past the server's
 *    maximum is sent and refused by the server.
 * 6. The card says "stop at" a number other than the limit the server enforces.
 */
describe("a key's yearly budget", () => {
  it("labels Cadsense's own calls in the key's year, with separators (1, 4, 6)", () => {
    expect(onshapeKeyBudget({ year: 2026, used: 412, limit: 2_500 })).toEqual({
      label: "Calls Cadsense made in 2026",
      count: "412 of 2,500",
      note: "Key syncs stop at 2,500. Other apps' calls are not counted.",
      atLimit: false,
      fill: 412 / 2_500,
    });
  });

  it("is at the limit when the count reaches it or is past it, and never overfills (2, 3)", () => {
    expect(onshapeKeyBudget({ year: 2026, used: 2_500, limit: 2_500 })).toMatchObject({
      count: "2,500 of 2,500",
      note: "Limit reached. Key syncs are stopped until January 1.",
      atLimit: true,
      fill: 1,
    });
    expect(onshapeKeyBudget({ year: 2026, used: 3_100, limit: 2_500 })).toMatchObject({
      atLimit: true,
      fill: 1,
    });
    expect(onshapeKeyBudget({ year: 2026, used: 0, limit: 1 }).fill).toBe(0);
  });

  it("reads a typed limit with separators and refuses one the server would (5)", () => {
    expect(parseOnshapeApiLimit(" 5,000 ")).toEqual({ ok: true, value: 5_000 });
    expect(parseOnshapeApiLimit("10000")).toEqual({ ok: true, value: 10_000 });
    const refusal = {
      ok: false,
      error: `Enter a whole number from 1 to ${MAX_ONSHAPE_YEARLY_API_LIMIT.toLocaleString("en-US")}.`,
    };
    for (const typed of ["0", "2.5", "", "lots", "-3", String(MAX_ONSHAPE_YEARLY_API_LIMIT + 1)])
      expect(parseOnshapeApiLimit(typed)).toEqual(refusal);
  });
});
