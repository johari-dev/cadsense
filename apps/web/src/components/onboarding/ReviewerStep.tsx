import { isAtomCommandInterrupted } from "@cadsense/client-runtime/state/runtime";
import type { EnvironmentId, ServerProvider, ServerProviderSetupAction } from "@cadsense/contracts";
import { Button } from "@cadsense/ui/button";
import { useEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ClaudeAI, OpenAI } from "../Icons";
import { ProviderSignIn, useProviderSetup } from "../ProviderSignIn";
import { StepRow } from "./Checklist";
import {
  isReviewerReady,
  REVIEWERS,
  reviewerInSetup,
  reviewerStage,
  type Reviewer,
  type ReviewerStage,
} from "./reviewerSetup.logic";

const CHATGPT = REVIEWERS[0];
const CLAUDE = REVIEWERS[1];

/**
 * Connects an AI reviewer: step 1 of the desktop onboarding (`Onboarding.tsx`), and a step of the
 * sidebar's import card (`embed/EmbedSetup.tsx`) while no provider is ready. One button installs
 * Codex and opens the ChatGPT sign-in, and Claude is the quiet alternative. Progress and failures
 * read from the provider snapshots.
 *
 * `compact` is the sidebar's: its step says what a reviewer is, so the picker is one button per
 * reviewer, and it opens on the picker rather than on an installed reviewer that was never
 * started. A running or failed attempt still resumes. Cancel on a sign-in returns to the picker.
 */
