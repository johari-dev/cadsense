/**
 * Who is signed in to Onshape in this browser (`onshape-session.ts`), with a stand-in for
 * `fetch` that answers `sessioninfo` when the test says so, and a clock the test moves.
 *
 * Ways it could fail, written before the code.
 *
 *  1. A 200 is not read as signed in, with the user's name and id. Or a 204, a visitor on a
 *     public link, is not read as signed out.
 *  2. Another status (a 5xx), a body that is not JSON, or a fetch that fails wipes what was
 *     known, or is read as signed out.
 *  3. The check goes without the browser's cookies, and so always reads signed out.
 *  4. A burst of checks (many calls refused at once) asks Onshape once for each.
 *  5. `changed` is not called on the first answer, or is called on every answer though nothing
 *     changed, so the host and the sidebar are told the same thing again and again.
 *  6. A read's look at who is signed in asks Onshape each time, one request for each call. Or it
 *     trusts an answer from long ago.
 *  7. A fresh look uses what was known, not Onshape's answer now.
 *  8. A fresh look Onshape did not answer gives the user known before, so a call runs as a user
 *     nobody checked.
 *  9. An account with a first and last name and no `name` has no name.
 */
import { describe, expect, it } from "vite-plus/test";

import { makeOnshapeSession, type OnshapeSession } from "./onshape-session.ts";

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

/** A session whose `sessioninfo` requests wait in `asked` until the test answers them. */
function start() {
  let now = 1_000_000;
  const changes: OnshapeSession[] = [];
  const asked: Array<{
    readonly init: RequestInit;
    readonly answer: (status: number, body?: string) => void;
    readonly fail: () => void;
  }> = [];
  const session = makeOnshapeSession({
    fetch: (url, init) => {
      expect(url).toBe("https://cad.onshape.com/api/v17/users/sessioninfo");
      const answered = Promise.withResolvers<Response>();
      asked.push({
        init,
        answer: (status, body) =>
          answered.resolve(new Response(status === 204 ? null : (body ?? null), { status })),
        fail: () => answered.reject(new TypeError("Failed to fetch")),
      });
      return answered.promise;
    },
    changed: (next) => changes.push(next),
    now: () => now,
  });
  return {
    session,
    changes,
    asked,
    wait: (ms: number) => {
      now += ms;
    },
  };
}

const USER_A = JSON.stringify({ id: "user-a", name: "Ada Lovelace" });
const USER_B = JSON.stringify({ id: "user-b", firstName: "Grace", lastName: "Hopper" });

describe("checking the sign-in", () => {
  it("reads 200 as signed in and 204 as signed out, with the browser's cookies (1, 3, 9)", async () => {
    const { session, asked } = start();
    const first = session.check();
    asked[0]!.answer(200, USER_B);
    expect(await first).toBe(true);
    expect(asked[0]!.init.credentials).toBe("include");
    expect(session.current()).toEqual({ signedIn: true, name: "Grace Hopper", userId: "user-b" });
    const second = session.check();
    asked[1]!.answer(204);
    expect(await second).toBe(true);
    expect(session.current()).toEqual({ signedIn: false, name: null, userId: null });
  });

  it("keeps what it knew when Onshape gives no answer (2)", async () => {
    const { session, asked } = start();
    const first = session.check();
    asked[0]!.answer(200, USER_A);
    await first;
    for (const answer of [
      () => asked.at(-1)!.answer(503),
      () => asked.at(-1)!.answer(200, "not json"),
      () => asked.at(-1)!.fail(),
    ]) {
      const next = session.check();
      answer();
      expect(await next).toBe(false);
      expect(session.current()).toEqual({ signedIn: true, name: "Ada Lovelace", userId: "user-a" });
    }
  });

  it("asks once for a burst of checks (4)", async () => {
    const { session, asked } = start();
    const checks = [session.check(), session.check(), session.check()];
    expect(asked).toHaveLength(1);
    asked[0]!.answer(204);
    expect(await Promise.all(checks)).toEqual([true, true, true]);
    // The next check after that one is another question.
    void session.check();
    expect(asked).toHaveLength(2);
  });

  it("says when the answer changed, and only then (5)", async () => {
    const { session, asked, changes } = start();
    for (const body of [USER_A, USER_A, USER_B]) {
      const next = session.check();
      asked.at(-1)!.answer(200, body);
      await next;
    }
    const out = session.check();
    asked.at(-1)!.answer(204);
    await out;
    expect(changes.map((change) => change.userId)).toEqual(["user-a", "user-b", null]);
  });
});

describe("who a call runs as", () => {
  it("trusts an answer for 30 seconds, then asks again (6)", async () => {
    const { session, asked, wait } = start();
    const first = session.signedInUser(false);
    expect(asked).toHaveLength(1);
    asked[0]!.answer(200, USER_A);
    expect(await first).toBe("user-a");
    wait(29_000);
    expect(await session.signedInUser(false)).toBe("user-a");
    expect(asked).toHaveLength(1);
    wait(2_000);
    const later = session.signedInUser(false);
    expect(asked).toHaveLength(2);
    asked[1]!.answer(200, USER_B);
    expect(await later).toBe("user-b");
  });

  it("asks Onshape for a fresh look, and gives no user when it does not answer (7, 8)", async () => {
    const { session, asked } = start();
    const first = session.check();
    asked[0]!.answer(200, USER_A);
    await first;
    const fresh = session.signedInUser(true);
    expect(asked).toHaveLength(2);
    asked[1]!.answer(204);
    expect(await fresh).toBeNull();
    const failed = session.signedInUser(true);
    asked[2]!.fail();
    await settle();
    expect(await failed).toBeNull();
  });
});
