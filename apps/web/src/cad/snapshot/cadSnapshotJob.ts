import type { CadSnapshotSource } from "../CadSceneRenderer";
import { serializeCadSnapshot, type CadSnapshotScene } from "./cadSnapshotScene";

export type CadSnapshotWorkerInput =
  | {
      readonly type: "start";
      readonly canvas: OffscreenCanvas;
      readonly view: CadSnapshotScene;
      readonly width: number;
      readonly height: number;
      readonly samples: number;
    }
  | { readonly type: "stop" }
  | { readonly type: "png" };
export type CadSnapshotWorkerOutput =
  | { readonly type: "samples"; readonly samples: number }
  | { readonly type: "done" }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "png"; readonly png: Blob | null };

export interface CadSnapshotJob {
  /** Stops adding samples and keeps the image as it is. `onDone` follows. */
  readonly stop: () => void;
  /** The current image as a PNG, at the job's full size. */
  readonly toPng: () => Promise<Blob>;
  /** Ends the render at any point, a scene build included, and frees its GPU device. */
  readonly dispose: () => void;
}

/**
 * Path traces `source` with Studio lighting into `canvas` at `width` x `height` device pixels,
 * in a worker of its own: the main thread only copies the geometry once and hands it over. The
 * image refines in place on the canvas. `canvas` must be new, since a canvas can hand its
 * drawing to a worker only once. `onFailed` gets a message to show; the job is over after it.
 */
export const startCadSnapshot = ({
  source,
  canvas,
  width,
  height,
  samples,
  onSamples,
  onDone,
  onFailed,
}: {
  source: CadSnapshotSource;
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  /** Samples per pixel at which the image is final. */
  samples: number;
  /** The average samples per pixel so far. The first call means rendering has started. */
  onSamples: (samples: number) => void;
  /** The image reached `samples`, or was stopped. */
  onDone: () => void;
  onFailed: (message: string) => void;
}): CadSnapshotJob => {
  const worker = new Worker(new URL("./CadSnapshot.worker.ts", import.meta.url), {
    type: "module",
    name: "cad-snapshot",
  });
  const waiting: Array<{ resolve: (png: Blob) => void; reject: (error: Error) => void }> = [];
  let ended = false;
  const end = () => {
    ended = true;
    worker.terminate();
    for (const request of waiting.splice(0))
      request.reject(new Error("The snapshot ended before its image was read."));
  };
  const send = (message: CadSnapshotWorkerInput, transfer: Transferable[] = []) =>
    worker.postMessage(message, transfer);
  worker.addEventListener("message", (event: MessageEvent<CadSnapshotWorkerOutput>) => {
    const message = event.data;
    if (message.type === "samples") onSamples(message.samples);
    else if (message.type === "done") onDone();
    else if (message.type === "failed") {
      end();
      onFailed(message.message);
    } else {
      const request = waiting.shift();
      if (message.png) request?.resolve(message.png);
      else request?.reject(new Error("The snapshot could not be encoded."));
    }
  });
  // The worker script failed to load or threw outside a render.
  worker.addEventListener("error", () => {
    end();
    onFailed("The snapshot could not render.");
  });
  const offscreen = canvas.transferControlToOffscreen();
  const { scene, buffers } = serializeCadSnapshot(source);
  send({ type: "start", canvas: offscreen, view: scene, width, height, samples }, [
    offscreen,
    ...buffers,
  ]);
  return {
    stop: () => send({ type: "stop" }),
    toPng: () =>
      new Promise<Blob>((resolve, reject) => {
        if (ended) return reject(new Error("The snapshot has ended."));
        waiting.push({ resolve, reject });
        send({ type: "png" });
      }),
    dispose: end,
  };
};
