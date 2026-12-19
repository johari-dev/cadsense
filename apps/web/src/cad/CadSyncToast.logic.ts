/**
 * The one sentence a finished Onshape sync's toast says: how it reached Onshape, or why it
 * stopped. Every sentence is filled from the outcome's typed data (`CadOperationApiCalls`,
 * `CadOperationOnshapeFailure`), never from the server's reason string, and each switch below is
 * exhaustive, so a new error tag, fallback reason or access mode in the contracts is a type error
 * here until it has a sentence.
 */
import {
  type CadOperationApiCalls,
  type CadOperationFallback,
  type CadOperationOnshapeFailure,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
  type OnshapeAccount,
  type OnshapeBrowserUnavailableError,
  type OnshapeResponseError,
  type OnshapeRoute,
  isBrowserSessionConnectionId,
} from "@cadsense/contracts";

const count = new Intl.NumberFormat("en-US");
const plural = (value: number, one: string, many: string) =>
  `${count.format(value)} ${value === 1 ? one : many}`;

const BROWSER_ROUTE = "browser-session" satisfies OnshapeRoute;

/** Who a browser account is, for a sentence: its email, else its name. Null when neither is known. */
const who = (account: OnshapeAccount | undefined) => account?.email ?? account?.name ?? null;

/**
 * The key an operation ran on, or failed on before it was chosen, by name when the outcome names
 * one. Only a saved connection has a name: the browser's built-in one has none.
 */
const keyName = (apiCalls: CadOperationApiCalls | undefined) =>
  apiCalls?.connectionName ?? "your API key";

/**
 * The browser, when it is the access the operation passed over. Another kind passed over (one
 * the product does not name yet) is not worded as the browser.
 */
const browserPassedOver = (fallback: CadOperationFallback | undefined) =>
  fallback?.from === BROWSER_ROUTE ? fallback : undefined;

/** "Team CAD key: 38 calls, 2,050 left", the key's spend and what is left of its year. */
const keySpend = (apiCalls: CadOperationApiCalls) =>
  `${keyName(apiCalls)}: ${plural(apiCalls.calls, "call", "calls")}, ${count.format(
    Math.max(0, apiCalls.usage.limit - apiCalls.usage.used),
  )} left`;

/**
 * Why the browser was passed over, as the start of "..., so it used <key>" or "..., and <key>
 * has used its calls".
 */
function fallbackOpening(fallback: CadOperationFallback): {
  readonly opening: string;
  readonly short: boolean;
} {
  const account = who(fallback.account);
  switch (fallback.reason) {
    case "no-browser":
    case "no-tab":
      return { opening: "No Onshape tab was open", short: false };
    case "signed-out":
      return { opening: "Your Onshape tab was signed out", short: false };
    case "not-answering":
      return { opening: "Your Onshape tab did not answer", short: false };
    case "gone":
      return { opening: "Your browser closed before the sync started", short: false };
    case "account-changed":
      return {
        opening: "Your browser switched Onshape accounts before the sync started",
        short: false,
      };
    // The two refusals name the account, so they drop "this year" to stay one line shorter.
    case "refused":
      return {
        opening:
          account === null
            ? "Your browser could not open this document"
            : `Your browser is signed in as ${account}, which can't open this document`,
        short: true,
      };
    case "refused-before":
      return {
        opening: `Onshape refused ${account ?? "your browser"} this document in the last 12 hours`,
        short: true,
      };
    case "failed":
      return { opening: "Onshape could not read this document through your browser", short: false };
  }
}

/**
 * How a sync that finished reached Onshape. Null for an outcome that names no route, which only
 * outcomes recorded before syncs chose one do.
 */
