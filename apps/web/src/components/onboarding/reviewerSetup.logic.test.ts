import {
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSetupState,
} from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isReviewerReady, REVIEWERS, reviewerInSetup, reviewerStage } from "./reviewerSetup.logic";

const [chatGpt, claude] = REVIEWERS;

function provider(
  reviewer: (typeof REVIEWERS)[number],
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: reviewer.instanceId,
    driver: reviewer.driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-01T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;

function setup(
  action: ServerProviderSetupState["action"],
  status: ServerProviderSetupState["status"],
  startedAt: string,
  extra: Partial<ServerProviderSetupState> = {},
): ServerProviderSetupState {
  return { action, status, startedAt, ...extra };
}

describe("isReviewerReady", () => {
  it("needs an enabled, installed provider that reports ready", () => {
    expect(isReviewerReady(provider(chatGpt))).toBe(true);
    expect(isReviewerReady(undefined)).toBe(false);
    expect(isReviewerReady(provider(chatGpt, { enabled: false }))).toBe(false);
    expect(isReviewerReady(provider(chatGpt, { installed: false }))).toBe(false);
    expect(isReviewerReady(provider(chatGpt, { status: "warning" }))).toBe(false);
  });

  it("accepts a ready provider that runs without an account", () => {
    expect(isReviewerReady(provider(chatGpt, { auth: { status: "unknown" } }))).toBe(true);
  });
});

describe("reviewerStage", () => {
  it("is checking until the first snapshot arrives", () => {
    expect(reviewerStage(undefined)).toEqual({ kind: "checking" });
  });

  it("reports whether a ready reviewer is signed in", () => {
    expect(reviewerStage(provider(chatGpt))).toEqual({ kind: "ready", signedIn: true });
    expect(reviewerStage(provider(chatGpt, { auth: { status: "unknown" } }))).toEqual({
      kind: "ready",
      signedIn: false,
    });
  });

  it("separates not installed, turned off and signed out", () => {
    expect(reviewerStage(provider(chatGpt, { ...signedOut, installed: false }))).toEqual({
      kind: "needsInstall",
    });
    expect(reviewerStage(provider(chatGpt, { status: "disabled", enabled: false }))).toEqual({
      kind: "turnedOff",
    });
    expect(reviewerStage(provider(chatGpt, signedOut))).toEqual({ kind: "needsSignIn" });
  });

  it("keeps showing a running install even when the old binary still reports ready", () => {
    expect(
      reviewerStage(
        provider(chatGpt, { setup: setup("install", "running", "2026-09-01T12:00:00.000Z") }),
      ),
    ).toEqual({ kind: "installing" });
  });

  it("shows a sign-in in progress with its start time and link readiness", () => {
    const startedAt = "2026-09-01T12:00:00.000Z";
    expect(
      reviewerStage(
        provider(chatGpt, { ...signedOut, setup: setup("signIn", "running", startedAt) }),
      ),
    ).toEqual({ kind: "signingIn", startedAt, ready: false });
    expect(
      reviewerStage(
        provider(chatGpt, {
          ...signedOut,
          setup: setup("signIn", "running", startedAt, { signInReady: true }),
        }),
      ),
    ).toEqual({ kind: "signingIn", startedAt, ready: true });
  });

  it("lets a signed-in reviewer win over a sign-in still waiting and over a stale failure", () => {
    const ready = { kind: "ready", signedIn: true };
    expect(
      reviewerStage(
        provider(chatGpt, { setup: setup("signIn", "running", "2026-09-01T12:00:00.000Z") }),
      ),
    ).toEqual(ready);
    expect(
      reviewerStage(
        provider(chatGpt, {
          setup: setup("signIn", "failed", "2026-09-01T12:00:00.000Z", { reason: "Timed out." }),
        }),
      ),
    ).toEqual(ready);
  });

  it("keeps a failure's reason on screen over the plain not-installed and signed-out states", () => {
    expect(
      reviewerStage(
        provider(chatGpt, {
          ...signedOut,
          installed: false,
          setup: setup("install", "failed", "2026-09-01T12:00:00.000Z", { reason: "No network." }),
        }),
      ),
    ).toEqual({ kind: "installFailed", reason: "No network." });
    expect(
      reviewerStage(
        provider(chatGpt, {
          ...signedOut,
          setup: setup("signIn", "failed", "2026-09-01T12:00:00.000Z"),
        }),
      ),
    ).toEqual({ kind: "signInFailed", reason: "The command did not finish." });
  });

  it("ignores a sign-out started from settings", () => {
    expect(
      reviewerStage(
        provider(chatGpt, {
          ...signedOut,
          setup: setup("signOut", "running", "2026-09-01T12:00:00.000Z"),
        }),
      ),
    ).toEqual({ kind: "needsSignIn" });
    expect(
      reviewerStage(
        provider(chatGpt, {
          ...signedOut,
          setup: setup("signOut", "failed", "2026-09-01T12:00:00.000Z", { reason: "Busy." }),
        }),
      ),
    ).toEqual({ kind: "needsSignIn" });
  });
});

describe("reviewerInSetup", () => {
  it("resumes nothing when no reviewer has started setup and none is installed", () => {
    expect(reviewerInSetup([])).toBeNull();
    expect(
      reviewerInSetup([
        provider(chatGpt, { ...signedOut, installed: false }),
        provider(claude, { ...signedOut, installed: false }),
      ]),
    ).toBeNull();
  });

  it("resumes a running setup over a more recent failure", () => {
    expect(
      reviewerInSetup([
        provider(chatGpt, {
          ...signedOut,
          setup: setup("signIn", "failed", "2026-09-01T12:05:00.000Z"),
        }),
        provider(claude, {
          ...signedOut,
          setup: setup("signIn", "running", "2026-09-01T12:00:00.000Z"),
        }),
      ]),
    ).toBe(claude.instanceId);
  });

  it("resumes the most recent attempt, and ChatGPT on a tie", () => {
    const attempt = (startedAt: string) => ({
      ...signedOut,
      setup: setup("signIn", "failed", startedAt),
    });
    expect(
      reviewerInSetup([
        provider(chatGpt, attempt("2026-09-01T12:00:00.000Z")),
        provider(claude, attempt("2026-09-01T12:05:00.000Z")),
      ]),
    ).toBe(claude.instanceId);
    // Provider order in the snapshot must not decide the tie.
    expect(
      reviewerInSetup([
        provider(claude, attempt("2026-09-01T12:00:00.000Z")),
        provider(chatGpt, attempt("2026-09-01T12:00:00.000Z")),
      ]),
    ).toBe(chatGpt.instanceId);
  });

  it("falls back to an installed reviewer that still needs sign-in", () => {
    expect(
      reviewerInSetup([
        provider(chatGpt, { ...signedOut, installed: false }),
        provider(claude, signedOut),
      ]),
    ).toBe(claude.instanceId);
    expect(reviewerInSetup([provider(chatGpt), provider(claude)])).toBeNull();
  });

  it("does not resume a sign-out", () => {
    expect(
      reviewerInSetup([
        provider(chatGpt, { setup: setup("signOut", "running", "2026-09-01T12:00:00.000Z") }),
      ]),
    ).toBeNull();
  });

  it("ignores providers that are not onboarding reviewers", () => {
    expect(
      reviewerInSetup([
        provider(chatGpt, { ...signedOut, instanceId: ProviderInstanceId.make("codex_work") }),
      ]),
    ).toBeNull();
  });
});
