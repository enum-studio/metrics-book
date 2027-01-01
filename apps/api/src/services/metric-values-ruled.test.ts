import { describe, expect, it } from "vitest";
import { ruledRows, ruledViewAql } from "./metric-values-ruled.js";

const DATE = "orders.order_date";
type Answer = { fields: string[]; records: unknown[][] };
const dateOf = (cell: unknown) =>
  typeof cell === "string" ? cell.slice(0, 10) : null;
const lastYear = (date: string) =>
  `${String(Number(date.slice(0, 4)) - 1)}${date.slice(4)}`;
const back = (days: number) => (date: string) =>
  new Date(Date.parse(date) - days * 86_400_000).toISOString().slice(0, 10);

/** Answers each plain query from `answers` by its window and dimensions. */
function view(
  answers: (aql: string) => Answer,
  over: Partial<Parameters<typeof ruledRows>[0]> = {},
) {
  const asked: string[] = [];
  const input: Parameters<typeof ruledRows>[0] = {
    ask: (aql) => {
      asked.push(aql);
      return Promise.resolve(answers(aql));
    },
    metric: "net",
    date: DATE,
    field: "orders.country",
    grain: "month",
    start: "2026-08-01",
    end: "2026-09-30",
    weekStart: 1,
    buckets: ["2026-08-01", "2026-09-01"],
    dateOf,
    shifted: lastYear,
    rowShifted: over.shifted === undefined ? lastYear : over.shifted,
    periodTotals: true,
    ...over,
  };
  return { asked, read: () => ruledRows(input) };
}

const thisYear = (aql: string) => aql.includes("@2026-08-01");
const byPeriodAndCountry = (aql: string) =>
  aql.includes("period:") && aql.includes("member:");

function months(aql: string): Answer {
  const now = thisYear(aql);
  if (byPeriodAndCountry(aql))
    return {
      fields: ["period", "member", "value"],
      records: now
        ? [
            ["2026-08-01T00:00:00", "DK", "10"],
            ["2026-09-01T00:00:00", "DK", "20"],
          ]
        : [["2025-08-01T00:00:00", "DK", "7"]],
    };
  if (aql.includes("period:"))
    return {
      fields: ["period", "value"],
      records: now
        ? [
            ["2026-08-01T00:00:00", "10"],
            ["2026-09-01T00:00:00", "20"],
          ]
        : [["2025-08-01T00:00:00", "7"]],
    };
  if (aql.includes("member:"))
    return {
      fields: ["member", "value"],
      records: [["DK", now ? "30" : "7"]],
    };
  return { fields: ["value"], records: [[now ? "30" : "7"]] };
}

