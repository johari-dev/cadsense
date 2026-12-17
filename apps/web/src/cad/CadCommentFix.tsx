import type {
  CadComment,
  CadCommentFixOption,
  CadCommentFixStep,
  CadSnapshotManifest,
} from "@cadsense/contracts";
import { CheckIcon, EyeIcon, EyeSlashIcon, InfoIcon, SparkleIcon, XIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";

type CadCommentFixValue = NonNullable<CadComment["fix"]>;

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
 * set, in the dialog's own words (`step.inputs`), one field a row with its value beside it.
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
              <dt className="text-muted-foreground">{input.label}</dt>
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

/**
 * A finding's suggested fix inside its open comment: the question when the agent offered several
 * options, the options to pick from, and for the one shown the Preview control, its Onshape steps
 * and the checks the server read before and after it. Preview draws that option on the model; the
 * card owns which option is shown and whether it's previewed.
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
}) {
  const { fix, selected } = props;
  const blocked = props.previewBlocked ?? null;
  const option = fix.options[selected] ?? fix.options[0]!;
  const several = fix.options.length > 1;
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
      {fix.question ? <p className="font-medium text-foreground">{fix.question}</p> : null}
      {several ? (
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
                <span className="block font-medium">{candidate.title}</span>
                {candidate.tradeoff ? (
                  <span className="block text-[12px] text-muted-foreground">
                    {candidate.tradeoff}
                  </span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <p className="font-semibold">{option.title}</p>
      )}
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
}) {
  const drawn = props.state === "shown";
  const fix = drawn && props.showing === "fix";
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
              fix ? "bg-amber-200" : "bg-muted-foreground",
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
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
