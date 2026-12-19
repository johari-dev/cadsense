/**
 * PROTOTYPE. Who is signed in to Onshape in this browser, from Onshape's own `sessioninfo`. The
 * background uses it to tie calls to a user and to tell the host who is signed in. The content
 * script uses it to show the sidebar who is signed in.
 *
 *   const session = makeOnshapeSession({ fetch, changed });
 *   await session.check();              // asks Onshape now; true when it answered
 *   session.current();                  // the last answer, or null before the first
 *   await session.signedInUser(fresh);  // the signed-in user's id, for a call that names one
 *
 * - A signed-in session gets its user, with a name and an id: 200 with the account. A visitor
 *   on a public link, or a browser signed out, gets 204 and no body. Any other answer, and a
 *   request that fails, leaves what is known as it was.
 * - One question at a time: a burst of checks asks once.
 * - `changed` is called with each answer that differs from the one before.
 * - `signedInUser(false)` trusts an answer for `FRESH_MS`, and asks Onshape again after that.
 *   `signedInUser(true)` always asks. An answer Onshape did not give is no user.
 *
 * This file imports nothing with a runtime but `@cadsense/contracts/onshapeUrls`, so the content
 * script can bundle it into the Onshape page.
 */
import {
  ONSHAPE_API_BASE_PATH,
  ONSHAPE_PUBLIC_STACK_ORIGIN,
} from "@cadsense/contracts/onshapeUrls";
import type { OnshapePageSession } from "@cadsense/contracts";

/**
 * The browser's Onshape sign-in. `userId` is the signed-in user's id in Onshape's answer, which
 * the server can tie a call to. The sidebar gets the sign-in and the name, not the id.
 */
export type OnshapeSession = OnshapePageSession & { readonly userId: string | null };

/** How long an answer stands for who is signed in, for a read that names its user. */
const FRESH_MS = 30_000;

const SESSION_URL = `${ONSHAPE_PUBLIC_STACK_ORIGIN}${ONSHAPE_API_BASE_PATH}/users/sessioninfo`;

/** The account's name in a `sessioninfo` answer, if it has one. */
function sessionName(info: unknown): string | null {
  if (typeof info !== "object" || info === null) return null;
  const text = (key: string) => {
    const value: unknown = Reflect.get(info, key);
    return typeof value === "string" ? value.trim() : "";
  };
  return text("name") || [text("firstName"), text("lastName")].join(" ").trim() || null;
}

/**
 * The user's id in a `sessioninfo` answer, if it has one. Onshape's API description gives the
 * answer (`BTUserOAuth2SummaryInfo`) an `id`, "Id of the resource", beside the `name` above.
 */
function sessionUserId(info: unknown): string | null {
  if (typeof info !== "object" || info === null) return null;
  const id: unknown = Reflect.get(info, "id");
  return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
}

/** What a `sessioninfo` answer says, or null when it says nothing about who is signed in. */
async function readAnswer(response: Response): Promise<OnshapeSession | null> {
  if (response.status === 204) return { signedIn: false, name: null, userId: null };
  if (response.status !== 200) return null;
  const info: unknown = await response.json().catch(() => undefined);
  if (info === undefined) return null;
  return { signedIn: true, name: sessionName(info), userId: sessionUserId(info) };
}

export function makeOnshapeSession(options: {
  /** The `fetch` the question goes through. It is given `credentials: "include"`. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Each answer that differs from the one before. */
  readonly changed: (session: OnshapeSession) => void;
  readonly now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let session: OnshapeSession | null = null;
  /** When Onshape last answered, as `now` gives it. */
  let answeredAt = Number.NEGATIVE_INFINITY;
  let checking: Promise<boolean> | null = null;

  /** Asks Onshape who is signed in, and gives whether it answered. */
  const check = (): Promise<boolean> => {
    checking ??= options
      .fetch(SESSION_URL, { credentials: "include", headers: { Accept: "application/json" } })
      .then(readAnswer)
      .then((next) => {
        if (next === null) return false;
        answeredAt = now();
        const same =
          session?.signedIn === next.signedIn &&
          session.name === next.name &&
          session.userId === next.userId;
        if (!same) {
          session = next;
          options.changed(next);
        }
        return true;
      })
      .catch(() => false)
      .finally(() => {
        checking = null;
      });
    return checking;
  };

  return {
    check,
    current: () => session,
    signedInUser: async (fresh: boolean) => {
      const ask = fresh || now() - answeredAt > FRESH_MS;
      // An answer Onshape did not give leaves the user not known, whatever was known before.
      if (ask && !(await check())) return null;
      return session?.userId ?? null;
    },
  };
}