describe("a metric's values under row rules", () => {
  it("asks only plain filtered queries the row verifier can prove", async () => {
    const { asked, read } = view(months);
    await read();
    // The answer shows the view's own query, by period and member, this year.
    const aql = ruledViewAql({
      metric: "net",
      date: DATE,
      field: "orders.country",
      grain: "month",
      start: "2026-08-01",
      end: "2026-09-30",
    });
    expect(aql).toBe(asked[0]);
    expect(aql).toContain("member: orders.country");
    expect(thisYear(aql)).toBe(true);
    // Each level once for the view and once for the year before.
    expect(asked).toHaveLength(8);
    for (const aql of asked) {
      expect(aql).not.toContain("of_all");
      expect(aql).not.toContain("relative_period");
      expect(aql).toContain("measures { value: net }");
    }
    expect(asked.filter(thisYear)).toHaveLength(4);
    expect(
      asked.filter((aql) =>
        aql.includes(
          `filters { ${DATE} >= @2025-08-01, ${DATE} <= @2025-09-30 }`,
        ),
      ),
    ).toHaveLength(4);
  });

  it("answers each level and its comparison in the values query's columns", async () => {
    const { read } = view(months);
    const { fields, records } = await read();
    expect(fields).toEqual([
      "period",
      "member",
      "value",
      "comparison",
      "total_value",
      "total_comparison",
      "period_value",
      "period_comparison",
      "member_value",
      "member_comparison",
    ]);
    expect(records).toEqual([
      ["2026-08-01T00:00:00", "DK", "10", "7", "30", "7", "10", "7", "30", "7"],
      [
        "2026-09-01T00:00:00",
        "DK",
        "20",
        null,
        "30",
        "7",
        "20",
        null,
        "30",
        "7",
      ],
    ]);
  });

  it("keeps a period only the year before had, with no value of its own", async () => {
    const { read } = view((aql) =>
      thisYear(aql)
        ? { fields: ["period", "member", "value"], records: [] }
        : months(aql),
    );
    const { records } = await read();
    expect(records[0]?.slice(0, 4)).toEqual([
      "2026-08-01T00:00:00",
      "DK",
      null,
      "7",
    ]);
  });

  it("leaves a week's comparison out when the shift lands mid-week, and keeps the totals' exact", async () => {
    const weeks = (aql: string): Answer => {
      const now = aql.includes("@2026-09-07");
      if (aql.includes("period:"))
        return {
          fields: ["period", "value"],
          records: [[now ? "2026-09-07" : "2025-09-01", now ? "5" : "4"]],
        };
      return { fields: ["value"], records: [[now ? "5" : "4"]] };
    };
    const { read } = view(weeks, {
      field: null,
      grain: "week",
      start: "2026-09-07",
      end: "2026-09-13",
      buckets: ["2026-09-07"],
    });
    // 2025-09-07 is a Sunday: no week of 2025 starts there.
    expect(await read()).toMatchObject({
      fields: [
        "period",
        "value",
        "comparison",
        "total_value",
        "total_comparison",
      ],
      records: [["2026-09-07", "5", null, "5", "4"]],
    });
  });

  it("compares a week shifted by whole weeks", async () => {
    const { read } = view(
      (aql) => {
        const now = aql.includes("@2026-09-07");
        return aql.includes("period:")
          ? {
              fields: ["period", "value"],
              records: [[now ? "2026-09-07" : "2026-08-31", now ? "5" : "3"]],
            }
          : { fields: ["value"], records: [[now ? "5" : "3"]] };
      },
      {
        field: null,
        grain: "week",
        start: "2026-09-07",
        end: "2026-09-13",
        buckets: ["2026-09-07"],
        shifted: back(7),
      },
    );
    expect((await read()).records).toEqual([
      ["2026-09-07", "5", "3", "5", "3"],
    ]);
  });

  it("compares weeks 52 weeks back and the totals with the exact year before", async () => {
    // Two weeks and a part of a third, split by country.
    const { asked, read } = view(
      (aql) => {
        const now = aql.includes("@2026-09-07");
        const weeks = now
          ? ["2026-09-07", "2026-09-14", "2026-09-21"]
          : ["2025-09-08", "2025-09-15", "2025-09-22"];
        const split = aql.includes("member:");
        const value = (index: number) => String((now ? 10 : 5) + index);
        if (aql.includes("period:"))
          return {
            fields: ["period", ...(split ? ["member"] : []), "value"],
            records: weeks.map((week, index) => [
              week,
              ...(split ? ["DK"] : []),
              value(index),
            ]),
          };
        return {
          fields: [...(split ? ["member"] : []), "value"],
          records: [[...(split ? ["DK"] : []), now ? "33" : "17"]],
        };
      },
      {
        grain: "week",
        start: "2026-09-07",
        end: "2026-09-22",
        buckets: ["2026-09-07", "2026-09-14", "2026-09-21"],
        rowShifted: back(364),
      },
    );
    const { records } = await read();
    expect(records).toEqual([
      ["2026-09-07", "DK", "10", "5", "33", "17", "10", "5", "33", "17"],
      ["2026-09-14", "DK", "11", "6", "33", "17", "11", "6", "33", "17"],
      ["2026-09-21", "DK", "12", "7", "33", "17", "12", "7", "33", "17"],
    ]);
    const earlier = asked.filter((aql) => aql.includes("@2025-"));
    expect(earlier).toHaveLength(4);
    for (const aql of earlier)
      expect(aql).toContain(
        aql.includes("period:")
          ? `${DATE} >= @2025-09-08, ${DATE} <= @2025-09-23`
          : `${DATE} >= @2025-09-07, ${DATE} <= @2025-09-22`,
      );
  });

  it("compares months with whole months back and the totals with the exact days", async () => {
    const { asked, read } = view(
      (aql) => {
        const now = aql.includes("@2026-10-03");
        return aql.includes("period:")
          ? {
              fields: ["period", "value"],
              records: now
                ? [
                    ["2026-10-01", "10"],
                    ["2026-11-01", "11"],
                    ["2026-12-01", "12"],
                  ]
                : [
                    ["2026-07-01", "7"],
                    ["2026-08-01", "8"],
                    ["2026-09-01", "9"],
                  ],
            }
          : { fields: ["value"], records: [[now ? "33" : "25"]] };
      },
      {
        field: null,
        start: "2026-10-03",
        end: "2026-12-31",
        buckets: ["2026-10-01", "2026-11-01", "2026-12-01"],
        shifted: back(90),
        rowShifted: monthsBack(3),
      },
    );
    expect((await read()).records).toEqual([
      ["2026-10-01", "10", "7", "33", "25"],
      ["2026-11-01", "11", "8", "33", "25"],
      ["2026-12-01", "12", "9", "33", "25"],
    ]);
    const windows = asked.flatMap((aql) =>
      aql.includes("@2026-10-03")
        ? []
        : [/filters \{ (.*?) \}/u.exec(aql)?.[1]],
    );
    expect(windows).toEqual([
      `${DATE} >= @2026-07-03, ${DATE} <= @2026-09-30`,
      `${DATE} >= @2026-07-05, ${DATE} <= @2026-10-02`,
    ]);
  });

  it.each([
    ["the line alone", { shifted: null, rowShifted: back(364) }, ["3", null]],
    ["the totals alone", { shifted: lastYear, rowShifted: null }, [null, "4"]],
  ])(
    "compares %s when only its history is whole",
    async (_, over, expected) => {
      const { asked, read } = view(
        (aql) => {
          const now = aql.includes("@2026-09-07");
          return aql.includes("period:")
            ? {
                fields: ["period", "value"],
                records: [[now ? "2026-09-07" : "2025-09-08", now ? "5" : "3"]],
              }
            : { fields: ["value"], records: [[now ? "5" : "4"]] };
        },
        {
          field: null,
          grain: "week",
          start: "2026-09-07",
          end: "2026-09-13",
          buckets: ["2026-09-07"],
          ...over,
        },
      );
      const { records } = await read();
      expect([records[0]?.[2], records[0]?.[4]]).toEqual(expected);
      expect(asked).toHaveLength(3);
    },
  );

  it("keeps a total whose only rows are on a day the whole weeks leave out", async () => {
    // Sunday 7 September 2025 is in the exact year before, not in its weeks.
    const { read } = view(
      (aql) => {
        if (aql.includes("period:"))
          return {
            fields: ["period", "member", "value"],
            records: aql.includes("@2026-09-07")
              ? [["2026-09-07", "DK", "5"]]
              : [],
          };
        const now = aql.includes("@2026-09-07");
        return aql.includes("member:")
          ? {
              fields: ["member", "value"],
              records: [now ? ["DK", "5"] : ["SE", "4"]],
            }
          : { fields: ["value"], records: [[now ? "5" : "4"]] };
      },
      {
        grain: "week",
        start: "2026-09-07",
        end: "2026-09-13",
        buckets: ["2026-09-07"],
        rowShifted: back(364),
        periodTotals: false,
      },
    );
    expect((await read()).records).toEqual([
      ["2026-09-07", "DK", "5", null, "5", "4", "5", null],
      [null, "SE", null, null, "5", "4", null, "4"],
    ]);
  });

  /** The service's month shift: a day past the target month's end lands on its last day. */
  const monthsBack = (months: number) => (date: string) => {
    const at = new Date(date);
    const target = new Date(
      Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - months, 1),
    );
    const last = new Date(
      Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
    ).getUTCDate();
    target.setUTCDate(Math.min(at.getUTCDate(), last));
    return target.toISOString().slice(0, 10);
  };
  /** Days that shift onto one earlier day, each answered from it. */
  const ontoOneDay = (
    days: string[],
    earlier: string,
    shift: (date: string) => string,
  ) =>
    view(
      (aql) => {
        const now = aql.includes(`@${days[0] ?? ""}`);
        if (aql.includes("period:"))
          return {
            fields: ["period", "value"],
            records: now
              ? days.map((day, n) => [day, String(n + 1)])
              : [[earlier, "9"]],
          };
        return { fields: ["value"], records: [[now ? "10" : "9"]] };
      },
      {
        field: null,
        grain: "day",
        start: days[0] ?? "",
        end: days.at(-1) ?? "",
        buckets: days,
        shifted: shift,
      },
    );

  it.each([
    [
      "month end, three months back",
      ["2026-05-28", "2026-05-29", "2026-05-30", "2026-05-31"],
      "2026-02-28",
      monthsBack(3),
    ],
    [
      "leap day, a year back",
      ["2028-02-28", "2028-02-29"],
      "2027-02-28",
      monthsBack(12),
    ],
  ])(
    "compares every day that shifts onto one earlier day with it: %s",
    async (_, days, earlier, shift) => {
      expect(new Set(days.map(shift))).toEqual(new Set([earlier]));
      const { read } = ontoOneDay(days, earlier, shift);
      const { records } = await read();
      expect(records).toEqual(
        days.map((day, n) => [day, String(n + 1), "9", "10", "9"]),
      );
    },
  );

  it("asks nothing for a comparison the view does not make, nor period totals for one member", async () => {
    const { asked, read } = view(months, {
      shifted: null,
      periodTotals: false,
    });
    const { fields } = await read();
    expect(asked).toHaveLength(3);
    expect(asked.some((aql) => aql.includes("@2025-"))).toBe(false);
    expect(fields).not.toContain("period_value");
  });

  it("keeps members apart whatever their text holds", async () => {
    const { read } = view(
      (aql) => {
        if (aql.includes("period:"))
          return {
            fields: ["period", "member", "value"],
            records: [
              ["2026-08-01", "a|b", "1"],
              ["2026-08-01", null, "2"],
            ],
          };
        if (aql.includes("member:"))
          return {
            fields: ["member", "value"],
            records: [
              ["a|b", "1"],
              [null, "2"],
            ],
          };
        return { fields: ["value"], records: [["3"]] };
      },
      { shifted: null, periodTotals: false },
    );
    const { records } = await read();
    expect(records).toEqual([
      ["2026-08-01", "a|b", "1", null, "3", null, "1", null],
      ["2026-08-01", null, "2", null, "3", null, "2", null],
    ]);
  });

  it("refuses the whole view when one query is refused, after every query settles", async () => {
    let settled = 0;
    const refusal = new Error("refused");
    const { read } = view(months, {
      ask: async (aql) => {
        await Promise.resolve();
        settled += 1;
        if (aql.includes("member:") && !aql.includes("period:")) throw refusal;
        return months(aql);
      },
    });
    await expect(read()).rejects.toBe(refusal);
    expect(settled).toBe(8);
  });
});
