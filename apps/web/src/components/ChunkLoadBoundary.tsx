import { Component, createElement, use, type ComponentType, type ReactNode } from "react";

/**
 * A component split into its own chunk whose import failed: offline, chunk replaced by a deploy,
 * or the desktop backend restarting. `forget` drops the failed import so the next render tries
 * again.
 */
export class ChunkLoadError extends Error {
  override readonly name = "ChunkLoadError";

  constructor(
    cause: unknown,
    readonly forget: () => void,
  ) {
    super("Part of the app failed to load.", { cause });
  }
}

/**
 * Like React's `lazy()`, for a component in its own chunk, but a failed import is not kept
 * forever: it throws a `ChunkLoadError` for `ChunkLoadBoundary`, whose retry imports again. A
 * successful import is shared, so later mounts render without suspending. Render it inside
 * `<Suspense>`.
 */
export function lazyChunk<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let pending: Promise<ComponentType<P>> | null = null;
  const forget = () => {
    pending = null;
  };
  // The failed promise stays until a retry forgets it, so React re-rendering after the rejection
  // reads the same failure instead of starting a new import each time.
  const loaded = () =>
    (pending ??= load().catch((cause: unknown) => {
      throw new ChunkLoadError(cause, forget);
    }));
  return function LazyChunk(props: P) {
    return createElement(use(loaded()), props);
  };
}

interface ChunkLoadBoundaryState {
  readonly error: ChunkLoadError | null;
  readonly other: { readonly thrown: unknown } | null;
}

/**
 * Catches a `lazyChunk` component that failed to load and renders `fallback`, whose `retry`
 * imports it again. Any other error is thrown on to the boundary above, as it was before the
 * component was split out.
 */
export class ChunkLoadBoundary extends Component<
  {
    readonly children: ReactNode;
    readonly fallback: ComponentType<{ readonly retry: () => void }>;
  },
  ChunkLoadBoundaryState
> {
  override state: ChunkLoadBoundaryState = { error: null, other: null };

  static getDerivedStateFromError(thrown: unknown): ChunkLoadBoundaryState {
    return thrown instanceof ChunkLoadError
      ? { error: thrown, other: null }
      : { error: null, other: { thrown } };
  }

  readonly retry = () => {
    this.state.error?.forget();
    this.setState({ error: null, other: null });
  };

  override render() {
    if (this.state.other) throw this.state.other.thrown;
    return this.state.error
      ? createElement(this.props.fallback, { retry: this.retry })
      : this.props.children;
  }
}
