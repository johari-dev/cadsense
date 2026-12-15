import { Component, lazy, type ComponentType, type ReactNode } from "react";

/**
 * A component split into its own chunk whose import failed: offline, chunk replaced by a deploy,
 * or the desktop backend restarting.
 */
export class ChunkLoadError extends Error {
  override readonly name = "ChunkLoadError";

  constructor(cause: unknown) {
    super("Part of the app failed to load.", { cause });
  }
}

/**
 * React's `lazy()` for a component in its own chunk, with a failed import reported as a
 * `ChunkLoadError` so `ChunkLoadBoundary` can tell it from an error in the component. Render it
 * inside `<Suspense>`.
 *
 * A failed import is not retried in the page: browsers before Chromium 156, which includes the
 * desktop app's, answer a repeated `import()` of a failed module from memory without a request.
 * Recovery is a reload, which the boundary's fallback offers.
 */
export function lazyChunk<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy(() =>
    load().then(
      (component) => ({ default: component }),
      (cause: unknown) => {
        throw new ChunkLoadError(cause);
      },
    ),
  );
}

interface ChunkLoadBoundaryState {
  readonly failed: boolean;
  readonly other: { readonly thrown: unknown } | null;
}

/**
 * Catches a `lazyChunk` component that failed to load and renders `fallback` in its place. Any
 * other error is thrown on to the boundary above, as it was before the component was split out.
 */
export class ChunkLoadBoundary extends Component<
  { readonly children: ReactNode; readonly fallback: ReactNode },
  ChunkLoadBoundaryState
> {
  override state: ChunkLoadBoundaryState = { failed: false, other: null };

  static getDerivedStateFromError(thrown: unknown): ChunkLoadBoundaryState {
    return thrown instanceof ChunkLoadError
      ? { failed: true, other: null }
      : { failed: false, other: { thrown } };
  }

  override render() {
    if (this.state.other) throw this.state.other.thrown;
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
