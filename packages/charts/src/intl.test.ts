import { expect, it } from "vitest";
import { dateTimeFormat, numberFormat } from "./intl.js";

it("reuses one formatter per locale and options, and writes what a new one writes", () => {
  const options = { style: "currency", currency: "EUR" } as const;
  expect(numberFormat("en-GB", options)).toBe(
    numberFormat("en-GB", { ...options }),
  );
  expect(numberFormat("en-GB", options)).not.toBe(
    numberFormat("da-DK", options),
  );
  expect(numberFormat("en-GB", options).format(1234.5)).toBe(
    new Intl.NumberFormat("en-GB", options).format(1234.5),
  );
  const date = { month: "short", year: "numeric", timeZone: "UTC" } as const;
  expect(dateTimeFormat("en-GB", date)).toBe(dateTimeFormat("en-GB", date));
  expect(dateTimeFormat("en-GB", date).format(new Date(0))).toBe("Jan 1970");
});
