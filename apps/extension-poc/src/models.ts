/**
 * PROTOTYPE. The Claude models the composer offers, and how a pick becomes Claude Code flags. Both
 * come from the desktop app's model manifest, `apps/server/src/provider/model-manifest.json`, so
 * the extension lists the same models, options and defaults as the desktop app's picker.
 *
 * The pages use the list and labels. The host uses `claudeRun`, which accepts only models and
 * option values that the manifest lists.
 */
import * as Schema from "effect/Schema";

import manifestJson from "../../server/src/provider/model-manifest.json" with { type: "json" };
import type { ModelChoice } from "./protocol.ts";

const SelectOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  isDefault: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
});
const Descriptor = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    type: Schema.Literal("select"),
    options: Schema.Array(SelectOption),
    promptInjectedValues: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ id: Schema.String, label: Schema.String, type: Schema.Literal("boolean") }),
]);
export type Descriptor = typeof Descriptor.Type;
const Manifest = Schema.Struct({
  providers: Schema.Struct({
    claudeAgent: Schema.Struct({
      defaults: Schema.Struct({ chat: Schema.String }),
      profiles: Schema.Record(
        Schema.String,
        Schema.Struct({
          capabilities: Schema.Struct({ optionDescriptors: Schema.Array(Descriptor) }),
          adapter: Schema.optionalKey(
            Schema.Struct({
              claudeCode: Schema.optionalKey(
                Schema.Struct({
                  effortMap: Schema.optionalKey(
                    Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
                  ),
                  modelSuffixes: Schema.optionalKey(
                    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
      models: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          name: Schema.String,
          status: Schema.String,
          profile: Schema.String,
        }),
      ),
    }),
  }),
});
const claude = Schema.decodeUnknownSync(Manifest)(manifestJson).providers.claudeAgent;

/**
 * Ultracode adds multi-agent orchestration, which needs tools the host turns off. Without them it
 * is Extra High effort under another name, so the extension does not offer it.
 */
const UNSUPPORTED_OPTIONS = new Set(["ultracode"]);

export interface ClaudeModel {
  readonly slug: string;
  /** "Claude Opus 5.5", as the picker's rows show it. */
  readonly name: string;
  /** "Opus 5.5", as the trigger shows it beside the Claude mark. */
  readonly shortName: string;
  /** Older models, which the picker folds under "More models". */
  readonly legacy: boolean;
  readonly descriptors: ReadonlyArray<Descriptor>;
  readonly effortMap: Readonly<Record<string, string | null>>;
  readonly modelSuffixes: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Every Claude model, in the manifest's order. */
export const CLAUDE_MODELS: ReadonlyArray<ClaudeModel> = claude.models.flatMap((model) => {
  const profile = claude.profiles[model.profile];
  if (!profile) return [];
  return [
    {
      slug: model.slug,
      name: model.name,
      shortName: model.name.replace(/^claude\s+/i, ""),
      legacy: model.status !== "current",
      descriptors: profile.capabilities.optionDescriptors.map((descriptor) =>
        descriptor.type === "select"
          ? {
              ...descriptor,
              options: descriptor.options.filter((option) => !UNSUPPORTED_OPTIONS.has(option.id)),
            }
          : descriptor,
      ),
      effortMap: profile.adapter?.claudeCode?.effortMap ?? {},
      modelSuffixes: profile.adapter?.claudeCode?.modelSuffixes ?? {},
    },
  ];
});

export const findModel = (slug: string) => CLAUDE_MODELS.find((model) => model.slug === slug);

/** The value an option has in `choice`, or its default when unset or no longer offered. */
export function optionValue(model: ClaudeModel, descriptor: Descriptor, choice: ModelChoice) {
  const value = choice.options[descriptor.id];
  if (descriptor.type === "boolean") return value === true;
  return descriptor.options.some((option) => option.id === value)
    ? (value as string)
    : (descriptor.options.find((option) => option.isDefault)?.id ?? descriptor.options[0]?.id);
}

/** The desktop app's default chat model, with every option at its default. */
export const DEFAULT_CHOICE: ModelChoice = { slug: claude.defaults.chat, options: {} };

/** What the trigger shows: "Opus 5.5" and the effort, "Medium", and whether fast mode is on. */
export function triggerLabel(choice: ModelChoice) {
  const model = findModel(choice.slug) ?? findModel(DEFAULT_CHOICE.slug);
  if (!model) return { name: choice.slug, full: choice.slug, trait: null, fast: false };
  const effort = model.descriptors.find((descriptor) => descriptor.id === "effort");
  const effortId = effort ? optionValue(model, effort, choice) : undefined;
  const trait =
    effort?.type === "select"
      ? (effort.options.find((option) => option.id === effortId)?.label ?? null)
      : null;
  const fastMode = model.descriptors.find((descriptor) => descriptor.id === "fastMode");
  return {
    name: model.shortName,
    full: model.name,
    trait,
    fast: fastMode !== undefined && optionValue(model, fastMode, choice) === true,
  };
}

/**
 * The Claude Code flags for a pick, and text to put before the prompt. Null for a model the
 * manifest does not list. Mirrors the desktop app's Claude adapter: the context window picks a
 * model suffix, effort goes through the profile's effort map, a prompt-injected effort such as
 * Ultrathink becomes a prompt prefix, and fast mode and thinking become settings.
 */
export function claudeRun(choice: ModelChoice) {
  const model = findModel(choice.slug);
  if (!model) return null;
  let slug = model.slug;
  let effort: string | null = null;
  let promptPrefix = "";
  const settings: Record<string, boolean> = {};
  for (const descriptor of model.descriptors) {
    const value = optionValue(model, descriptor, choice);
    if (descriptor.type === "boolean") {
      if (descriptor.id === "fastMode" && value === true) settings.fastMode = true;
      if (descriptor.id === "thinking" && choice.options.thinking !== undefined)
        settings.alwaysThinkingEnabled = value === true;
      continue;
    }
    if (typeof value !== "string") continue;
    slug += model.modelSuffixes[descriptor.id]?.[value] ?? "";
    if (descriptor.id !== "effort") continue;
    if (descriptor.promptInjectedValues?.includes(value)) promptPrefix = "Ultrathink: ";
    else effort = value in model.effortMap ? (model.effortMap[value] ?? null) : value;
  }
  return {
    args: [
      "--model",
      slug,
      ...(effort ? ["--effort", effort] : []),
      ...(Object.keys(settings).length > 0 ? ["--settings", JSON.stringify(settings)] : []),
    ],
    promptPrefix,
  };
}
