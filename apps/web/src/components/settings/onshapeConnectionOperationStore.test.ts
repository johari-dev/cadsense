import { OnshapeConnectionId, type OnshapeConnectionSummary } from "@cadsense/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createOnshapeConnectionOperationStore } from "./onshapeConnectionOperationStore";

const connectionId = OnshapeConnectionId.make("00000000-0000-4000-8000-000000000001");

function connection(updatedAt: string, name = "Team Onshape"): OnshapeConnectionSummary {
  return {
    connectionId,
    name,
    host: "https://cad.onshape.com",
    verifiedAt: "2026-09-04T00:00:00.000Z",
    updatedAt,
    apiUsage: { year: 2026, used: 0, limit: 2_500 },
  };
}

const T1 = "2026-09-04T00:00:01.000Z";
const T2 = "2026-09-04T00:00:02.000Z";
const T3 = "2026-09-04T00:00:03.000Z";

describe("onshape connection operation store", () => {
  it("shows a pending notice while an operation runs and a completion after it", async () => {
    const store = createOnshapeConnectionOperationStore();
    const seen: Array<string | null> = [];
    store.subscribe(() => seen.push(store.getSnapshot().pendingKey));

    const result = await store.run("add", "Verifying.", "Unexpected.", async () => {
      expect(store.getSnapshot().notice).toEqual({
        _tag: "Pending",
        key: "add",
        message: "Verifying.",
      });
      return { _tag: "Success", value: 7 };
    });

    expect(result).toEqual({ _tag: "Success", value: 7 });
    expect(seen).toEqual(["add", null]);
    expect(store.getSnapshot()).toMatchObject({
      pendingKey: null,
      notice: null,
      completion: { sequence: 1, key: "add", outcome: "Success" },
    });
  });

  it("refuses a second operation while one is running, without running it", async () => {
    const store = createOnshapeConnectionOperationStore();
    let release!: () => void;
    const first = store.run("add", "Verifying.", "Unexpected.", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { _tag: "Success", value: undefined };
    });
    const second = vi.fn(async () => ({ _tag: "Success", value: undefined }) as const);

    await expect(store.run("remove:1", "Removing.", "Unexpected.", second)).resolves.toEqual({
      _tag: "AlreadyRunning",
    });
    expect(second).not.toHaveBeenCalled();
    expect(store.getSnapshot().pendingKey).toBe("add");

    release();
    await first;
    await expect(store.run("remove:1", "Removing.", "Unexpected.", second)).resolves.toEqual({
      _tag: "Success",
      value: undefined,
    });
    expect(store.getSnapshot().completion).toMatchObject({ sequence: 2, key: "remove:1" });
  });

  it("turns a thrown operation into the generic error, never the thrown text", async () => {
    const store = createOnshapeConnectionOperationStore();

    const result = await store.run("add", "Verifying.", "Could not finish.", async () => {
      throw new Error("secret-key-123");
    });

    expect(result).toEqual({ _tag: "Error", message: "Could not finish." });
    expect(store.getSnapshot()).toMatchObject({
      pendingKey: null,
      notice: { _tag: "Error", key: "add", message: "Could not finish." },
      completion: null,
    });
  });

  it("records an interrupted operation as a completion without an error notice", async () => {
    const store = createOnshapeConnectionOperationStore();

    await store.run("remove:1", "Confirming.", "Unexpected.", async () => ({
      _tag: "Interrupted",
    }));

    expect(store.getSnapshot()).toMatchObject({
      notice: null,
      completion: { key: "remove:1", outcome: "Interrupted" },
    });
  });

  it("dismisses an error notice but leaves a pending notice alone", async () => {
    const store = createOnshapeConnectionOperationStore();
    await store.run("add", "Verifying.", "Unexpected.", async () => ({
      _tag: "Error",
      message: "Rejected.",
    }));

    store.dismissError();
    expect(store.getSnapshot().notice).toBeNull();

    let release!: () => void;
    const running = store.run("add", "Verifying.", "Unexpected.", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { _tag: "Success", value: undefined };
    });
    store.dismissError();
    expect(store.getSnapshot().notice?._tag).toBe("Pending");
    release();
    await running;
  });

  it("keeps an overlay recorded during an operation when the operation completes", async () => {
    const store = createOnshapeConnectionOperationStore();

    await store.run("rename:1", "Renaming.", "Unexpected.", async () => {
      store.recordConnection(connection(T2, "Renamed"));
      return { _tag: "Success", value: undefined };
    });

    expect(store.getSnapshot().overlays.get(connectionId)?.connection?.name).toBe("Renamed");
  });

  it("drops an overlay once the server catalog is at least as new", () => {
    const store = createOnshapeConnectionOperationStore();
    store.recordConnection(connection(T2));

    store.reconcileCatalog(T1);
    expect(store.getSnapshot().overlays.has(connectionId)).toBe(true);

    store.reconcileCatalog(T2);
    expect(store.getSnapshot().overlays.size).toBe(0);
    expect(store.getSnapshot().catalogUpdatedAt).toBe(T2);
  });

  it("ignores a change the catalog already reflects", () => {
    const store = createOnshapeConnectionOperationStore();
    store.reconcileCatalog(T2);

    store.recordConnection(connection(T2));
    store.recordRemoval(connectionId, T1);
    expect(store.getSnapshot().overlays.size).toBe(0);

    store.recordRemoval(connectionId, T3);
    expect(store.getSnapshot().overlays.get(connectionId)).toEqual({
      connection: null,
      updatedAt: T3,
    });
  });

  it("ignores a stale catalog that arrives after a newer one", () => {
    const store = createOnshapeConnectionOperationStore();
    store.reconcileCatalog(T2);
    store.recordConnection(connection(T3));
    const listener = vi.fn();
    store.subscribe(listener);

    store.reconcileCatalog(T1);

    expect(store.getSnapshot().catalogUpdatedAt).toBe(T2);
    expect(store.getSnapshot().overlays.has(connectionId)).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  it("does not notify when the same catalog is reconciled again", () => {
    const store = createOnshapeConnectionOperationStore();
    store.reconcileCatalog(T1);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.reconcileCatalog(T1);
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    store.reconcileCatalog(T2);
    expect(listener).not.toHaveBeenCalled();
  });
});
