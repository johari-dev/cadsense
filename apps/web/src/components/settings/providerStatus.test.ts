import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@cadsense/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getProviderSummary, getProviderVersionLabel } from "./providerStatus";

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: "2026-09-01T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("getProviderSummary", () => {
  it("says it is still checking before the server reports the provider", () => {
    expect(getProviderSummary(undefined).headline).toBe("Checking provider status");
  });

  it("reports disabled before anything else, even when the CLI is missing", () => {
    const summary = getProviderSummary(
      provider({ enabled: false, installed: false, auth: { status: "authenticated" } }),
    );
    expect(summary.headline).toBe("Disabled");
  });

  it("reports a missing CLI before its auth state", () => {
    expect(
      getProviderSummary(provider({ installed: false, auth: { status: "unauthenticated" } })),
    ).toEqual({ headline: "Not found", detail: "CLI not detected on PATH." });
  });

  it("names the account behind an authenticated provider, preferring its label", () => {
    expect(
      getProviderSummary(
        provider({ auth: { status: "authenticated", type: "apiKey", label: "ChatGPT Plus" } }),
      ),
    ).toEqual({ headline: "Authenticated · ChatGPT Plus", detail: null });
    expect(
      getProviderSummary(provider({ auth: { status: "authenticated", type: "apiKey" } })).headline,
    ).toBe("Authenticated · apiKey");
    expect(getProviderSummary(provider({ auth: { status: "authenticated" } })).headline).toBe(
      "Authenticated",
    );
  });

  it("reports signed out over the provider's error status", () => {
    expect(
      getProviderSummary(provider({ status: "error", auth: { status: "unauthenticated" } })),
    ).toEqual({ headline: "Not authenticated", detail: null });
  });

  it("falls back to the provider status when auth is unknown", () => {
    expect(getProviderSummary(provider({ status: "warning" })).headline).toBe("Needs attention");
    expect(getProviderSummary(provider({ status: "error" })).headline).toBe("Unavailable");
    expect(getProviderSummary(provider({ status: "ready" })).headline).toBe("Available");
  });

  it("shows the server's message as the detail in every state that has one", () => {
    const message = "Run codex login.";
    for (const overrides of [
      { enabled: false },
      { installed: false },
      { auth: { status: "authenticated" } },
      { auth: { status: "unauthenticated" } },
      { status: "warning" },
      { status: "error" },
      {},
    ] satisfies Array<Partial<ServerProvider>>) {
      expect(getProviderSummary(provider({ ...overrides, message })).detail).toBe(message);
    }
  });
});

describe("getProviderVersionLabel", () => {
  it("adds the v prefix only when the driver left it off", () => {
    expect(getProviderVersionLabel("1.2.3")).toBe("v1.2.3");
    expect(getProviderVersionLabel("v1.2.3")).toBe("v1.2.3");
  });

  it("shows nothing without a version", () => {
    expect(getProviderVersionLabel(null)).toBeNull();
    expect(getProviderVersionLabel(undefined)).toBeNull();
    expect(getProviderVersionLabel("")).toBeNull();
  });
});
