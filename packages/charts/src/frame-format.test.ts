import { expect, it } from "vitest";
import {
  DEFAULT_NUMBER_BRAND,
  formatSpec,
  formatterOf,
  formatterSource,
  formatValue,
} from "./index.js";
import { numberKind } from "./page-queries.js";

const FORMATS = [
  "#,##0",
  "#,##0.00",
  "0.0%",
  "0%",
  '"€"#,##0',
  "$#,##0.00",
  "#,##0;(#,##0)",
  '[<0.5]"Low";[>=0.5]"High"',
];
const VALUES = [0, 12, 1234.5, -1234.5, 0.25, 0.75, 1_250_000];

it("writes a number in a frame as the block writes it, for every format and value", () => {
  const specs = Object.fromEntries(
    FORMATS.map((format) => [format, formatSpec(format, DEFAULT_NUMBER_BRAND)]),
  );
  // The source a frame runs gives what the host's own function gives.
  const written = formatterOf(specs, DEFAULT_NUMBER_BRAND);
  const inFrame = (
    (0, eval)(formatterSource(DEFAULT_NUMBER_BRAND)) as (
      given: typeof specs,
    ) => typeof written
  )(specs);
  for (const format of FORMATS)
    for (const value of VALUES) {
      const wanted = formatValue(value, format, DEFAULT_NUMBER_BRAND);
      expect(written(value, format), `${format} of ${value}`).toBe(wanted);
      expect(inFrame(value, format)).toBe(wanted);
    }
});

it("writes a short number, a missing one and a name with no format plainly", () => {
  const specs = {
    sales: formatSpec("#,##0", DEFAULT_NUMBER_BRAND),
    bare: null,
  };
  const write = formatterOf(specs, DEFAULT_NUMBER_BRAND);
  expect(write(1_234_567, "sales", true)).toBe("1.2m");
  // Below 10,000 a number has room in full, as in a tile.
  expect(write(1234, "sales", true)).toBe("1,234");
  expect(write(null, "sales")).toBe("No value");
  expect(write(1234.5678, "bare")).toBe("1,234.57");
  expect(write(1234.5678, "constructor")).toBe("1,234.57");
});

it("says from a metric's tags whether its figures add up, in one place", () => {
  expect(
    numberKind(["unit:money", "rollup:sum", "direction:higher_is_better"]),
  ).toEqual({
    unit: "money",
    rollup: "sum",
    direction: "higher_is_better",
    adds_up: true,
  });
  expect(numberKind(["unit:count", "rollup:sum"]).adds_up).toBe(true);
  // A balance adds across groups on one day.
  expect(numberKind(["unit:quantity", "rollup:last"]).adds_up).toBe(true);
  // Groups of a distinct count overlap; rates, averages and per-unit amounts do not add.
  expect(numberKind(["unit:count", "rollup:distinct"]).adds_up).toBe(false);
  expect(numberKind(["unit:rate", "rollup:ratio"]).adds_up).toBe(false);
  expect(numberKind(["unit:money", "rollup:average"]).adds_up).toBe(false);
  expect(numberKind(["unit:money", "rollup:ratio"]).adds_up).toBe(false);
  expect(numberKind([])).toEqual({
    unit: null,
    rollup: null,
    direction: null,
    adds_up: false,
  });
});
