import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@cadsense/contracts";

import { hasValidClaudeManifestAdapters } from "./ClaudeModelManifest.ts";
import type { ModelManifestData } from "./ModelManifest.ts";
import {
  formatClaudeVersionUpgradeMessage,
  markDefaultClaudeModel,
  normalizeClaudeCatalogEffort,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogEffort,
  resolveClaudeModelCatalog,
  resolveClaudeModelsForVersion,
  resolveClaudeModelSlug,
} from "./ClaudeModelCatalog.ts";

const manifest = (): ModelManifestData => ({
  version: 1,
  currentModels: {},
  providers: {
    claudeAgent: {
      profiles: {
        synthetic: {
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Reasoning",
                type: "select",
                options: [{ id: "extreme", label: "Extreme", isDefault: true }],
              },
              {
                id: "contextWindow",
                label: "Context Window",
                type: "select",
                options: [{ id: "large", label: "Large", isDefault: true }],
              },
            ],
          },
          adapter: {
            claudeCode: {
              effortMap: { extreme: "high" },
              modelSuffixes: { contextWindow: { large: "[large]" } },
            },
          },
        },
      },
      models: [
        {
          slug: "claude-synthetic-next",
          name: "Claude Synthetic Next",
          aliases: ["synthetic"],
          status: "current",
          profile: "synthetic",
          adapter: { claudeCode: { minVersion: "3.2.0" } },
        },
      ],
    },
  },
});

describe("Claude model catalog", () => {
  it("filters models at runtime-version boundaries and derives the upgrade message", () => {
    const catalog = resolveClaudeModelCatalog(manifest());
    assert.deepStrictEqual(resolveClaudeModelsForVersion(catalog, "3.1.9"), []);
    assert.deepStrictEqual(
      resolveClaudeModelsForVersion(catalog, "3.2.0").map((model) => model.slug),
      ["claude-synthetic-next"],
    );
    assert.strictEqual(
      formatClaudeVersionUpgradeMessage(catalog, "3.1.9"),
      "Claude Code v3.1.9 is too old for Claude Synthetic Next. Upgrade to v3.2.0 or newer to access it.",
    );
  });

  // Ways the default can go wrong: an old CLI drops the newest Sonnet and leaves no default, so the
  // web picks the first model listed (Fable); a new Sonnet release needs a Cadsense edit; two
  // models end up marked; a list without Sonnet loses the manifest's default; the picker and the
  // adapter disagree on the starting effort.
  it("defaults to the newest Sonnet the installed Claude Code can run, at Medium effort", () => {
    const profile = {
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      },
    };
    const entry = (slug: string, minVersion?: string) => ({
      slug,
      name: slug,
      status: "current" as const,
      profile: "standard",
      ...(minVersion ? { adapter: { claudeCode: { minVersion } } } : {}),
    });
    const catalog = resolveClaudeModelCatalog({
      version: 1,
      currentModels: {},
      providers: {
        claudeAgent: {
          defaults: { chat: "claude-fable-8" },
          profiles: { standard: profile },
          models: [
            entry("claude-fable-8"),
            entry("claude-sonnet-9", "3.2.0"),
            entry("claude-sonnet-8"),
          ],
        },
      },
    });
    const defaultsFor = (version: string) =>
      markDefaultClaudeModel(resolveClaudeModelsForVersion(catalog, version)).flatMap((model) =>
        model.isDefault ? [model.slug] : [],
      );
    assert.deepStrictEqual(defaultsFor("3.2.0"), ["claude-sonnet-9"]);
    assert.deepStrictEqual(defaultsFor("3.1.9"), ["claude-sonnet-8"]);
    const withoutSonnet = resolveClaudeModelsForVersion(catalog, "3.2.0").filter(
      (model) => !model.slug.includes("sonnet"),
    );
    assert.deepStrictEqual(markDefaultClaudeModel(withoutSonnet), withoutSonnet);
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "claude-sonnet-9", null), "medium");
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "claude-sonnet-8", null), "medium");
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "claude-fable-8", null), "high");
  });

  it("resolves aliases and declarative adapter mappings", () => {
    const base = manifest();
    const input: ModelManifestData = {
      ...base,
      providers: {
        ...base.providers,
        claudeAgent: {
          ...base.providers!.claudeAgent!,
          models: [
            {
              slug: "claude-synthetic-collision",
              name: "Claude Synthetic Collision",
              aliases: ["claude-synthetic-next"],
              status: "current",
            },
            ...base.providers!.claudeAgent!.models,
          ],
        },
      },
    };
    const catalog = resolveClaudeModelCatalog(input);
    assert.strictEqual(resolveClaudeModelSlug(catalog, "synthetic"), "claude-synthetic-next");
    assert.strictEqual(
      resolveClaudeModelSlug(catalog, "claude-synthetic-next"),
      "claude-synthetic-next",
    );
    assert.strictEqual(normalizeClaudeCatalogEffort(catalog, "extreme", "synthetic"), "high");
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "synthetic",
      }),
      "claude-synthetic-next[large]",
    );
  });

  it("rejects malformed adapter mappings", () => {
    const base = manifest();
    const malformed: ModelManifestData = {
      ...base,
      providers: {
        ...base.providers,
        claudeAgent: {
          ...base.providers!.claudeAgent!,
          profiles: {
            ...base.providers!.claudeAgent!.profiles,
            synthetic: {
              ...base.providers!.claudeAgent!.profiles.synthetic!,
              adapter: { claudeCode: { effortMap: { extreme: 123 } } },
            },
          },
        },
      },
    };
    assert.isFalse(hasValidClaudeManifestAdapters(malformed));
  });
});
