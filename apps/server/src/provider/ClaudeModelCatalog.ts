import {
  type ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProviderModel,
} from "@cadsense/contracts";
import * as Option from "effect/Option";
import {
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  normalizeCustomModelSlug,
} from "@cadsense/shared/model";
import { compareSemverVersions } from "@cadsense/shared/semver";

import {
  type ClaudeCodeCompatibility,
  type ClaudeCodeProfile,
  decodeClaudeModelAdapter,
  decodeClaudeProfileAdapter,
} from "./ClaudeModelManifest.ts";
import {
  BUNDLED_MODEL_MANIFEST,
  type ModelManifestData,
  resolveProviderCatalog,
} from "./ModelManifest.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const EMPTY_CAPABILITIES: ModelCapabilities = { optionDescriptors: [] };

export interface ClaudeCatalogModel {
  readonly model: ServerProviderModel;
  readonly runtime: ClaudeCodeProfile;
  readonly compatibility: ClaudeCodeCompatibility;
}

export interface ClaudeModelCatalog {
  readonly models: ReadonlyArray<ClaudeCatalogModel>;
}

// Cadsense's default Claude model is the newest Sonnet, whatever default the manifest names.
const isSonnet = (model: ServerProviderModel) => model.slug.includes("sonnet");
const SONNET_DEFAULT_EFFORT = "medium";

/** `model` starting at Medium effort, if it offers that. */
function withSonnetDefaultEffort(model: ServerProviderModel): ServerProviderModel {
  if (!model.capabilities?.optionDescriptors) return model;
  return {
    ...model,
    capabilities: {
      ...model.capabilities,
      optionDescriptors: model.capabilities.optionDescriptors.map((descriptor) =>
        descriptor.id === "effort" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === SONNET_DEFAULT_EFFORT)
          ? {
              ...descriptor,
              options: descriptor.options.map(({ isDefault: _isDefault, ...option }) =>
                option.id === SONNET_DEFAULT_EFFORT ? { ...option, isDefault: true } : option,
              ),
            }
          : descriptor,
      ),
    },
  };
}

/**
 * Marks the first Sonnet as the only default. The manifest lists each family newest first, so a
 * new Sonnet becomes the default with no edit here. Call it on the models the installed CLI or
 * gateway can run: a default marked earlier can be filtered out, and the web then falls back to the
 * first model listed. Without a Sonnet, the manifest's default stands.
 */
export function markDefaultClaudeModel(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const newestSonnet = models.find(isSonnet);
  if (!newestSonnet) return models;
  return models.map((model) => {
    const { isDefault: _isDefault, ...rest } = model;
    return model === newestSonnet ? { ...rest, isDefault: true } : rest;
  });
}

function tryResolveClaudeModelCatalog(manifest: ModelManifestData): ClaudeModelCatalog | null {
  const resolved = resolveProviderCatalog(manifest, CLAUDE);
  if (!resolved) return null;

  const models: Array<ClaudeCatalogModel> = [];
  for (const entry of resolved.models) {
    const profile = decodeClaudeProfileAdapter(entry.profileAdapter ?? {});
    const adapter = decodeClaudeModelAdapter(entry.adapter ?? {});
    if (Option.isNone(profile) || Option.isNone(adapter)) return null;
    models.push({
      model: isSonnet(entry.model) ? withSonnetDefaultEffort(entry.model) : entry.model,
      runtime: profile.value.claudeCode ?? {},
      compatibility: adapter.value.claudeCode ?? {},
    });
  }

  return {
    models,
  };
}

export function resolveClaudeModelCatalog(manifest: ModelManifestData): ClaudeModelCatalog {
  return (
    tryResolveClaudeModelCatalog(manifest) ??
    tryResolveClaudeModelCatalog(BUNDLED_MODEL_MANIFEST) ?? {
      models: [],
    }
  );
}

export const BUNDLED_CLAUDE_MODEL_CATALOG = resolveClaudeModelCatalog(BUNDLED_MODEL_MANIFEST);

/** Keeps custom model aliases opaque while preserving canonical built-in models and capabilities. */
export function scopeClaudeModelCatalog(
  catalog: ClaudeModelCatalog,
  customModels: ReadonlyArray<string>,
): ClaudeModelCatalog {
  const customAliases = new Set(
    customModels.flatMap((model) => {
      const slug = normalizeCustomModelSlug(model);
      return slug ? [slug.toLowerCase()] : [];
    }),
  );
  if (customAliases.size === 0) return catalog;

  return {
    models: catalog.models.map((entry) => {
      if (!entry.model.aliases?.some((alias) => customAliases.has(alias.toLowerCase()))) {
        return entry;
      }
      return {
        ...entry,
        model: {
          ...entry.model,
          aliases: entry.model.aliases.filter((alias) => !customAliases.has(alias.toLowerCase())),
        },
      };
    }),
  };
}

/**
 * The catalog as a gateway names its models. A catalog model the gateway
 * lists only under one of its aliases takes that id as its slug: a proxy in
 * front of Anthropic lists `claude-haiku-4-5-20251001` and may reject
 * `claude-haiku-4-5`. The picker then lists the id the gateway serves, with
 * the model's name and options, and requests send that id. The catalog's own
 * slug joins the aliases, so settings and threads that name it still resolve.
 */
export function adoptGatewayModelIds(
  catalog: ClaudeModelCatalog,
  gatewayModelIds: ReadonlyArray<string>,
): ClaudeModelCatalog {
  if (gatewayModelIds.length === 0) return catalog;
  const listed = new Set(gatewayModelIds);
  return {
    models: catalog.models.map((entry) => {
      const { slug, aliases = [] } = entry.model;
      if (listed.has(slug)) return entry;
      const gatewayId = gatewayModelIds.find((id) =>
        aliases.some((alias) => alias.toLowerCase() === id.toLowerCase()),
      );
      if (gatewayId === undefined) return entry;
      return {
        ...entry,
        model: {
          ...entry.model,
          slug: gatewayId,
          aliases: [slug, ...aliases],
        },
      };
    }),
  };
}

