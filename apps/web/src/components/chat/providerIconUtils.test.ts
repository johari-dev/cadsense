import { describe, expect, it } from "vite-plus/test";

import {
  getDisplayModelName,
  getTriggerDisplayModelLabel,
  getTriggerDisplayModelName,
} from "./providerIconUtils";

describe("getDisplayModelName", () => {
  it("drops a leading sub-provider however it is separated from the model", () => {
    for (const name of ["OpenAI GPT-5", "openai: GPT-5", "OpenAI/GPT-5", "OpenAI - GPT-5"]) {
      expect(getDisplayModelName({ slug: "gpt-5", name, subProvider: "OpenAI" })).toBe("GPT-5");
    }
  });

  it("keeps a name that only shares a prefix with the sub-provider", () => {
    expect(
      getDisplayModelName({ slug: "openaix", name: "OpenAIX Large", subProvider: "OpenAI" }),
    ).toBe("OpenAIX Large");
  });

  it("keeps the name when it is only the sub-provider", () => {
    expect(getDisplayModelName({ slug: "openai", name: "OpenAI", subProvider: "OpenAI" })).toBe(
      "OpenAI",
    );
    expect(getDisplayModelName({ slug: "openai", name: "OpenAI: ", subProvider: "OpenAI" })).toBe(
      "OpenAI: ",
    );
  });

  it("treats regex characters in the sub-provider as plain text", () => {
    expect(
      getDisplayModelName({ slug: "m", name: "A.I (beta) Large", subProvider: "A.I (beta)" }),
    ).toBe("Large");
    expect(getDisplayModelName({ slug: "m", name: "AxI Large", subProvider: "A.I" })).toBe(
      "AxI Large",
    );
  });

  it("uses the short name only when asked and present", () => {
    const model = { slug: "opus", name: "Claude Opus 5.5", shortName: "Opus 5.5" };
    expect(getDisplayModelName(model)).toBe("Claude Opus 5.5");
    expect(getDisplayModelName(model, { preferShortName: true })).toBe("Opus 5.5");
    expect(
      getDisplayModelName({ slug: "opus", name: "Claude Opus 5.5" }, { preferShortName: true }),
    ).toBe("Claude Opus 5.5");
  });

  it("ignores a blank sub-provider", () => {
    expect(getDisplayModelName({ slug: "m", name: "GPT-5", subProvider: "  " })).toBe("GPT-5");
  });
});

describe("getTriggerDisplayModelName", () => {
  it("drops the family the provider icon already names", () => {
    expect(getTriggerDisplayModelName({ slug: "opus", name: "Claude Opus 5.5" })).toBe("Opus 5.5");
    expect(getTriggerDisplayModelName({ slug: "sol", name: "GPT-6.1 Sol" })).toBe("6.1 Sol");
    expect(getTriggerDisplayModelName({ slug: "sol", name: "gpt 6.1" })).toBe("6.1");
  });

  it("keeps a name that is only the family, or only starts like one", () => {
    expect(getTriggerDisplayModelName({ slug: "claude", name: "Claude" })).toBe("Claude");
    expect(getTriggerDisplayModelName({ slug: "gptx", name: "GPTX Large" })).toBe("GPTX Large");
    expect(getTriggerDisplayModelName({ slug: "claudette", name: "Claudette 2" })).toBe(
      "Claudette 2",
    );
  });

  it("strips the sub-provider before the family", () => {
    expect(
      getTriggerDisplayModelName({
        slug: "opus",
        name: "Anthropic: Claude Opus 5.5",
        subProvider: "Anthropic",
      }),
    ).toBe("Opus 5.5");
  });
});

describe("getTriggerDisplayModelLabel", () => {
  it("keeps the full name for the tooltip, where the icon is not repeated", () => {
    expect(
      getTriggerDisplayModelLabel({
        slug: "opus",
        name: "Claude Opus 5.5",
        shortName: "Opus 5.5",
      }),
    ).toBe("Claude Opus 5.5");
  });
});