export function cadSyncRouteSentence(apiCalls: CadOperationApiCalls): string | null {
  const { route } = apiCalls;
  if (route === undefined) return null;
  switch (route) {
    case "browser-session":
      return "Synced through your browser. Onshape does not count these calls.";
    case "api-key": {
      const passed = browserPassedOver(apiCalls.fallback);
      if (passed === undefined) return `Synced with ${keySpend(apiCalls)} this year.`;
      const { opening, short } = fallbackOpening(passed);
      return `${opening}, so it used ${keySpend(apiCalls)}${short ? "" : " this year"}.`;
    }
  }
}

/** "Try again in 40 seconds.", or a few minutes when Onshape gave no wait. */
const tryAgain = (seconds: number | undefined) =>
  seconds === undefined
    ? "Try again in a few minutes."
    : `Try again in ${plural(seconds, "second", "seconds")}.`;

const OPEN_TAB =
  "This project syncs only through your browser. Open the document in Onshape, then sync again.";

/** The browser an operation needed could not serve it (`OnshapeBrowserUnavailableError`). */
function browserUnavailableSentence(
  reason: OnshapeBrowserUnavailableError["reason"],
  browserOnly: boolean,
): string {
  switch (reason) {
    case "no-browser":
      return browserOnly
        ? OPEN_TAB
        : "No Onshape tab was open. Open the document in Onshape, then sync again.";
    case "not-answering":
      return browserOnly
        ? "This project syncs only through your browser, and your Onshape tab did not answer. Reload it, then sync again."
        : "Your Onshape tab stopped answering part way. Nothing changed. Reload it, then sync again.";
    case "gone":
      return "The browser running this sync was closed part way. Nothing changed. Sync again from an open Onshape tab.";
    case "wrong-user":
      return "Your browser signed in to Onshape as another account part way through. Nothing changed. Sync again.";
  }
}

/** Onshape's answer could not be used (`OnshapeResponseError`). */
function responseSentence(reason: OnshapeResponseError["reason"], browserOnly: boolean): string {
  switch (reason) {
    case "no-browser-tab":
      return browserOnly
        ? OPEN_TAB
        : "Your Onshape tab closed part way. Nothing changed. Open the document in Onshape, then sync again.";
    case "timeout":
      return "Onshape took too long to answer. Nothing changed. Sync again.";
    case "too-large":
      return "Onshape sent more than Cadsense can download for this model. Nothing changed.";
  }
}

/**
 * Why an Onshape operation failed, from its typed error and the project's access mode. `passed`
 * is the browser the operation passed over before the access that failed, which only a spent
 * budget words itself: the caller puts it before any other sentence.
 */
