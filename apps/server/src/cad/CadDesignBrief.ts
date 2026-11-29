import {
  CADSENSE_DESIGN_BRIEF_DEFAULT_PATH,
  CADSENSE_PROJECT_FILE_NAME,
} from "@cadsense/contracts";
import { parseCadsenseProjectFile } from "@cadsense/shared/cadsenseProjectFile";
import { stripDesignBriefComments } from "@cadsense/shared/designBrief";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

/** Largest brief injected into review instructions. Longer files are cut here with a note. */
export const CAD_DESIGN_BRIEF_MAX_BYTES = 16 * 1024;

/** A designer-written brief read from the project workspace. See CadDesignBrief.md. */
export interface CadDesignBrief {
  /** Workspace-relative path the brief was read from. */
  readonly path: string;
  /** Size of the file on disk, before trimming and truncation. */
  readonly bytes: number;
  /** Trimmed markdown, cut at CAD_DESIGN_BRIEF_MAX_BYTES with a truncation note. */
  readonly content: string;
}

/**
 * Strip HTML comments, trim, and cap the brief at the byte limit, telling the agent when content
 * was cut. The template's questions live in a comment, so only the student's sentences survive.
 */
function capDesignBrief(raw: Uint8Array): string {
  const text = stripDesignBriefComments(new TextDecoder().decode(raw));
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= CAD_DESIGN_BRIEF_MAX_BYTES) return text;
  // Streaming decode drops a UTF-8 sequence split by the cut instead of emitting U+FFFD.
  const kept = new TextDecoder()
    .decode(encoded.subarray(0, CAD_DESIGN_BRIEF_MAX_BYTES), { stream: true })
    .trimEnd();
  return `${kept}\n\n[Design brief truncated at ${CAD_DESIGN_BRIEF_MAX_BYTES / 1024} KiB; the file is ${raw.byteLength} bytes.]`;
}

/**
 * Where the project's design brief lives: `designBrief` from cadsense.json, else DESIGN.md at the
 * workspace root. Null, with a warning, when the configured path leaves the workspace. Fails when
 * cadsense.json exists but cannot be read: the path is then not known, and guessing DESIGN.md
 * would read or write the wrong file. Also used to save an agent proposal the student approved,
 * so both read and write the same file.
 */
export const resolveCadDesignBriefPath = Effect.fn("resolveCadDesignBriefPath")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.make;
  const projectFile = yield* fileSystem
    .readFileString(path.join(workspaceRoot, CADSENSE_PROJECT_FILE_NAME))
    .pipe(
      Effect.map(parseCadsenseProjectFile),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  const configuredPath = projectFile?.designBrief;
  const resolved = yield* workspacePaths
    .resolveRelativePathWithinRoot({
      workspaceRoot,
      relativePath: configuredPath ?? CADSENSE_DESIGN_BRIEF_DEFAULT_PATH,
    })
    .pipe(
      Effect.tapError(() =>
        Effect.logWarning("Ignoring the cadsense.json designBrief path outside the workspace.", {
          workspaceRoot,
          designBrief: configuredPath,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
  return resolved && { ...resolved, configured: configuredPath !== undefined };
});

/**
 * The brief from resolveCadDesignBriefPath. A missing or empty file, or a path outside the
 * workspace, means no brief (null). Fails, with a warning logged, when cadsense.json or the brief
 * file exists but cannot be read, so callers can tell that apart from a brief that is gone.
 */
const readBrief = Effect.fn("readBrief")(
  function* (workspaceRoot: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolved = yield* resolveCadDesignBriefPath(workspaceRoot);
    if (!resolved) return null;
    const raw = yield* fileSystem.readFile(resolved.absolutePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () =>
          (resolved.configured
            ? Effect.logWarning("The design brief configured in cadsense.json does not exist.", {
                path: resolved.relativePath,
              })
            : Effect.void
          ).pipe(Effect.as(null)),
      ),
    );
    if (!raw) return null;
    const content = capDesignBrief(raw);
    return content.length === 0
      ? null
      : ({ path: resolved.relativePath, bytes: raw.byteLength, content } satisfies CadDesignBrief);
  },
  Effect.tapError((cause) =>
    Effect.logWarning("Could not read the project design brief.", { cause }),
  ),
);

/**
 * Read the project's design brief once. A missing or empty file means no brief, and so does every
 * other problem (a path outside the workspace, an unreadable file), so the caller never fails
 * because of the brief. Called by cad_context and to check an agent's proposal.
 */
export const readCadDesignBrief = (workspaceRoot: string) =>
  readBrief(workspaceRoot).pipe(Effect.orElseSucceed(() => null));

/**
 * A reader for one provider session, run at session start and before each new turn. Like
 * readCadDesignBrief, except that a read that fails returns the brief as last read. A running chat
 * compares each read with what it last delivered (cadGuidanceUpdate), so "no brief" from a failed
 * read would tell the agent to disregard a brief the student still has.
 */
export const cadDesignBriefReader = (workspaceRoot: string) => {
  let lastRead: CadDesignBrief | null = null;
  return readBrief(workspaceRoot).pipe(
    Effect.tap((brief) =>
      Effect.sync(() => {
        lastRead = brief;
      }),
    ),
    Effect.orElseSucceed(() => lastRead),
  );
};
