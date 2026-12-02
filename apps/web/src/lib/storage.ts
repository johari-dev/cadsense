import { Debouncer } from "@tanstack/react-pacer";

/** Key-value storage. `V` is a string for raw storage, or a decoded value for a JSON layer. */
export interface StateStorage<R = unknown, V = string> {
  getItem: (name: string) => V | null | Promise<V | null>;
  setItem: (name: string, value: V) => R;
  removeItem: (name: string) => R;
}

export interface DebouncedStorage<R = unknown, V = string> extends StateStorage<R, V> {
  flush: () => void;
}

export function createMemoryStorage<V = string>(): StateStorage<unknown, V> {
  const store = new Map<string, V>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

export function isStateStorage<V = string>(
  storage: Partial<StateStorage<unknown, V>> | null | undefined,
): storage is StateStorage<unknown, V> {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

export function resolveStorage<V = string>(
  storage: Partial<StateStorage<unknown, V>> | null | undefined,
): StateStorage<unknown, V> {
  return isStateStorage(storage) ? storage : createMemoryStorage<V>();
}

/**
 * Wraps a storage so only the last `setItem` in each debounce window reaches it.
 * Put it above an encoding layer (JSON) to skip encoding the values it drops.
 */
export function createDebouncedStorage<V = string>(
  baseStorage: Partial<StateStorage<unknown, V>> | null | undefined,
  debounceMs: number = 300,
): DebouncedStorage<unknown, V> {
  const resolvedStorage = resolveStorage(baseStorage);
  const debouncedSetItem = new Debouncer(
    (name: string, value: V) => {
      resolvedStorage.setItem(name, value);
    },
    { wait: debounceMs },
  );

  return {
    getItem: (name) => resolvedStorage.getItem(name),
    setItem: (name, value) => {
      debouncedSetItem.maybeExecute(name, value);
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      resolvedStorage.removeItem(name);
    },
    flush: () => {
      debouncedSetItem.flush();
    },
  };
}
