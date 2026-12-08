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

const UNITS: Readonly<Record<string, string>> = {
  millimeter: "mm",
  meter: "m",
  centimeter: "cm",
  inch: "in",
  foot: "ft",
  degree: "deg",
  radian: "rad",
};
/** A quantity as a person types it: `7.7 * millimeter` as `7.7 mm`. Null for anything else. */
const quantityOf = (expression: string): string | null => {
  const quantity = /^(-?[\d.]+)\s*\*\s*([a-z]+)$/.exec(expression.trim());
  return quantity ? `${quantity[1]} ${UNITS[quantity[2]!] ?? quantity[2]}` : null;
};
/** `translationDistance` as words: "translation distance". */
const words = (id: string) => id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();

/**
 * One input as Onshape's dialog would read: `7.7 * millimeter` as `translation distance 7.7 mm`,
 * an enum by its member, a set flag by its name. Queries (what the input picks) and unset flags
 * say nothing a person can type, so they're left out; the comment's marker shows the spot.
 */
function describeInput(id: string, expression: string): string | null {
  const value = expression.trim();
  if (/\bq[A-Z]\w*\(|makeId\(/.test(value) || value === "false") return null;
  if (value === "true") return words(id);
  const enumMember = /^[A-Z]\w*\.([A-Z0-9_]+)$/.exec(value);
  if (enumMember) return enumMember[1]!.toLowerCase().replaceAll("_", " ");
  return `${words(id)} ${quantityOf(value) ?? value}`;
}

/**
 * The label on a previewed change: the lengths and angles its last step sets (`7.7 mm`), which is
 * the number the person will type in Onshape. Null for a custom script, whose inputs aren't
 * Onshape's, and for a step that sets none.
 */
export function fixChangeLabel(option: CadCommentFixOption): string | null {
  const step = option.steps.at(-1);
  if (step?.kind !== "native") return null;
  const quantities = Object.values(step.parameters).flatMap((expression) => {
    const quantity = quantityOf(expression);
    return quantity === null ? [] : [quantity];
  });
  return quantities.length ? quantities.join(", ") : null;
}

/** A step as the instruction a person follows in Onshape: the feature, then its inputs. */
export function describeFixStep(step: CadCommentFixStep): string {
  if (step.kind === "custom") return `${step.typeName}: custom feature from ${step.path}`;
  const inputs = Object.entries(step.parameters).flatMap(([id, expression]) => {
    const described = describeInput(id, expression);
    return described === null ? [] : [described];
  });
  return inputs.length ? `${step.typeName}: ${inputs.join(", ")}` : step.typeName;
}

const LETTERS = "ABC";

/**
 * A finding's suggested fix inside its open comment: the question when the agent offered several
 * options, the options to pick from, and for the one shown its Onshape steps and the checks the
 * server read before and after it. Preview draws that option on the model; the card owns which
 * option is shown and whether it's previewed.
 */
export function CadCommentFix(props: {
  readonly fix: CadCommentFixValue;
  /** The option shown. */
  readonly selected: number;
  readonly onSelect: (index: number) => void;
  /** Whether the shown option lines up with the model on screen; see `fixLinesUpWith`. */
  readonly previewable: boolean;
  readonly previewing: boolean;
  readonly onPreview: (on: boolean) => void;
}) {
  const { fix, selected } = props;
  const option = fix.options[selected] ?? fix.options[0]!;
  const several = fix.options.length > 1;
  return (
    <section
      aria-label="Suggested fix"
      className="space-y-[10px] rounded-[8px] border border-border bg-background/60 p-[10px] text-[13px] leading-[19px]"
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
      <ol aria-label="Steps in Onshape" className="space-y-0.5 text-secondary-label">
        {option.steps.map((step, index) => (
          // Steps are a fixed list from the stored fix; their text and order identify them.
          <li key={`${describeFixStep(step)}:${step.typeName}`} className="flex gap-1.5">
            <span className="text-muted-foreground tabular-nums">{index + 1}.</span>
            <span className="min-w-0">{describeFixStep(step)}</span>
          </li>
        ))}
      </ol>
      <ul aria-label="Checks" className="space-y-0.5 text-[12px]">
        {option.checks.map((check) => (
          <li key={check.label} className="flex items-start gap-1.5">
            {check.passed ? (
              <CheckIcon aria-label="Passed" className="mt-0.5 size-3.5 shrink-0 text-success" />
            ) : (
              <XIcon aria-label="Failed" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            )}
            <span className="min-w-0 flex-1 text-secondary-label">
              {check.label}
              {check.failure ? (
                <span className="block text-muted-foreground">{check.failure}</span>
              ) : null}
            </span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {check.before ?? "none"} → {check.after ?? "none"}
            </span>
          </li>
        ))}
      </ul>
      <p className="flex items-start gap-1.5 text-[11.5px] leading-4 text-muted-foreground">
        <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        Checked on this computer, not in Onshape. Add the steps in Onshape and confirm the result
        there.
      </p>
      {props.previewable ? (
        <Button
          size="compact"
          variant="outline"
          aria-pressed={props.previewing}
          onClick={() => props.onPreview(!props.previewing)}
          className={cn(
            "gap-1.5 [&_svg]:mx-0",
            props.previewing && "border-amber-200/60 text-foreground",
          )}
        >
          {props.previewing ? <EyeSlashIcon /> : <EyeIcon />}
          {props.previewing ? "Hide preview" : "Preview on model"}
        </Button>
      ) : (
        <p className="text-[11.5px] leading-4 text-muted-foreground">
          Preview isn't available here. It needs the fix to have run on the exact file this model
          was imported from.
        </p>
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
}) {
  const drawn = props.state === "shown";
  const fix = drawn && props.showing === "fix";
  return (
    <div className="flex max-w-full flex-col items-start gap-1.5 text-[12px] leading-4">
      <div
        role="status"
        className={cn(
          "flex max-w-full items-center gap-1.5 rounded-[8px] border bg-popover px-2 py-1.5 shadow-lg",
          fix ? "border-amber-200/60" : "border-border",
        )}
      >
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
      </div>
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
