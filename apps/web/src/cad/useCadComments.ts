import { useAtomValue } from "@effect/atom-react";
import type { CadComment, CadCommentsCatalog, ScopedThreadRef } from "@cadsense/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { cadPanelEnvironment } from "../state/cadPanel";

const EMPTY_COMMENTS: readonly CadComment[] = [];
const EMPTY_CAPTURE_VIEWS: CadCommentsCatalog["captureViews"] = {};

/**
 * A thread's CAD comments, each with its model descriptor, and the agent's captured view behind
 * each point target. Empty until the server's catalog arrives. Needs no CAD scene, so lists can
 * read comments while the model is closed or still loading.
 */
export function useCadComments(threadRef: ScopedThreadRef): {
  readonly comments: readonly CadComment[];
  readonly captureViews: CadCommentsCatalog["captureViews"];
} {
  const state = useAtomValue(
    cadPanelEnvironment.comments({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  return useMemo(
    () =>
      AsyncResult.isSuccess(state)
        ? {
            comments: state.value.comments.map((comment) => ({
              ...comment,
              modelDescriptor: state.value.modelDescriptors[comment.modelKey] ?? "",
            })),
            captureViews: state.value.captureViews,
          }
        : { comments: EMPTY_COMMENTS, captureViews: EMPTY_CAPTURE_VIEWS },
    [state],
  );
}