export function ReviewerStep(
  props: {
    readonly environmentId: EnvironmentId;
    readonly providers: ReadonlyArray<ServerProvider>;
  } & (
    | { readonly compact: true }
    /** `onShowResults` opens the desktop's test results page, which the full picker links to. */
    | { readonly compact?: false; readonly onShowResults: () => void }
  ),
) {
  const { environmentId, providers } = props;
  const compact = props.compact === true;
  const runProviderSetup = useProviderSetup(environmentId);
  // The reviewer the student picked on this screen. `"picker"` returns to
  // the first screen even while an earlier attempt's failure is on record.
  const [choice, setChoice] = useState<Reviewer["instanceId"] | "picker" | null>(null);
  // Errors the server could not record on a snapshot, such as a provider
  // that is not running at all.
  const [failedReviewer, setFailedReviewer] = useState<Reviewer | null>(null);
  // True while this window's install or sign-in request is in flight, so a
  // reviewer that is "not installed" with no request running shows an
  // Install button instead of waiting forever.
  const [requesting, setRequesting] = useState(false);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  const providerFor = (reviewer: Reviewer) =>
    providers.find((provider) => provider.instanceId === reviewer.instanceId);
  const resumed = reviewerInSetup(providers);
  // `reviewerInSetup` also resumes an installed reviewer with no attempt at all.
  const resumedSetup = providers.find((provider) => provider.instanceId === resumed)?.setup;
  const attempted = resumedSetup !== undefined && resumedSetup.action !== "signOut";
  // A reviewer that just finished signing in stays on screen while the step folds away.
  const activeId =
    choice === "picker"
      ? null
      : (choice ??
        (compact && !attempted ? null : resumed) ??
        REVIEWERS.find((reviewer) => isReviewerReady(providerFor(reviewer)))?.instanceId ??
        null);
  const active = REVIEWERS.find((reviewer) => reviewer.instanceId === activeId) ?? null;
  // Check the live snapshot, since the request started before the runner recorded its failure.
  const localError =
    active && active === failedReviewer && !providerFor(active)?.setup
      ? `Cadsense could not set up ${active.account}. Try again.`
      : null;
  const waitingOnBrowser =
    active !== null && reviewerStage(providerFor(active)).kind === "signingIn";

  // A student who finished signing in comes back to this window. Re-check
  // then instead of waiting for the CLI to exit or the next periodic probe.
  useEffect(() => {
    if (!waitingOnBrowser) return;
    const recheck = () => void refreshProviders({ environmentId, input: {} });
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [waitingOnBrowser, environmentId, refreshProviders]);

  const run = async (reviewer: Reviewer, action: ServerProviderSetupAction) => {
    setRequesting(true);
    const result = await runProviderSetup({ instanceId: reviewer.instanceId, action }).finally(() =>
      setRequesting(false),
    );
    if (result._tag === "Success") return result.value.providers;
    // Another window can restart sign-in and interrupt this request.
    if (!isAtomCommandInterrupted(result)) setFailedReviewer(reviewer);
    return null;
  };

  const backToPicker = () => {
    setFailedReviewer(null);
    setChoice("picker");
  };

  /** Installs the reviewer's CLI when missing, then opens its sign-in. */
  const start = async (reviewer: Reviewer) => {
    setChoice(reviewer.instanceId);
    setFailedReviewer(null);
    let provider: ServerProvider | undefined = providerFor(reviewer);
    if (provider?.installed !== true) {
      const providersAfterInstall = await run(reviewer, "install");
      if (providersAfterInstall === null) return;
      provider = providersAfterInstall.find((item) => item.instanceId === reviewer.instanceId);
    }
    if (!isReviewerReady(provider)) await run(reviewer, "signIn");
  };

  return (
    <>
      {/* Keyed so switching between the picker and a reviewer's progress slides in. */}
      <div key={active?.instanceId ?? "picker"} className="onboarding-enter-x">
        {active === null ? (
          props.compact ? (
            <div className="flex flex-wrap gap-1.5">
              <Button size="xs" onClick={() => void start(CLAUDE)}>
                Sign in to Claude
              </Button>
              <Button size="xs" variant="outline" onClick={() => void start(CHATGPT)}>
                Sign in to Codex
              </Button>
            </div>
          ) : (
            <ChooseReviewer
              onStart={(reviewer) => void start(reviewer)}
              onShowResults={props.onShowResults}
            />
          )
        ) : (
          <ReviewerProgress
            environmentId={environmentId}
            reviewer={active}
            stage={reviewerStage(providerFor(active))}
            requesting={requesting}
            onSignIn={() => {
              setFailedReviewer(null);
              void run(active, "signIn");
            }}
            onRetry={() => void start(active)}
            onBack={backToPicker}
            {...(compact ? { onCancelled: backToPicker } : {})}
          />
        )}
      </div>
      {localError !== null ? (
        <p
          key={localError}
          role="alert"
          className="onboarding-swap mt-3 text-destructive-foreground text-sm"
        >
          {localError}
        </p>
      ) : null}
    </>
  );
}

/** One free path, the test result once, and Claude as the quiet alternative. */
function ChooseReviewer({
  onStart,
  onShowResults,
}: {
  readonly onStart: (reviewer: Reviewer) => void;
  readonly onShowResults: () => void;
}) {
  return (
    <>
      <p className="text-muted-foreground text-sm">
        Cadsense reviews your CAD using your own AI account. A free ChatGPT account works.
      </p>
      <Button size="lg" className="mt-4 w-full" onClick={() => onStart(CHATGPT)}>
        <OpenAI className="size-4 fill-current dark:fill-current" aria-hidden />
        Start free with ChatGPT
      </Button>
      <p className="mt-2 text-center text-muted-foreground text-xs">
        We install Codex, OpenAI's sign-in tool, then help you sign in. Free, Plus and Pro accounts
        all use this button.
      </p>
      <div className="mt-4 flex items-center gap-3 rounded-lg border border-border bg-background/40 px-3 py-2.5">
        <ClaudeAI className="size-4 shrink-0" aria-hidden />
        <p className="flex-1 text-muted-foreground text-xs">
          Have Claude Pro or Max? Claude's comments were the clearest in our test.
        </p>
        <Button size="sm" variant="outline" onClick={() => onStart(CLAUDE)}>
          Use Claude
        </Button>
      </div>
      <p className="mt-3 text-tertiary-foreground text-xs leading-relaxed">
        Across 3 reviews of one test robot, the free model found all 8 known problems in every run.
        Paid models found about 4 more per review.{" "}
        <button
          type="button"
          className="text-muted-foreground underline decoration-foreground/30 underline-offset-2 hover:text-foreground"
          onClick={onShowResults}
        >
          Compare test results
        </button>
      </p>
    </>
  );
}

/** Install progress, the browser sign-in wait, both failures, and the finished state. */
function ReviewerProgress({
  environmentId,
  reviewer,
  stage,
  requesting,
  onSignIn,
  onRetry,
  onBack,
  onCancelled,
}: {
  readonly environmentId: EnvironmentId;
  readonly reviewer: Reviewer;
  readonly stage: ReviewerStage;
  readonly requesting: boolean;
  readonly onSignIn: () => void;
  readonly onRetry: () => void;
  readonly onBack: () => void;
  /** A cancelled sign-in. Without it the step stays on this reviewer, ready to sign in again. */
  readonly onCancelled?: () => void;
}) {
  const installDone = !["checking", "needsInstall", "installing", "installFailed"].includes(
    stage.kind,
  );
  const signInLabel = `Sign in to ${reviewer.account}`;

  return (
    <>
      <div className="rounded-lg border border-border bg-background/40">
        {installDone ? (
          <StepRow mark="done">{reviewer.tool} installed</StepRow>
        ) : stage.kind === "installFailed" ? (
          <StepRow mark="failed">
            <p>Couldn't install {reviewer.tool}</p>
            <p className="mt-1 text-muted-foreground text-xs">
              Check your internet connection, then try again. School networks sometimes block
              downloads, so another network may work.
            </p>
            <FailureDetails reason={stage.reason} />
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={onRetry}>
                Try again
              </Button>
            </div>
          </StepRow>
        ) : stage.kind === "needsInstall" && !requesting ? (
          <StepRow mark="pending">
            <p>Install {reviewer.tool}</p>
            <p className="mt-1 text-muted-foreground text-xs">{reviewer.toolBlurb}</p>
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={onRetry}>
                Install {reviewer.tool}
              </Button>
            </div>
          </StepRow>
        ) : (
          <StepRow mark="waiting">
            <p>Installing {reviewer.tool}</p>
            <p className="mt-1 text-muted-foreground text-xs">
              {reviewer.toolBlurb} This takes about a minute.
            </p>
          </StepRow>
        )}
        <div className="h-px bg-border" />
        {!installDone ? (
          <StepRow mark="pending" dim>
            {signInLabel}
          </StepRow>
        ) : stage.kind === "ready" ? (
          <StepRow mark="done">
            {stage.signedIn ? `Signed in to ${reviewer.account}` : `${reviewer.tool} is ready`}
          </StepRow>
        ) : stage.kind === "signingIn" ? (
          <StepRow mark="waiting">
            <ProviderSignIn
              key={stage.startedAt}
              environmentId={environmentId}
              instanceId={reviewer.instanceId}
              account={reviewer.account}
              ready={stage.ready}
              onRestart={onSignIn}
              {...(onCancelled ? { onCancelled } : {})}
            />
          </StepRow>
        ) : stage.kind === "signInFailed" ? (
          <StepRow mark="failed">
            <p>Sign-in didn't finish</p>
            <p className="mt-1 text-muted-foreground text-xs">
              Try again to get a new sign-in link.
            </p>
            <FailureDetails reason={stage.reason} />
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={onSignIn}>
                Try again
              </Button>
            </div>
          </StepRow>
        ) : stage.kind === "turnedOff" ? (
          <StepRow mark="pending">
            <p>{reviewer.account} is turned off</p>
            <p className="mt-1 text-muted-foreground text-xs">
              Turn it back on in Settings, under Providers.
            </p>
          </StepRow>
        ) : (
          <StepRow mark="pending">
            <p>{signInLabel}</p>
            <p className="mt-1 text-muted-foreground text-xs">
              Continue with {reviewer.account} in your browser.
            </p>
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={onSignIn}>
                {signInLabel}
              </Button>
            </div>
          </StepRow>
        )}
      </div>
      <div className="mt-3 space-y-1.5 text-tertiary-foreground text-xs">
        {reviewer.account === "ChatGPT" ? (
          <p>No ChatGPT account? You can make one for free on the sign-in page.</p>
        ) : (
          <p>Claude needs a Claude Pro or Max plan.</p>
        )}
        <p>If your school blocks sign-in to other apps, try a personal account.</p>
        <p>
          <button
            type="button"
            className="underline decoration-foreground/30 underline-offset-2 hover:text-foreground"
            onClick={onBack}
          >
            Choose a different AI
          </button>
        </p>
      </div>
    </>
  );
}

/** The server's raw failure reason, small and last, for anyone helping debug. */
function FailureDetails({ reason }: { readonly reason: string }) {
  return (
    <p className="mt-1.5 break-words font-mono text-[11px] text-tertiary-foreground">
      Details: {reason}
    </p>
  );
}
