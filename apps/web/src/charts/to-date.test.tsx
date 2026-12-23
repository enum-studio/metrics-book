import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TrendTable } from "../pages/blocks/trend";
import { lastToDate, valuesPartSteps, valuesToDate } from "./to-date";

const steps = ["2026-11-23", "2026-11-30"].map((date) => ({ date, value: 1 }));
const range = { start: "2026-11-01", end: "2026-11-30" };

it("says how far the last step reaches, and nothing where the data stops before it", () => {
  expect(lastToDate(steps, "week", { period: "month_to_date", range })).toEqual(
    { category: "2026-11-30", words: "to date" },
  );
  // A period that holds no whole step keeps its days.
  expect(
    lastToDate(steps, "week", {
      period: "yesterday",
      range: { start: "2026-11-30", end: "2026-11-30" },
    }),
  ).toEqual({ category: "2026-11-30", words: "(1 of 7 days)" });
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
  const answer = (
    partial: boolean,
    over: { to?: string; grain?: "day" | "week" | "month" } = {},
  ) => ({
    to: over.to ?? "2026-09-16",
    grain: over.grain ?? "week",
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
  // The week's data ends on the day its date already names.
  const firstDay = { to: "2026-09-14" };
  expect(valuesToDate(answer(true, firstDay), "2026-12-15")?.words).toBe(
    "only",
  );
  // A day that has ended is whole: there is nothing to say.
  expect(
    valuesToDate(answer(true, { ...firstDay, grain: "day" }), "2026-12-15"),
  ).toBeUndefined();
  // A month's date names no day, so the day is still written.
  expect(
    valuesToDate(answer(true, { ...firstDay, grain: "month" }), "2026-12-15")
      ?.words,
  ).toBe("to 14 Sept 2026");
});

it("marks the first week too where the window begins inside it", () => {
  const point = (start: string, partial: boolean) => ({
    start,
    value: "1",
    partial,
  });
  const answer = (points: ReturnType<typeof point>[]) => ({
    from: "2026-11-19",
    to: "2026-12-01",
    grain: "week" as const,
    series: [{ name: "current", points }],
  });
  const first = point("2026-11-16", true);
  const last = point("2026-11-30", true);
  expect(
    valuesPartSteps(
      answer([first, point("2026-11-23", false), last]),
      "2026-12-01",
    ),
  ).toEqual([
    { category: "2026-11-16", words: "(4 of 7 days)" },
    { category: "2026-11-30", words: "to date" },
  ]);
  // One step is both: it says once that it is not whole.
  expect(valuesPartSteps(answer([last]), "2026-12-01")).toEqual([
    { category: "2026-11-30", words: "to date" },
  ]);
  expect(
    valuesPartSteps(answer([point("2026-11-23", false)]), "2026-12-01"),
  ).toEqual([]);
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
