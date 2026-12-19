import {
  isBrowserSessionConnectionId,
  type OnshapeApiUsage,
  type OnshapeConnectionId,
  MAX_ONSHAPE_YEARLY_API_LIMIT,
  MAX_ONSHAPE_ACCESS_KEY_ID_LENGTH,
  MAX_ONSHAPE_CONNECTION_HOST_LENGTH,
  MAX_ONSHAPE_CONNECTION_NAME_LENGTH,
  MAX_ONSHAPE_SECRET_KEY_LENGTH,
} from "@cadsense/contracts";
import * as Predicate from "effect/Predicate";

export const DEFAULT_ONSHAPE_HOST = "cad.onshape.com";

/** The changes Settings can make to one connection. Each one names its editor or pending key. */
export type OnshapeConnectionAction = "rename" | "limit" | "replace" | "remove";
const SAVED_CONNECTION_ACTIONS: readonly OnshapeConnectionAction[] = [
  "rename",
  "limit",
  "replace",
  "remove",
];

/** The one line that stands in for the actions of the built-in browser session connection. */
export const BROWSER_SESSION_CONNECTION_NOTE =
  "Uses your Onshape sign-in through the browser extension.";

/**
 * What a connection's row offers. A saved API-key connection offers every action and no note.
 * The built-in browser session connection offers none, because the server refuses each one with
 * `OnshapeBuiltInConnectionError`, and shows `note` in their place. The project connection picker
 * shows the same `note` under a selected built-in connection.
 */
export function onshapeConnectionRow(connectionId: OnshapeConnectionId): {
  readonly actions: readonly OnshapeConnectionAction[];
  readonly note: string | null;
} {
  return isBrowserSessionConnectionId(connectionId)
    ? { actions: [], note: BROWSER_SESSION_CONNECTION_NOTE }
    : { actions: SAVED_CONNECTION_ACTIONS, note: null };
}

/**
 * What a project says when the connection it names is not in the list for its host. The built-in
 * connection is absent whenever no browser's extension is connected to the server. A sync then
 * runs on the saved connection for the project's host when there is exactly one (see
 * `OnshapeConnections.begin` in the server), and otherwise needs the extension or a choice.
 */
export function missingOnshapeProjectConnectionMessage(connectionId: OnshapeConnectionId): string {
  return isBrowserSessionConnectionId(connectionId)
    ? "This project uses your Onshape sign-in through the browser extension. Existing CAD stays available offline. To sync, open the document in Onshape in a browser that has the extension. Without it, a sync uses your saved connection when there is only one."
    : "This project's saved connection is unavailable for its Onshape host. Existing CAD stays available offline. Choose a compatible connection before a future sync.";
}

function comparableOnshapeHost(value: string): string {
  const trimmed = value.trim();
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function onshapeHostsDiffer(currentHost: string, candidateHost: string): boolean {
  return comparableOnshapeHost(currentHost) !== comparableOnshapeHost(candidateHost);
}

export interface OnshapeCredentialDraft {
  readonly host: string;
  readonly accessKeyId: string;
  readonly secretKey: string;
}

export interface OnshapeConnectionDraft extends OnshapeCredentialDraft {
  readonly name: string;
}

export type OnshapeConnectionDraftField = keyof OnshapeConnectionDraft;
export type OnshapeConnectionDraftErrors = Partial<Record<OnshapeConnectionDraftField, string>>;

export type ValidatedDraft<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly errors: OnshapeConnectionDraftErrors };

function fieldError(value: string, label: string, maxLength: number): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return `${label} is required.`;
  return trimmed.length > maxLength ? `${label} must be ${maxLength} characters or fewer.` : null;
}

