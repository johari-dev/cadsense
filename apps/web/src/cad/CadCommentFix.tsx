import type {
  CadComment,
  CadCommentFixOption,
  CadCommentFixStep,
  CadCommentOutdated,
  CadSnapshotManifest,
} from "@cadsense/contracts";
import type { ReactNode } from "react";
import {
  CaretRightIcon,
  CheckIcon,
  EyeIcon,
  EyeSlashIcon,
  InfoIcon,
  SparkleIcon,
  StarIcon,
  WarningCircleIcon,
  XIcon,
} from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";

type CadCommentFixValue = NonNullable<CadComment["fix"]>;

/**
 * The option a comment's fix opens on: the one the agent recommends, else the first. Several
 * options carry exactly one recommendation; older fixes carry none.
 */
export const defaultFixOption = (fix: CadCommentFixValue): number =>
  Math.max(
    fix.options.findIndex((option) => option.recommended),
    0,
  );

/** A proving check read again on a newer revision: its reading before the fix, and there. */
interface FixProof {
  readonly label: string;
  readonly before: string | null;
  readonly reading: string | null;
}

/**
 * What a comment's fix says after a newer revision changed its geometry, from the server's
 * rechecks on that revision (`CadCommentOutdated.rechecks`):
 * - `landed`: every check of option `index` passes there, so the student applied it; `proofs`
 *   are its proving checks (failed before the fix) with their new readings.
 * - `missing`: measured, and a proving check still fails, at `reading`.
 * - `unmeasured`: nothing measured it (an Onshape project, a file not exported again, no
 *   reading), so the card asks the student.
 */
export type CadFixRecheckOutcome =
  | { readonly kind: "landed"; readonly index: number; readonly proofs: readonly FixProof[] }
  | { readonly kind: "missing"; readonly label: string; readonly reading: string }
  | { readonly kind: "unmeasured" };

/**
 * Reads `outdated`'s rechecks against `fix`. Null unless a geometry change outdated the comment,
 * and null for a fresh fix: one whose option ran on the revision `shown` (see `fixLinesUpWith`),
 * as when the agent built it on the new revision after that revision outdated the comment. Its
 * rechecks belong to an older fix, if any, so they say nothing about this one.
 * For `missing`, the `selected` option's proving check comes first: its steps are the ones shown.
 */
export function fixRecheckOutcome(
  fix: CadCommentFixValue,
  outdated: CadCommentOutdated | null | undefined,
  selected: number,
  shown: CadSnapshotManifest | null,
): CadFixRecheckOutcome | null {
  if (outdated?.reason !== "geometry-changed") return null;
  if (fix.options.some((option) => fixLinesUpWith(option, shown))) return null;
  // Each option's checks beside their new readings. A recheck re-runs the option's measures, in
  // the order of its checks; a label that differs there doesn't line up, and counts as unread.
  const reread = fix.options.map((option) => {
    const recheck = outdated.rechecks.find((candidate) => candidate.runId === option.runId);
    if (!recheck?.checks.length) return null;
    return option.checks.map((check, index) => {
      const again = recheck.checks[index];
      return { check, again: again?.label === check.label ? again : undefined };
    });
  });
  const proving = (check: FixCheck) => check.passed && !check.passedBefore;
  const index = reread.findIndex((pairs) => pairs?.every(({ again }) => again?.passed) ?? false);
  const landed = reread[index];
  if (landed)
    return {
      kind: "landed",
      index,
      proofs: landed
        .filter(({ check }) => proving(check))
        .map(({ check, again }) => ({
          label: check.label,
          before: check.before,
          reading: again?.reading ?? null,
        })),
    };
  const still = [reread[selected], ...reread.filter((_, at) => at !== selected)]
    .flatMap((pairs) => pairs ?? [])
    .flatMap(({ check, again }) =>
      proving(check) && again && !again.passed && again.reading !== null
        ? [{ label: check.label, reading: again.reading }]
        : [],
    )[0];
  return still ? { kind: "missing", ...still } : { kind: "unmeasured" };
}

