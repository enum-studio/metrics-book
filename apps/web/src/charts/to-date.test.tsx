import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TrendTable } from "../pages/blocks/trend";
import { lastToDate, valuesToDate, withToDate } from "./to-date";

const steps = ["2026-11-23", "2026-11-30"].map((date) => ({ date, value: 1 }));
const range = { start: "2026-11-01", end: "2026-11-30" };

it("says how far the last step reaches, and nothing where the data stops before it", () => {
  expect(lastToDate(steps, "week", { period: "month_to_date", range })).toEqual(
    { category: "2026-11-30", words: "to date" },
  );
  expect(lastToDate(steps, "week", { period: "last_month", range })).toEqual({
    category: "2026-11-30",
    words: "(1 of 7 days)",
  });
  // The last day with a value is a whole day.
  expect(
    lastToDate([{ date: "2026-11-29" }], "day", {
      period: "month_to_date",
      range,
    }),
  ).toBeUndefined();
  expect(
    lastToDate([], "day", { period: "month_to_date", range }),
  ).toBeUndefined();
});

it("names the last day of a metric's values that end before today", () => {
  const answer = (partial: boolean) => ({
    to: "2026-09-16",
    series: [
      {
        name: "current",
        points: [{ start: "2026-09-14", value: "1", partial }],
      },
    ],
  });
  // A metric that matures after 90 days, read on 15 December.
  expect(valuesToDate(answer(true), "2026-12-15")?.words).toBe(
    "to 16 Sept 2026",
  );
  expect(valuesToDate(answer(true), "2026-09-16")?.words).toBe("to date");
  expect(valuesToDate(answer(false), "2026-12-15")).toBeUndefined();
});

it("writes one date, not a range, where the data ends on the step's first day", () => {
  const toDate = { category: "2026-11-30", words: "to 30 Nov 2026" };
  expect(withToDate("30 Nov 2026", "2026-11-30", toDate)).toBe("30 Nov 2026");
  // A month's date is not the day the data ends on, so it still says it.
  expect(
    withToDate("Nov 2026", "2026-11-01", {
      category: "2026-11-01",
      words: "to 1 Nov 2026",
    }),
  ).toBe("Nov 2026 to 1 Nov 2026");
});

it("marks only the unfinished step's row in a trend's table", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <TrendTable
      label="Net sales"
      grain="week"
      current={steps}
      previous={[]}
      comparisonLabel="Previous period"
      format={null}
      brand={{ locale: "en-GB", currency: "EUR" }}
      better={null}
      toDate={{ category: "2026-11-30", words: "to date" }}
    />,
  );
  const rows = [...host.querySelectorAll("tbody tr")].map(
    (row) => row.textContent,
  );
  expect(rows).toHaveLength(2);
  expect(rows[0]).not.toContain("to date");
  expect(rows[1]).toContain("30 Nov 2026 to date");
});