function failureSentence(
  { mode, error }: CadOperationOnshapeFailure,
  apiCalls: CadOperationApiCalls | undefined,
  passed: CadOperationFallback | undefined,
): string {
  const browserOnly = mode === "browser-only";
  switch (error._tag) {
    case "OnshapeBrowserUnavailableError":
      return browserUnavailableSentence(error.reason, browserOnly);
    case "OnshapeResponseError":
      return responseSentence(error.reason, browserOnly);
    case "OnshapeBrowserRefusedError": {
      const account = who(error.account);
      if (browserOnly)
        return account === null
          ? "This project syncs only through your browser, and your Onshape tab is signed out. Sign in, then sync again."
          : `This project syncs only through your browser, and your browser is signed in as ${account}, which can't open this document. Sign in as someone who can, then sync again.`;
      // Onshape refused the browser part way. The server remembers that, so the next sync of a
      // project that allows a key goes straight to it.
      return `${
        account === null
          ? "Onshape refused your browser this document part way through."
          : `Your browser is signed in as ${account}, which can't open this document.`
      } Nothing changed. Sync again to use this project's API key.`;
    }
    case "OnshapeRateLimitError": {
      const from =
        error.route === "browser-session"
          ? " from your browser"
          : error.route === "api-key"
            ? ` from ${keyName(apiCalls)}`
            : "";
      return `Onshape is limiting requests${from}. ${tryAgain(error.retryAfterSeconds)}`;
    }
    case "OnshapeVerificationThrottledError":
      return `Onshape is limiting requests. ${tryAgain(error.retryAfterSeconds)}`;
    case "OnshapeApiBudgetError": {
      const spent = `${error.connectionName} has used its ${plural(error.limit, "call", "calls")} for ${error.year}`;
      // A browser reads cad.onshape.com only, so elsewhere the limit is the one way on.
      if (error.host !== ONSHAPE_PUBLIC_STACK_ORIGIN)
        return `${spent}. Raise its limit in Settings.`;
      if (mode === "key-only")
        return `${spent}, and this project syncs only with that key. Raise the limit in Settings.`;
      const refused = passed?.reason === "refused" || passed?.reason === "refused-before";
      const advice = refused
        ? "Sign in to Onshape as someone who can open it, or raise the limit in Settings."
        : "Open the document in Onshape to sync through your browser, or raise the limit in Settings.";
      return passed === undefined
        ? `${spent}. ${advice}`
        : `${fallbackOpening(passed).opening}, and ${spent}. ${advice}`;
    }
    case "OnshapeAnnualQuotaExceededError":
      return `Onshape says the account behind ${keyName(apiCalls)} has used its yearly API calls. ${
        mode === "key-only"
          ? "Change this project to sync through your browser in its settings."
          : "Open the document in Onshape to sync through your browser."
      }`;
    case "OnshapeInvalidCredentialsError":
      return `Onshape refused the credentials of ${keyName(apiCalls)}. Replace them in Settings.`;
    case "OnshapeInsufficientPermissionsError":
      return `Onshape says ${keyName(apiCalls)} cannot open this document. Check that its account can, then sync again.`;
    case "OnshapeRedirectError":
      return "Onshape answered in a way Cadsense did not expect. Nothing changed. Sync again.";
    case "OnshapeNetworkError":
      return "Could not reach Onshape. Check your network, then sync again.";
    case "OnshapeInvalidHostError":
      return "This project's Onshape address is not valid.";
    case "OnshapeConnectionNotFoundError":
      // The built-in connection exists only while a browser's extension is connected.
      return isBrowserSessionConnectionId(error.connectionId)
        ? "No browser is connected to Cadsense. Open the document in Onshape, then sync again."
        : "This project's API key is no longer saved. Choose another in project settings.";
    case "OnshapeConnectionConflictError":
    case "OnshapeBuiltInConnectionError":
    case "OnshapeConnectionPersistenceError":
      return "Cadsense could not use this project's Onshape connection. Check it in project settings, then sync again.";
  }
}

/**
 * A failed sync's toast text. An Onshape failure is worded from its data; any other failure (an
 * export Onshape could not make, a full disk) keeps the server's reason, or `fallback` without
 * one. When the browser was passed over before the access that failed (the failure's own
 * `fallback`, kept for a key whose usage could not be read, else the outcome's), the text says
 * why first. When the sync spent calls on a key before it failed, a last sentence says so, except
 * after a spent budget, whose sentence has the numbers.
 */
export function cadSyncFailureText(
  outcome: {
    readonly reason: string | null;
    readonly apiCalls?: CadOperationApiCalls;
    readonly onshapeFailure?: CadOperationOnshapeFailure;
  },
  fallback: string,
): string {
  const { apiCalls, onshapeFailure } = outcome;
  const budget = onshapeFailure?.error._tag === "OnshapeApiBudgetError";
  let main = outcome.reason ?? fallback;
  if (onshapeFailure) {
    const passed = browserPassedOver(onshapeFailure.fallback ?? apiCalls?.fallback);
    main = failureSentence(onshapeFailure, apiCalls, passed);
    if (passed !== undefined && !budget) main = `${fallbackOpening(passed).opening}. ${main}`;
  }
  const spent = apiCalls?.route === "api-key" && apiCalls.calls > 0 && !budget;
  return spent ? `${main} It used ${keySpend(apiCalls)} this year.` : main;
}