/**
 * A selection's letter, as the preview draws it on the face or edge to pick in the Current view:
 * dark on teal, a color the model uses for nothing else.
 */
function PickBadge(props: { readonly letter: string }) {
  return (
    <span className="me-1 inline-flex size-[14px] items-center justify-center rounded-[3px] bg-[#5eead4] align-[-2px] text-[10px] font-bold leading-none text-[#0b0b0b]">
      {props.letter}
    </span>
  );
}

/**
 * Whether `option` can be drawn on the model `manifest` shows: it has a model, and it ran on the
 * same file bytes that model was imported from, so its geometry is in that model's world
 * coordinates. A fix from another file, or from this file before it changed, would land in the
 * wrong place.
 */
export const fixLinesUpWith = (
  option: CadCommentFixOption,
  manifest: CadSnapshotManifest | null,
): boolean =>
  option.model !== null &&
  manifest !== null &&
  option.base?.revision != null &&
  option.base.revision === manifest.root.microversionId;

/**
 * Whether `comment`, from an earlier revision, belongs with the revision `snapshotId` on screen:
 * it's open, has a fix, and that revision outdated its geometry and re-measured the fix. The
 * student applied the fix and synced, so whether it landed belongs in Open, not History, and
 * selecting it stays on this revision. Its targets are on the old geometry, so it has no pins.
 */
export const carriedOnto = (comment: CadComment, snapshotId: string | null | undefined) =>
  comment.state === "open" &&
  Boolean(comment.fix) &&
  comment.outdated?.reason === "geometry-changed" &&
  comment.outdated.snapshotId === snapshotId;

/** A length or angle as Onshape's dialog shows it: `4 mm`, `30°`. */
const QUANTITY = /^-?\d+(\.\d+)?\s?(mm|cm|m|in|ft|deg|rad|°)$/;

/**
 * The label on a previewed change: the lengths and angles its last step sets (`7.7 mm`), which is
 * the number the person will type in Onshape. Null for a custom script, whose inputs aren't
 * Onshape's, and for a step that sets none.
 */
export function fixChangeLabel(option: CadCommentFixOption): string | null {
  const step = option.steps.at(-1);
  if (step?.kind !== "native") return null;
  const quantities = step.inputs.flatMap((input) =>
    QUANTITY.test(input.value.trim()) ? [input.value.trim()] : [],
  );
  return quantities.length ? quantities.join(", ") : null;
}

/**
 * A step as the instruction a person follows in Onshape: the feature, then the dialog fields to
 * set, in the dialog's own words (`step.inputs`), one field a row with its value beside it. A
 * selection field carries its pick letter, the badge the preview draws on what to select.
 */