export function validateOnshapeConnectionDraft(
  draft: OnshapeConnectionDraft,
): ValidatedDraft<OnshapeConnectionDraft> {
  const errors: OnshapeConnectionDraftErrors = {};
  const nameError = fieldError(draft.name, "Name", MAX_ONSHAPE_CONNECTION_NAME_LENGTH);
  const hostError = fieldError(draft.host, "Stack host", MAX_ONSHAPE_CONNECTION_HOST_LENGTH);
  const accessKeyIdError = fieldError(
    draft.accessKeyId,
    "Access key ID",
    MAX_ONSHAPE_ACCESS_KEY_ID_LENGTH,
  );
  const secretKeyError = fieldError(draft.secretKey, "Secret key", MAX_ONSHAPE_SECRET_KEY_LENGTH);

  if (nameError) errors.name = nameError;
  if (hostError) errors.host = hostError;
  if (accessKeyIdError) errors.accessKeyId = accessKeyIdError;
  if (secretKeyError) errors.secretKey = secretKeyError;

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: draft.name.trim(),
      host: draft.host.trim(),
      accessKeyId: draft.accessKeyId.trim(),
      secretKey: draft.secretKey.trim(),
    },
  };
}

export function validateOnshapeCredentialDraft(
  draft: OnshapeCredentialDraft,
): ValidatedDraft<OnshapeCredentialDraft> {
  const errors: OnshapeConnectionDraftErrors = {};
  const hostError = fieldError(draft.host, "Stack host", MAX_ONSHAPE_CONNECTION_HOST_LENGTH);
  const accessKeyIdError = fieldError(
    draft.accessKeyId,
    "Access key ID",
    MAX_ONSHAPE_ACCESS_KEY_ID_LENGTH,
  );
  const secretKeyError = fieldError(draft.secretKey, "Secret key", MAX_ONSHAPE_SECRET_KEY_LENGTH);

  if (hostError) errors.host = hostError;
  if (accessKeyIdError) errors.accessKeyId = accessKeyIdError;
  if (secretKeyError) errors.secretKey = secretKeyError;

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      host: draft.host.trim(),
      accessKeyId: draft.accessKeyId.trim(),
      secretKey: draft.secretKey.trim(),
    },
  };
}

export function validateOnshapeConnectionName(
  name: string,
): ValidatedDraft<{ readonly name: string }> {
  const nameError = fieldError(name, "Name", MAX_ONSHAPE_CONNECTION_NAME_LENGTH);
  return nameError
    ? { ok: false, errors: { name: nameError } }
    : { ok: true, value: { name: name.trim() } };
}

const callCount = new Intl.NumberFormat("en-US");

/**
 * What a key's connection card says about its yearly budget (`OnshapeApiUsage`): Cadsense's own
 * count, which the server enforces as the key's limit. Other apps' calls on the same Onshape
 * account are in Onshape's count, not this one. `fill` is the meter's share, 0 to 1. At the limit
 * (`used >= limit`, also for a count made before the server enforced it) key syncs stop until the
 * year turns.
 */
export function onshapeKeyBudget(usage: OnshapeApiUsage): {
  readonly label: string;
  readonly count: string;
  readonly note: string;
  readonly atLimit: boolean;
  readonly fill: number;
} {
  const atLimit = usage.used >= usage.limit;
  const limit = callCount.format(usage.limit);
  return {
    label: `Calls Cadsense made in ${usage.year}`,
    count: `${callCount.format(usage.used)} of ${limit}`,
    note: atLimit
      ? "Limit reached. Key syncs are stopped until January 1."
      : `Key syncs stop at ${limit}. Other apps' calls are not counted.`,
    atLimit,
    fill: Math.min(1, usage.used / usage.limit),
  };
}

/**
 * A yearly limit as the user typed it, with or without separators ("5,000"). Refuses what the
 * server would: anything but a whole number from 1 to `MAX_ONSHAPE_YEARLY_API_LIMIT`.
 */
export function parseOnshapeApiLimit(
  typed: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string } {
  const trimmed = typed.replaceAll(",", "").trim();
  const limit = Number(trimmed);
  return trimmed !== "" &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= MAX_ONSHAPE_YEARLY_API_LIMIT
    ? { ok: true, value: limit }
    : {
        ok: false,
        error: `Enter a whole number from 1 to ${callCount.format(MAX_ONSHAPE_YEARLY_API_LIMIT)}.`,
      };
}

