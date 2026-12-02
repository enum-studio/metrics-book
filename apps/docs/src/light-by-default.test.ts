import { describe, expect, it } from "vitest";
import {
  lightRoot,
  themeComponents,
  themeIntegrations,
} from "./light-by-default.mjs";

describe("lightRoot", () => {
  it("opens Starlight's page light", () => {
    expect(
      lightRoot('<html lang="en" dir="ltr" data-theme="dark" data-has-toc>'),
    ).toBe('<html lang="en" dir="ltr" data-theme="light" data-has-toc>');
  });

  it("leaves everything past the root alone", () => {
    const page =
      '<html lang="en"><body><p data-theme="dark">x</p></body></html>';
    expect(lightRoot(page)).toBe(page);
  });
});

describe("which builds open light", () => {
  it("the public build replaces Starlight's theme parts and rewrites the root", () => {
    expect(Object.keys(themeComponents(true)).sort()).toEqual([
      "ThemeProvider",
      "ThemeSelect",
    ]);
    expect(themeIntegrations(true).map((i) => i.name)).toEqual([
      "metrics-book:light-by-default",
    ]);
  });

  it("a deployment's build keeps Starlight's, which follow the system like the product app", () => {
    expect(themeComponents(false)).toEqual({});
    expect(themeIntegrations(false)).toEqual([]);
  });
});