export function resolveClaudeCatalogModel(
  catalog: ClaudeModelCatalog,
  slugOrAlias: string | null | undefined,
): ClaudeCatalogModel | undefined {
  const value = slugOrAlias?.trim();
  if (!value) return undefined;
  return (
    catalog.models.find((entry) => entry.model.slug === value) ??
    catalog.models.find((entry) =>
      entry.model.aliases?.some((alias) => alias.toLowerCase() === value.toLowerCase()),
    )
  );
}

export function resolveClaudeModelSlug(catalog: ClaudeModelCatalog, slugOrAlias: string): string {
  return resolveClaudeCatalogModel(catalog, slugOrAlias)?.model.slug ?? slugOrAlias;
}

export function getClaudeCatalogModelCapabilities(
  catalog: ClaudeModelCatalog,
  slugOrAlias: string | null | undefined,
): ModelCapabilities {
  return resolveClaudeCatalogModel(catalog, slugOrAlias)?.model.capabilities ?? EMPTY_CAPABILITIES;
}

function isVersionSupported(
  compatibility: ClaudeCodeCompatibility,
  version: string | null | undefined,
): boolean {
  if (!compatibility.minVersion && !compatibility.maxVersionExclusive) return true;
  if (!version) return false;
  if (compatibility.minVersion && compareSemverVersions(version, compatibility.minVersion) < 0) {
    return false;
  }
  return !(
    compatibility.maxVersionExclusive &&
    compareSemverVersions(version, compatibility.maxVersionExclusive) >= 0
  );
}

export function resolveClaudeModelsForVersion(
  catalog: ClaudeModelCatalog,
  version: string | null | undefined,
): ReadonlyArray<ClaudeCatalogModel["model"]> {
  return catalog.models
    .filter((entry) => isVersionSupported(entry.compatibility, version))
    .map((entry) => entry.model);
}

export function formatClaudeVersionUpgradeMessage(
  catalog: ClaudeModelCatalog,
  version: string | null,
): string | undefined {
  const unavailable = catalog.models
    .filter(
      (entry) =>
        entry.compatibility.minVersion &&
        (!version || compareSemverVersions(version, entry.compatibility.minVersion) < 0),
    )
    .toSorted((left, right) =>
      compareSemverVersions(left.compatibility.minVersion!, right.compatibility.minVersion!),
    )[0];
  if (!unavailable?.compatibility.minVersion) return undefined;
  const versionLabel = version ? `v${version}` : "the installed version";
  return `Claude Code ${versionLabel} is too old for ${unavailable.model.name}. Upgrade to v${unavailable.compatibility.minVersion} or newer to access it.`;
}

export function resolveClaudeCatalogEffort(
  catalog: ClaudeModelCatalog,
  model: string | null | undefined,
  raw: string | null | undefined,
): string | undefined {
  const caps = getClaudeCatalogModelCapabilities(catalog, model);
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "effort", value: raw }] } : {}),
  });
  const descriptor = descriptors.find((candidate) => candidate.id === "effort");
  const value = getProviderOptionCurrentValue(descriptor);
  return typeof value === "string" ? value : undefined;
}

export function normalizeClaudeCatalogEffort(
  catalog: ClaudeModelCatalog,
  effort: string | null | undefined,
  model: string | null | undefined,
): string | undefined {
  if (!effort) return undefined;
  const effortMap = resolveClaudeCatalogModel(catalog, model)?.runtime.effortMap;
  if (!effortMap || !Object.prototype.hasOwnProperty.call(effortMap, effort)) return effort;
  return effortMap[effort] ?? undefined;
}

export function isClaudeCatalogUltracodeEffort(effort: string | null | undefined): boolean {
  return effort === "ultracode";
}

export function resolveClaudeCatalogContextWindow(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection | undefined,
): string | undefined {
  const caps = getClaudeCatalogModelCapabilities(catalog, modelSelection?.model);
  const raw = getModelSelectionStringOptionValue(modelSelection, "contextWindow");
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "contextWindow", value: raw }] } : {}),
  });
  const descriptor = descriptors.find((candidate) => candidate.id === "contextWindow");
  const value = getProviderOptionCurrentValue(descriptor);
  return typeof value === "string" ? value : undefined;
}

export function resolveClaudeCatalogApiModelId(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection,
): string {
  const entry = resolveClaudeCatalogModel(catalog, modelSelection.model);
  const slug = entry?.model.slug ?? modelSelection.model;
  const descriptors = getProviderOptionDescriptors({
    caps: entry?.model.capabilities ?? EMPTY_CAPABILITIES,
    selections: modelSelection.options,
  });
  for (const [optionId, suffixes] of Object.entries(entry?.runtime.modelSuffixes ?? {})) {
    const value = getProviderOptionCurrentValue(
      descriptors.find((descriptor) => descriptor.id === optionId),
    );
    if (typeof value === "string" && suffixes[value]) return `${slug}${suffixes[value]}`;
  }
  return slug;
}

export function resolveClaudeCatalogContextWindowTokens(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection | undefined,
): number | undefined {
  const entry = resolveClaudeCatalogModel(catalog, modelSelection?.model);
  if (!entry) return undefined;
  if (entry.runtime.fixedContextWindowTokens) return entry.runtime.fixedContextWindowTokens;
  const contextWindow = resolveClaudeCatalogContextWindow(catalog, modelSelection);
  return contextWindow ? entry.runtime.contextWindowTokens?.[contextWindow] : undefined;
}
