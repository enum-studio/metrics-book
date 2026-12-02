import { describe, expect, it } from "vitest";

import { hangingLines, LONG } from "./code";

describe("hangingLines", () => {
  it("turns each line into a block carrying its indent", () => {
    expect(hangingLines("a:\n  b: 1")).toBe(
      '<span class="ln" style="--in: 0">a:</span><span class="ln" style="--in: 2">b: 1</span>',
    );
  });

  it("never splits a number, a path or a name that fits a line", () => {
    const html = hangingLines(
      "status: { at_risk: 0.98 } goals/2026.yml average_order_value_excl_vat",
    );
    expect(html).not.toContain("<wbr>");
  });

  it("lets only a name longer than a phone's line break, after an underscore", () => {
    const name = "total_expected_contribution_profit_excl_vat";
    expect(name.length).toBeGreaterThan(LONG);
    const html = hangingLines(`<b class="x_y">${name}</b>`);
    expect(html).toContain('<b class="x_y">');
    expect(html).toContain(
      "total_<wbr>expected_<wbr>contribution_<wbr>profit_<wbr>excl_<wbr>vat",
    );
  });

  it("keeps an empty line one line tall", () => {
    expect(hangingLines("a\n\nb")).toContain('style="--in: 0">\u200b</span>');
  });
});
