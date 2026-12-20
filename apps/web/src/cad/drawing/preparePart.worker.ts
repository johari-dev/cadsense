// Prepares part drawings off the main thread. The drawing panel posts a part's GLB bytes and gets
// back what runPartJob made of them, one part at a time.
import { runPartJob, type PrepareReply, type PrepareRequest } from "./preparePart";

// Dedicated workers post to their owner; this API has no target origin argument.
// eslint-disable-next-line unicorn/require-post-message-target-origin
const post = (reply: PrepareReply) => globalThis.postMessage(reply);

globalThis.addEventListener("message", (event: MessageEvent<PrepareRequest>) => {
  const { id } = event.data;
  runPartJob(event.data).then(
    (prepared) => post({ id, prepared }),
    // Name and message, so the panel's String(cause) reads as it did on the main thread.
    (cause: unknown) =>
      post({
        id,
        error:
          cause instanceof Error
            ? { name: cause.name, message: cause.message }
            : { name: "", message: String(cause) },
      }),
  );
});
