import type { CadSnapshotWorkerInput, CadSnapshotWorkerOutput } from "./cadSnapshotJob";
import { CadSnapshotError, renderCadSnapshot, type CadSnapshotRender } from "./cadSnapshotRender";

/**
 * Renders one snapshot, then is terminated. The owner (cadSnapshotJob.ts) sends "start" once, then
 * "stop" or "png" any number of times; termination is the only cleanup.
 */

// Dedicated workers post to their owner; this API has no target origin argument.
// eslint-disable-next-line unicorn/require-post-message-target-origin
const post = (message: CadSnapshotWorkerOutput) => globalThis.postMessage(message);
let render: CadSnapshotRender | null = null;
let failed = false;
const fail = (error: unknown) => {
  failed = true;
  // Only messages written for the user leave the worker; anything else is a bug to read here.
  if (!(error instanceof CadSnapshotError)) console.error(error);
  post({
    type: "failed",
    message: error instanceof CadSnapshotError ? error.message : "The snapshot could not render.",
  });
};
globalThis.addEventListener("message", (event: MessageEvent<CadSnapshotWorkerInput>) => {
  const message = event.data;
  if (message.type === "start") {
    const { canvas, view, width, height, samples } = message;
    renderCadSnapshot({
      view,
      canvas,
      width,
      height,
      samples,
      onSamples: (count) => post({ type: "samples", samples: count }),
      onFailed: fail,
    })
      .then((started) => {
        render = started;
        return started.done;
      })
      .then(() => {
        if (!failed) post({ type: "done" });
      }, fail);
  } else if (message.type === "stop") render?.stop();
  else
    (render?.toPng() ?? Promise.reject(new Error("No image yet"))).then(
      (png) => post({ type: "png", png }),
      () => post({ type: "png", png: null }),
    );
});
