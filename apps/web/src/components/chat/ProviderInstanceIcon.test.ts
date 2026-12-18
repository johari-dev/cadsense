import { describe, expect, it } from "vite-plus/test";

import { providerInstanceInitials } from "./ProviderInstanceIcon";

describe("providerInstanceInitials", () => {
  it("uses the first letter of the first two words", () => {
    expect(providerInstanceInitials("codex_personal")).toBe("CP");
    expect(providerInstanceInitials("Work claude-account")).toBe("WC");
  });

  it("uses the first two letters of a single word", () => {
    expect(providerInstanceInitials("codex")).toBe("CO");
    expect(providerInstanceInitials("x")).toBe("X");
  });

  it("returns nothing for a label with no words", () => {
    expect(providerInstanceInitials("")).toBe("");
    expect(providerInstanceInitials(" -_ ")).toBe("");
  });

  it("keeps a word's leading emoji whole instead of half of its surrogate pair", () => {
    expect(providerInstanceInitials("🚀 Rocket")).toBe("🚀R");
    expect(providerInstanceInitials("Work 🏢")).toBe("W🏢");
  });
});