function FixStep(props: { readonly step: CadCommentFixStep }) {
  const { step } = props;
  return (
    <div className="min-w-0 flex-1">
      <span className="font-medium text-foreground">{step.typeName}</span>
      {step.kind === "custom" ? (
        <span className="text-muted-foreground"> (custom feature from {step.path})</span>
      ) : null}
      {step.inputs.length ? (
        <dl className="mt-0.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[12px] leading-4">
          {step.inputs.map((input, index) => (
            // Inputs are a fixed list from the stored fix; two can share a label.
            <div key={`${index}:${input.label}`} className="contents">
              <dt className="text-muted-foreground">
                {input.pick ? <PickBadge letter={input.pick} /> : null}
                {input.label}
              </dt>
              <dd className="min-w-0 break-words text-foreground">{input.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

type FixCheck = CadCommentFixOption["checks"][number];
/**
 * One check with its readings before and after the fix. A check that failed before and passes
 * after is the one that proves the fix, and stands out; one that already passed is a guard (the
 * fix didn't break it) and reads quietly. A proving check with no reading before (it measures
 * something the fix makes, like a fillet's radius) says that, not that a reading failed.
 */
function FixCheckRow(props: { readonly check: FixCheck }) {
  const { check } = props;
  const proves = check.passed && !check.passedBefore;
  const guard = check.passed && check.passedBefore;
  return (
    <li className="flex items-start gap-1.5">
      {check.passed ? (
        <CheckIcon
          aria-label="Passed"
          className={cn(
            "mt-0.5 size-3.5 shrink-0",
            guard ? "text-muted-foreground" : "text-success",
          )}
        />
      ) : (
        <XIcon aria-label="Failed" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      )}
      <span className={cn("min-w-0 flex-1", guard ? "text-muted-foreground" : "text-foreground")}>
        <span className={cn(proves && "font-medium")}>{check.label}</span>
        <span className={cn("block", proves ? "text-success" : "text-muted-foreground")}>
          {proves
            ? check.before === null
              ? "Not there before, passes with the fix"
              : "Failed before, passes with the fix"
            : guard
              ? "Already passed before the fix"
              : (check.failure ??
                (check.passedBefore ? "Passed before, fails with the fix" : "Still fails"))}
        </span>
      </span>
      <span
        className={cn(
          "shrink-0 tabular-nums",
          proves ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {check.before ?? "none"} → {check.after ?? "none"}
      </span>
    </li>
  );
}

const LETTERS = "ABC";

/** Where a newer revision leaves the fix, and the card's actions for it; see `fixRecheckOutcome`. */
export interface CadFixRevisionProps {
  readonly outcome: CadFixRecheckOutcome;
  /** The comment's own Resolve. */
  readonly onResolve: () => void;
  /** A resolve or other review of the comment is in flight. */
  readonly resolving: boolean;
  /** Hides the `landed` block for this session, leaving the fix as it was. */
  readonly onKeepOpen: () => void;
  /** Asks the agent in chat to check the fix on the current model (`unmeasured`). */
  readonly onCheck: () => void;
}

/** The light button of a revision block's pair, as in the card's mocks. */
const LEAD_ACTION =
  "border-transparent bg-foreground text-background [:hover,[data-pressed]]:bg-foreground/90";

/**
 * The block at the top of a fix whose comment a newer revision outdated: proof the fix landed,
 * the proving check that still fails, or, when nothing measured the revision, a question.
 */
function FixRevisionBlock(props: CadFixRevisionProps) {
  const { outcome } = props;
  if (outcome.kind === "landed")
    return (
      <div
        role="status"
        className="space-y-1.5 rounded-[6px] border border-success/40 bg-success/8 p-[8px]"
      >
        <p className="flex items-center gap-1.5 font-semibold text-success">
          <CheckIcon aria-hidden className="size-3.5 shrink-0" />
          The fix is in your new revision
        </p>
        <ul aria-label="Measured on the new revision" className="space-y-0.5 text-[12px] leading-4">
          {outcome.proofs.map((proof, index) => (
            <li key={`${index}:${proof.label}`} className="flex items-start gap-3">
              <span className="min-w-0 flex-1 text-foreground">{proof.label}</span>
              <span className="shrink-0 font-medium text-foreground tabular-nums">
                {proof.before ?? "none"} → {proof.reading ?? "none"}
              </span>
            </li>
          ))}
        </ul>
        <p className="text-[12px] leading-4 text-success">Measured on the new revision. Passes.</p>
        <div className="flex items-center gap-1 pt-0.5">
          <Button
            size="compact"
            variant="ghost"
            disabled={props.resolving}
            onClick={props.onResolve}
            className={LEAD_ACTION}
          >
            Resolve comment
          </Button>
          <Button
            size="compact"
            variant="ghost"
            onClick={props.onKeepOpen}
            className="text-muted-foreground"
          >
            Keep open
          </Button>
        </div>
      </div>
    );
  if (outcome.kind === "missing")
    return (
      <div
        role="status"
        className="space-y-1 rounded-[6px] border border-destructive/40 bg-destructive/8 p-[8px]"
      >
        <p className="flex items-center gap-1.5 font-semibold text-foreground">
          <XIcon aria-hidden className="size-3.5 shrink-0 text-destructive-foreground" />
          {outcome.label}: still {outcome.reading}
        </p>
        <p className="text-[12px] leading-4 text-secondary-label">
          The model changed, but this fix is not in the new revision. The steps below still apply.
        </p>
      </div>
    );
  return (
    <div
      role="status"
      className="space-y-1.5 rounded-[6px] border border-warning/40 bg-warning-surface p-[8px]"
    >
      <p className="flex items-center gap-1.5 font-semibold text-warning-foreground">
        <WarningCircleIcon aria-hidden className="size-3.5 shrink-0" />
        The model changed since this fix
      </p>
      <p className="text-[12px] leading-4 text-secondary-label">
        Did the fix work? Cadsense can measure the new revision for you.
      </p>
      <div className="flex items-center gap-1 pt-0.5">
        <Button size="compact" variant="ghost" onClick={props.onCheck} className={LEAD_ACTION}>
          Check it
        </Button>
        <Button
          size="compact"
          variant="ghost"
          disabled={props.resolving}
          onClick={props.onResolve}
          className="text-muted-foreground"
        >
          Resolve
        </Button>
      </div>
    </div>
  );
}

/**
 * A finding's suggested fix inside its open comment: the question when the agent offered several
 * options, the options to pick from (the recommended one tagged), and for the one shown the Preview
 * control, its Onshape steps and the checks the server read before and after it. Preview draws that
 * option on the model; the card owns which option is shown and whether it's previewed.
 *
 * After a newer revision changed the geometry (`revision`), a block on top says whether the fix
 * landed. When it did, or when nothing could measure it, the rest folds away as the previous
 * revision's; when it's measured missing, the steps stay open below.
 */
export function CadCommentFix(props: {
  readonly fix: CadCommentFixValue;
  /** The option shown. */
  readonly selected: number;
  readonly onSelect: (index: number) => void;
  /** Whether the shown option lines up with the model on screen; see `fixLinesUpWith`. */
  readonly previewable: boolean;
  readonly previewing: boolean;
  /** Why the model on screen can't show a preview right now (it's exploded), or null. */
  readonly previewBlocked?: string | null;
  readonly onPreview: (on: boolean) => void;
  readonly revision?: CadFixRevisionProps | null;
}) {
  const { fix, selected } = props;
  const blocked = props.previewBlocked ?? null;
  const option = fix.options[selected] ?? fix.options[0]!;
  const several = fix.options.length > 1;
  const revision = props.revision ?? null;
  // Landed or unmeasured, the steps belong to the previous revision and fold away.
  const folded = revision?.outcome.kind === "missing" ? null : revision;
  // The title over a folded fix: the option that landed, else the one shown.
  const headline =
    revision?.outcome.kind === "landed"
      ? (fix.options[revision.outcome.index] ?? option).title
      : option.title;
  const choice: ReactNode = several ? (
    <div role="group" aria-label="Fix options" className="flex flex-col gap-1">
      {fix.options.map((candidate, index) => (
        <button
          key={candidate.runId}
          type="button"
          aria-pressed={index === selected}
          onClick={() => props.onSelect(index)}
          className={cn(
            "flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-left transition-colors",
            index === selected
              ? "border-foreground/30 bg-accent"
              : "border-border hover:bg-foreground/[0.04]",
          )}
        >
          <span className="mt-px w-3 shrink-0 text-[11px] font-semibold text-muted-foreground">
            {LETTERS[index]}
          </span>
          <span className="min-w-0">
            <span className="block font-medium">
              {candidate.title}
              {candidate.recommended ? (
                <span className="ms-1.5 inline-flex items-center gap-0.5 rounded-[4px] border border-amber-200/60 px-1 align-[1px] text-[10.5px] font-medium leading-[15px] text-amber-200">
                  <StarIcon aria-hidden weight="fill" className="size-2.5" />
                  Recommended
                </span>
              ) : null}
            </span>
            {candidate.tradeoff ? (
              <span className="block text-[12px] text-muted-foreground">{candidate.tradeoff}</span>
            ) : null}
          </span>
        </button>
      ))}
    </div>
  ) : (
    <p className="font-semibold">{option.title}</p>
  );
  const body = (
    <>
      {/* Right under the option it draws, so longer steps and checks never push it out of the
          card's view. */}
      {props.previewable ? (
        <div className="space-y-1">
          <Button
            size="compact"
            variant="outline"
            // Its name says what a press does, so it carries no pressed state as well.
            data-cad-fix-preview-toggle
            disabled={blocked !== null}
            onClick={() => props.onPreview(!props.previewing)}
            className={cn(
              "gap-1.5 [&_svg]:mx-0",
              props.previewing && "border-amber-200/60 text-foreground",
            )}
          >
            {props.previewing ? <EyeSlashIcon /> : <EyeIcon />}
            {props.previewing ? "Hide preview" : "Preview on model"}
          </Button>
          {blocked !== null ? (
            <p className="text-[11.5px] leading-4 text-muted-foreground">{blocked}</p>
          ) : null}
        </div>
      ) : (
        <p className="text-[11.5px] leading-4 text-muted-foreground">
          Preview isn't available here. It needs the fix to have run on the exact file this model
          was imported from.
        </p>
      )}
      <ol aria-label="Steps in Onshape" className="space-y-1.5 text-secondary-label">
        {option.steps.map((step, index) => (
          // Steps are a fixed list from the stored fix; two can read the same, so order keys them.
          <li key={`${index}:${step.typeName}`} className="flex gap-1.5">
            <span className="text-muted-foreground tabular-nums">{index + 1}.</span>
            <FixStep step={step} />
          </li>
        ))}
      </ol>
      <ul aria-label="Checks" className="space-y-1 text-[12px] leading-4">
        {option.checks.map((check, index) => (
          <FixCheckRow key={`${index}:${check.label}`} check={check} />
        ))}
      </ul>
      <p className="flex items-start gap-1.5 text-[11.5px] leading-4 text-muted-foreground">
        <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        Checked on this computer, not in Onshape. Add the steps in Onshape and confirm the result
        there.
      </p>
    </>
  );
  return (
    <section
      aria-label="Suggested fix"
      className={cn(
        "space-y-[10px] rounded-[8px] border border-border bg-background/60 p-[10px] text-[13px] leading-[19px]",
        // The app theme doesn't define --success, which text-success reads (see the feature rail
        // in FeatureScriptPreview); the proving check needs it, so the card sets its own.
        "[--success:#4ade80]",
      )}
    >
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-amber-200">
        <SparkleIcon aria-hidden className="size-3.5" />
        Suggested fix
      </div>
      {folded ? (
        <>
          <p className="font-semibold">{headline}</p>
          <div data-cad-fix-revision>
            <FixRevisionBlock {...folded} />
          </div>
          <details className="group/previous space-y-[10px]">
            <summary className="flex cursor-pointer list-none items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
              <CaretRightIcon
                aria-hidden
                className="size-3.5 shrink-0 transition-transform group-open/previous:rotate-90"
              />
              Steps and checks from the previous revision
            </summary>
            {fix.question ? <p className="font-medium text-foreground">{fix.question}</p> : null}
            {several ? choice : null}
            {body}
          </details>
        </>
      ) : (
        <>
          {fix.question ? <p className="font-medium text-foreground">{fix.question}</p> : null}
          {choice}
          {revision ? (
            <div data-cad-fix-revision>
              <FixRevisionBlock {...revision} />
            </div>
          ) : null}
          {body}
        </>
      )}
    </section>
  );
}

/** What the viewport holds for a previewed fix: its model on the way, drawn, or not loadable. */
export type CadFixPreviewState = "loading" | "shown" | "failed";

/**
 * What the viewport says while a fix is previewed on the model: that it's a preview and of which
 * fix, and a switch between the fix and the model as it is. Until the fix's model is drawn
 * (`state`), it says so instead and offers no switch, so it never claims a fix that isn't on screen.
 */
export function CadFixPreviewBanner(props: {
  /** The previewed option's title. */
  readonly title: string;
  readonly state: CadFixPreviewState;
  readonly showing: "fix" | "current";
  readonly onShow: (showing: "fix" | "current") => void;
  /** Ends the preview. The banner has its own control: the comment's can be scrolled or filtered away. */
  readonly onHide: () => void;
  /**
   * Whether the view hides or fades some parts. The fix's model has every part, so the banner
   * says the preview shows them all.
   */
  readonly everyPart?: boolean;
  /**
   * Whether the fix has faces or edges to select in Onshape, which the model as it is shows in
   * teal. The banner names the color there, and points to it from the fix.
   */
  readonly picks?: boolean;
}) {
  const drawn = props.state === "shown";
  const fix = drawn && props.showing === "fix";
  const picking = drawn && !fix && props.picks === true;
  return (
    <div className="flex max-w-full flex-col items-start gap-1.5 text-[12px] leading-4">
      <div
        className={cn(
          "flex max-w-full items-center gap-1.5 rounded-[8px] border bg-popover px-2 py-1.5 shadow-lg",
          fix ? "border-amber-200/60" : "border-border",
        )}
      >
        {/* Only the words are the live status; the Hide button beside them isn't. */}
        <span role="status" className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-[2px]",
              fix ? "bg-amber-200" : picking ? "bg-[#5eead4]" : "bg-muted-foreground",
            )}
          />
          {!drawn ? (
            <span className="text-foreground">
              {props.state === "loading"
                ? "Loading preview"
                : "Couldn't load this preview. Your CAD is shown as it is."}
            </span>
          ) : (
            <span
              className={cn("shrink-0 font-semibold", fix ? "text-amber-200" : "text-foreground")}
            >
              {fix ? "Preview" : "Your CAD as it is"}
            </span>
          )}
          {fix ? (
            <>
              <span className="min-w-0 truncate text-foreground">{props.title}</span>
              <span className="shrink-0 text-muted-foreground">Not in your CAD</span>
            </>
          ) : null}
          {picking ? (
            <span className="min-w-0 truncate text-muted-foreground">Teal: pick in Onshape</span>
          ) : null}
        </span>
        <button
          type="button"
          aria-label="Hide preview"
          onClick={props.onHide}
          className="-my-0.5 -me-1 ms-auto flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
        >
          <XIcon aria-hidden className="size-3.5" />
        </button>
      </div>
      {fix && props.everyPart ? (
        <p className="max-w-full rounded-[8px] border bg-popover px-2 py-1 text-muted-foreground shadow-lg">
          The preview shows every part, also the ones hidden or faded in your view.
        </p>
      ) : null}
      {drawn ? (
        <div
          role="group"
          aria-label="Compare with the fix"
          className="flex rounded-[8px] border bg-popover p-0.5 shadow-lg"
        >
          {(
            [
              ["current", "Current"],
              ["fix", "With fix"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={props.showing === value}
              onClick={() => props.onShow(value)}
              className={cn(
                "cursor-pointer rounded-[6px] px-2.5 py-1 transition-colors",
                props.showing === value
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
              {/* From the fix, a teal dot says the model as it is shows what to select, the teal
                  the banner names there. */}
              {fix && props.picks && value === "current" ? (
                <>
                  <span
                    aria-hidden
                    className="ms-1.5 inline-block size-1.5 rounded-full bg-[#5eead4] align-[1px]"
                  />
                  <span className="sr-only">, shows what to select in Onshape</span>
                </>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
