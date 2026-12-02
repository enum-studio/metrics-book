import { describe, expect, it } from "vitest";
import { storeTheme, THEME_KEY, themeFrom } from "./theme";

const blocked = {
  setItem(): void {
    throw new DOMException("blocked", "SecurityError");
  },
};

describe("the theme", () => {
  it("is dark only when dark was picked", () => {
    expect(themeFrom("dark")).toBe("dark");
    for (const value of ["light", "auto", "", null, undefined, "DARK"])
      expect(themeFrom(value)).toBe("light");
  });

  it("stores the pick under Starlight's key, so docs and site share it", () => {
    const values = new Map<string, string>();
    storeTheme(
      { setItem: (key, value) => void values.set(key, value) },
      "dark",
    );
    expect(THEME_KEY).toBe("starlight-theme");
    expect(values.get(THEME_KEY)).toBe("dark");
  });

  it("keeps working when storage is blocked or missing", () => {
    expect(() => {
      storeTheme(blocked, "dark");
    }).not.toThrow();
    expect(() => {
      storeTheme(undefined, "dark");
    }).not.toThrow();
  });
});
