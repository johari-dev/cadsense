// Everything a sheet needs from one part's mesh: its analysis and the four projected views.
// It takes about a second of CPU per part, so the drawing panel runs it in preparePart.worker.ts.
import {
  analyzePart,
  projectView,
  viewSpecs,
  type DrawingView,
  type PartAnalysis,
} from "./analysis";
import { loadGlbPart } from "./loadPart";

export interface Prepared {
  readonly part: PartAnalysis;
  readonly views: Record<"front" | "top" | "right" | "iso", DrawingView>;
}

/** Analyzes and projects one cached part GLB. The same bytes always give the same result. */
export const preparePart = async (bytes: ArrayBuffer): Promise<Prepared> => {
  const part = analyzePart(await loadGlbPart(bytes));
  const specs = viewSpecs(part.frame);
  return {
    part,
    views: {
      front: projectView(part, specs.front),
      top: projectView(part, specs.top),
      right: projectView(part, specs.right),
      iso: projectView(part, specs.iso),
    },
  };
};

/** What the drawing panel posts to the worker, and what the worker posts back under the same id. */
export interface PrepareRequest {
  readonly id: number;
  readonly bytes: ArrayBuffer;
}
export type PrepareReply =
  | { readonly id: number; readonly prepared: Prepared }
  | { readonly id: number; readonly error: { readonly name: string; readonly message: string } };
