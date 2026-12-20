/**
 * The sidebar's Comments tab: the thread's CAD comments as a list, read without the CAD scene.
 * It is the CAD panel's own list (`CadCommentsList`): Open, Reviewed and History, the severity
 * legend, and review actions with a dismiss reason. Each row adds a picture of the finding, the
 * agent's capture, and "Open in model", which shows the Model tab moved to that comment.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  CadCaptureCard,
  type AssetResource,
  type CadComment,
  type CadCommentSeverity,
  type ProjectId,
  type ScopedThreadRef,
} from "@cadsense/contracts";
import { cadCommentModelDescriptor } from "@cadsense/shared/cadCommentIdentity";
import { Button } from "@cadsense/ui/button";
import { CubeIcon } from "@cadsense/ui/icons";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useState } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import {
  CadCommentsList,
  type CadCommentFilter,
  type CadCommentSelection,
} from "../cad/CadCommentsCard";
import type { CadCommentLocation } from "../cad/cadCommentReviewStore";
import { useCadCommentReviewStore } from "../cad/cadCommentReviewStore";
import { cadVisibleViewer } from "../cad/CadVisibleViewer";
import { useModelThumbnail } from "../cad/modelThumbnails";
import { useCadComments } from "../cad/useCadComments";
import { useRightPanelStore } from "../rightPanelStore";
import { cadPanelEnvironment } from "../state/cadPanel";
import { useThreadActivities } from "../state/entities";
import { commentCaptureId, commentTabLists, type AgentCapture } from "./EmbedComments.logic";

const decodeCaptureCard = Schema.decodeUnknownOption(CadCaptureCard);

export function EmbedComments({
  threadRef,
  projectId,
  onDiscussed,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The thread's project, whose current model separates current comments from History. */
  readonly projectId: ProjectId;
  /** Runs after Discuss has put a comment in the composer: the shell shows the chat. */
  readonly onDiscussed: () => void;
}) {
  const { comments } = useCadComments(threadRef);
  const snapshotId = useCurrentSnapshotId(threadRef, projectId);
  // The loaded model names its revision when the Model tab has shown it this session.
  const manifest = snapshotId ? cadVisibleViewer.peek(threadRef.environmentId, snapshotId) : null;
  const { lists, previousRevision } = commentTabLists(comments, {
    snapshotId,
    descriptor: manifest ? cadCommentModelDescriptor(manifest) : null,
  });
  const captures = useAgentCaptures(threadRef);

  const [filter, setFilter] = useState<CadCommentFilter>("open");
  const [hiddenSeverities, setHiddenSeverities] = useState<ReadonlySet<CadCommentSeverity>>(
    () => new Set(),
  );
  // The expanded row. Choosing it again folds it.
  const [selection, setSelection] = useState<CadCommentSelection | null>(null);
  const choose = (comment: CadComment, target: CadCommentLocation) =>
    setSelection((current) =>
      current?.id === comment.id && target === "all" && current.target === "all"
        ? null
        : { id: comment.id, target, request: (current?.request ?? 0) + 1 },
    );

  return (
    <CadCommentsList
      threadRef={threadRef}
      comments={comments}
      lists={lists}
      previousRevision={previousRevision}
      filter={filter}
      setFilter={setFilter}
      hiddenSeverities={hiddenSeverities}
      setHiddenSeverities={setHiddenSeverities}
      selection={selection}
      choose={choose}
      clearSelection={(id) =>
        setSelection((current) => (!id || current?.id === id ? null : current))
      }
      focusNotice=""
      docked
      onDiscussed={onDiscussed}
      renderPicture={(comment, expanded) => {
        const picture = {
          threadRef,
          comment,
          captureId: commentCaptureId(comment, captures),
        };
        return expanded ? (
          <div className="relative">
            <CommentPicture {...picture} className="h-32 w-full rounded-lg" />
            <Button
              size="compact"
              variant="outline"
              className="absolute right-2 bottom-2 gap-1.5 bg-popover [&_svg]:mx-0"
              onClick={() => {
                // The CAD panel takes the request when it mounts in the Model tab, as it does
                // for "Open comments in CAD" in the chat, and moves the camera to the comment.
                useCadCommentReviewStore
                  .getState()
                  .request(threadRef, { id: comment.id, target: "all" });
                useRightPanelStore.getState().open(threadRef, "cad");
              }}
            >
              <CubeIcon />
              Open in model
            </Button>
          </div>
        ) : (
          <CommentPicture {...picture} className="h-12 w-16 rounded" />
        );
      }}
    />
  );
}

/** The snapshot the thread's CAD panel shows, from the panel's watch, which the chat holds too. */
function useCurrentSnapshotId(threadRef: ScopedThreadRef, projectId: ProjectId) {
  const state = useAtomValue(
    cadPanelEnvironment.watch({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, projectId },
    }),
  );
  return AsyncResult.isSuccess(state) ? (state.value.view?.snapshotId ?? null) : null;
}

/** The views the agent captured in this thread, from its `cad.captured` activities. */
function useAgentCaptures(threadRef: ScopedThreadRef): ReadonlyArray<AgentCapture> {
  const activities = useThreadActivities(threadRef);
  return useMemo(
    () =>
      activities.flatMap((activity) => {
        if (activity.kind !== "cad.captured") return [];
        const card = decodeCaptureCard(activity.payload);
        return Option.isSome(card)
          ? [
              {
                captureId: card.value.captureId,
                snapshotId: card.value.snapshotId,
                turnId: activity.turnId,
                createdAt: activity.createdAt,
              },
            ]
          : [];
      }),
    [activities],
  );
}

/**
 * A row's picture: the agent's capture behind the comment, or the model's thumbnail when the
 * agent captured none of that revision in that turn.
 */
function CommentPicture(props: PictureProps & { readonly captureId: string | null }) {
  const { captureId } = props;
  return captureId ? (
    <CapturePicture {...props} captureId={captureId} />
  ) : (
    <ThumbnailPicture {...props} />
  );
}

interface PictureProps {
  readonly threadRef: ScopedThreadRef;
  readonly comment: CadComment;
  /** Its size and corners. */
  readonly className: string;
}

function CapturePicture(props: PictureProps & { readonly captureId: string }) {
  const resources = useMemo(
    (): AssetResource[] => [
      {
        _tag: "attachment",
        attachmentId: `cad-${props.captureId}`,
        fileName: "CAD capture.png",
        mimeType: "image/png",
      },
    ],
    [props.captureId],
  );
  const [url] = useAssetUrls(props.threadRef.environmentId, resources);
  return <Picture {...props} url={url ?? null} />;
}

function ThumbnailPicture(props: PictureProps) {
  const { url } = useModelThumbnail(props.threadRef.environmentId, props.comment.snapshotId);
  return <Picture {...props} url={url} />;
}

/** The picture, on the muted fill while it loads. */
const Picture = (props: PictureProps & { readonly url: string | null }) => (
  <span
    data-embed-comment-picture={props.comment.number}
    className={`block shrink-0 overflow-hidden bg-muted ${props.className}`}
  >
    {props.url ? (
      <img
        src={props.url}
        alt={`The agent's view of comment ${props.comment.number}`}
        loading="lazy"
        className="h-full w-full object-cover"
      />
    ) : null}
  </span>
);
