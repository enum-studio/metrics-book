import {
  DEFAULT_NUMBER_BRAND,
  formatSpec,
  formatterOf,
  formatValue,
} from "@metrics-book/charts";
import { expect, it } from "vitest";
import { compactValue } from "./compact-value";

it("writes a drawing's short number as the page's own tile writes it", () => {
  const brand = DEFAULT_NUMBER_BRAND;
  const formats = ["#,##0", "#,##0.00", "0.0%", '"€"#,##0', "#,##0;(#,##0)"];
  const write = formatterOf(
    Object.fromEntries(formats.map((each) => [each, formatSpec(each, brand)])),
    brand,
  );
  for (const format of formats)
    for (const value of [
      0, 0.256, 987, 9999, 10_000, 12_345, -45_600, 1_234_567,
    ])
      expect(write(value, format, true), `${format} of ${String(value)}`).toBe(
        compactValue(value, format, brand) ?? formatValue(value, format, brand),
      );
});
