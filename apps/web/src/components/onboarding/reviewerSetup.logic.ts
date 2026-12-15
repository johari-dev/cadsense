import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@cadsense/contracts";

/**
 * The two AI reviewers onboarding can set up, named the way students know
 * them (by account) rather than by CLI. ChatGPT comes first because it works
 * with a free account.
 */
export const REVIEWERS = [
  {
    driver: ProviderDriverKind.make("codex"),
    instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
    account: "ChatGPT",
    tool: "Codex",
    toolBlurb: "Codex is OpenAI's tool that lets Cadsense use your ChatGPT account.",
  },
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
    account: "Claude",
    tool: "Claude Code",
    toolBlurb: "Claude Code is Anthropic's tool that lets Cadsense use your Claude account.",
  },
] as const;

export type Reviewer = (typeof REVIEWERS)[number];

/** Where one reviewer is in setup, read from its live provider snapshot. */
export type ReviewerStage =
  | { readonly kind: "checking" }
  | { readonly kind: "needsInstall" }
  | { readonly kind: "installing" }
  | { readonly kind: "installFailed"; readonly reason: string }
  | { readonly kind: "turnedOff" }
  | { readonly kind: "needsSignIn" }
  | { readonly kind: "signingIn"; readonly startedAt: string; readonly ready: boolean }
  | { readonly kind: "signInFailed"; readonly reason: string }
  /** `signedIn` is false for a reviewer that runs without an account, such as a local model. */
  | { readonly kind: "ready"; readonly signedIn: boolean };

/**
 * Whether a reviewer can run a review now: the rule the model picker uses. A signed-in account
 * makes a provider ready, and so does a CLI that needs none, such as Codex pointed at a local
 * model provider. Asking that user to sign in to ChatGPT would send them to an account they do
 * not use.
 */
export function isReviewerReady(provider: ServerProvider | undefined): boolean {
  return (
    provider !== undefined && provider.enabled && provider.installed && provider.status === "ready"
  );
}

/**
 * Maps a snapshot to the onboarding screen. A running install wins, so a
 * reload mid-download lands on the same screen. A signed-in reviewer wins
 * over a sign-in still waiting on the browser and over a stale failure. A
 * failure wins over the plain "not installed" or "signed out" states, so its
 * reason stays on screen until the next attempt. Onboarding never signs out,
 * so a sign-out started from settings does not change the stage.
 */
export function reviewerStage(provider: ServerProvider | undefined): ReviewerStage {
  if (provider === undefined) return { kind: "checking" };
  const setup = provider.setup?.action === "signOut" ? undefined : provider.setup;
  if (setup?.status === "running" && setup.action === "install") return { kind: "installing" };
  if (isReviewerReady(provider)) {
    return { kind: "ready", signedIn: provider.auth.status === "authenticated" };
  }
  if (setup?.status === "running")
    return { kind: "signingIn", startedAt: setup.startedAt, ready: setup.signInReady === true };
  if (setup?.status === "failed") {
    const reason = setup.reason ?? "The command did not finish.";
    return setup.action === "install"
      ? { kind: "installFailed", reason }
      : { kind: "signInFailed", reason };
  }
  if (!provider.installed) return { kind: "needsInstall" };
  if (!provider.enabled) return { kind: "turnedOff" };
  return { kind: "needsSignIn" };
}

/**
 * Resume the most recent running setup, then the most recent failure, then an
 * installed reviewer that needs sign-in. ChatGPT wins ties.
 */
export function reviewerInSetup(
  providers: ReadonlyArray<ServerProvider>,
): ProviderInstanceId | null {
  const reviewers = REVIEWERS.map((reviewer) =>
    providers.find((provider) => provider.instanceId === reviewer.instanceId),
  );
  const attempts = reviewers.flatMap((provider) =>
    provider?.setup && provider.setup.action !== "signOut"
      ? [{ instanceId: provider.instanceId, ...provider.setup }]
      : [],
  );
  attempts.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const latest = attempts.find((attempt) => attempt.status === "running") ?? attempts[0];
  if (latest) return latest.instanceId;
  return (
    reviewers.find(
      (provider) => provider?.installed && provider.enabled && !isReviewerReady(provider),
    )?.instanceId ?? null
  );
}
