import { describe, expect, it } from "vitest";
import { readSearchSettings } from "./settings.js";

const OPENAI = {
  MB_SEARCH_PROVIDER: "openai",
  MB_SEARCH_MODEL: "text-embedding-3-large",
};

describe("readSearchSettings", () => {
  it("reads the provider, the model and that provider's key", () => {
    const keys = { OPENAI_API_KEY: "k1", GEMINI_API_KEY: "k2" };
    expect(readSearchSettings({ ...OPENAI, ...keys })).toEqual({
      provider: "openai",
      model: "text-embedding-3-large",
      apiKey: "k1",
    });
    expect(
      readSearchSettings({
        MB_SEARCH_PROVIDER: "gemini",
        MB_SEARCH_MODEL: "gemini-embedding-2",
        ...keys,
      }),
    ).toEqual({
      provider: "gemini",
      model: "gemini-embedding-2",
      apiKey: "k2",
    });
  });

  it("answers null, so search runs on words alone, when the key or the provider is missing", () => {
    expect(readSearchSettings(OPENAI)).toBeNull();
    expect(readSearchSettings({ ...OPENAI, OPENAI_API_KEY: "" })).toBeNull();
    expect(readSearchSettings({ ...OPENAI, GEMINI_API_KEY: "k2" })).toBeNull();
    expect(readSearchSettings({ OPENAI_API_KEY: "k1" })).toBeNull();
  });

  it("names the variable when the provider or the model cannot be used", () => {
    const key = { OPENAI_API_KEY: "k1" };
    expect(() =>
      readSearchSettings({ ...OPENAI, ...key, MB_SEARCH_PROVIDER: "cohere" }),
    ).toThrow(/MB_SEARCH_PROVIDER.*openai or gemini/);
    expect(() =>
      readSearchSettings({ MB_SEARCH_PROVIDER: "openai", ...key }),
    ).toThrow(/MB_SEARCH_MODEL/);
    expect(() =>
      readSearchSettings({ ...OPENAI, ...key, MB_SEARCH_MODEL: "unpriced" }),
    ).toThrow(/MB_SEARCH_MODEL.*price/);
  });

  it("refuses an unpriced model or an unknown provider even with no key, so a typo fails at start", () => {
    expect(() =>
      readSearchSettings({ ...OPENAI, MB_SEARCH_MODEL: "unpriced" }),
    ).toThrow(/MB_SEARCH_MODEL/);
    expect(() => readSearchSettings({ MB_SEARCH_PROVIDER: "openai" })).toThrow(
      /MB_SEARCH_MODEL/,
    );
    expect(() =>
      readSearchSettings({ ...OPENAI, MB_SEARCH_PROVIDER: "cohere" }),
    ).toThrow(/MB_SEARCH_PROVIDER/);
  });

  it("leaves the key out of a refusal", () => {
    const environment = {
      ...OPENAI,
      MB_SEARCH_MODEL: "unpriced",
      OPENAI_API_KEY: "SECRETVALUE",
    };
    expect(() => readSearchSettings(environment)).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("SECRETVALUE") as unknown,
      }) as Error,
    );
  });
});