function formatRetryAfter(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/**
 * Maps the typed server failures to copy safe to put beside credential fields.
 * Unknown errors stay deliberately generic: transport errors can include the
 * request payload and must never echo an access key or secret back into the UI.
 */
export function safeOnshapeConnectionErrorMessage(error: unknown): string {
  if (Predicate.isTagged(error, "OnshapeInvalidCredentialsError")) {
    return "Onshape rejected this access key ID and secret key. Check them and try again.";
  }
  if (Predicate.isTagged(error, "OnshapeInsufficientPermissionsError")) {
    return "This API key cannot read Onshape documents. Grant it document read access in Onshape before saving again.";
  }
  if (Predicate.isTagged(error, "OnshapeAnnualQuotaExceededError")) {
    return "This Onshape account's annual API quota has been used up. Try another connection or wait for the quota to renew.";
  }
  if (
    Predicate.isTagged(error, "OnshapeRateLimitError") ||
    Predicate.isTagged(error, "OnshapeVerificationThrottledError")
  ) {
    const retryAfterSeconds = Predicate.hasProperty(error, "retryAfterSeconds")
      ? error.retryAfterSeconds
      : undefined;
    const subject = Predicate.isTagged(error, "OnshapeVerificationThrottledError")
      ? "Too many connection verification attempts."
      : "Onshape is rate limiting requests.";
    return Predicate.isNumber(retryAfterSeconds) && Number.isFinite(retryAfterSeconds)
      ? `${subject} Try again in ${formatRetryAfter(Math.max(0, Math.ceil(retryAfterSeconds)))}.`
      : `${subject} Try again later.`;
  }
  if (Predicate.isTagged(error, "OnshapeRedirectError")) {
    return "Onshape redirected the verification request. Confirm the exact stack host where this key was created before saving again.";
  }
  if (Predicate.isTagged(error, "OnshapeNetworkError")) {
    return "cadsense could not reach Onshape. Check the stack host and your connection, then try again.";
  }
  if (Predicate.isTagged(error, "OnshapeInvalidHostError")) {
    return "Enter a valid Onshape stack host, such as cad.onshape.com.";
  }
  if (Predicate.isTagged(error, "OnshapeConnectionNotFoundError")) {
    return "This Onshape connection no longer exists. Refresh the list and try again.";
  }
  if (Predicate.isTagged(error, "OnshapeConnectionConflictError")) {
    return "A connection with that name already exists. Choose a different name.";
  }
  if (Predicate.isTagged(error, "OnshapeBuiltInConnectionError")) {
    return "The browser session connection is built in. It cannot be changed or removed.";
  }
  if (Predicate.isTagged(error, "OnshapeConnectionPersistenceError")) {
    return "cadsense could not save this connection change. Try again.";
  }
  return "cadsense could not complete this connection change. Try again.";
}

export type ExclusiveOperationResult<A> =
  | { readonly _tag: "Completed"; readonly value: A }
  | { readonly _tag: "AlreadyRunning" };

/** A same-tick-safe lock for destructive or quota-consuming UI actions. */
export function createExclusiveOperationRunner() {
  let running = false;
  return {
    async run<A>(operation: () => Promise<A>): Promise<ExclusiveOperationResult<A>> {
      if (running) return { _tag: "AlreadyRunning" };
      running = true;
      try {
        return { _tag: "Completed", value: await operation() };
      } finally {
        running = false;
      }
    },
  };
}

/** Keeps a credential editor or mutation attached to the device that owns it. */
export function resolveOnshapeEnvironmentSelection<EnvironmentId extends string>(
  currentEnvironmentId: EnvironmentId | null,
  requestedEnvironmentId: EnvironmentId,
  interactionsDisabled: boolean,
): EnvironmentId | null {
  return interactionsDisabled && currentEnvironmentId !== requestedEnvironmentId
    ? currentEnvironmentId
    : requestedEnvironmentId;
}
