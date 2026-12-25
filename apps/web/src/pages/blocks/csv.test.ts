import { describe, expect, it } from "vitest";
import {
  completeColumns,
  csvText,
  csvWithNotes,
  tabbedText,
  tileCsv,
  trendCsv,
  waterfallCsv,
} from "./csv";
import { drawnCsv, scriptCsv } from "./custom/csv";

const points = (...values: (number | null)[]) =>
  values.map((value, index) => ({
    date: `2026-0${String(index + 1)}-01`,
    value,
  }));

describe("the CSV a block writes", () => {
  it("quotes what a spreadsheet would run or split, and leaves numbers alone", () => {
    expect(csvText([["=1+1", "a,b", 'say "hi"', -5, "-2.50", null]])).toBe(
      `'=1+1,"a,b","say ""hi""",-5,-2.50,\r\n`,
    );
  });

  it("pastes no formula, whatever stands before it or in it", () => {
    expect(
      tabbedText([
        [
          '=HYPERLINK("https://example.com","Open")',
          '"=HYPERLINK(""https://example.com"")"',
          "\n=1+1",
          "\t@SUM(A1)",
          " \r\n +1",
          'say "hi"',
          "Kim\tDahl",
        ],
        ["-2.50", -5, null, "a=1"],
      ]),
    ).toBe(
      [
        `"'=HYPERLINK(""https://example.com"",""Open"")"`,
        `"'""=HYPERLINK(""""https://example.com"""")"""`,
        "' =1+1",
        "' @SUM(A1)",
        "'   +1",
        `"say ""hi"""`,
        "Kim Dahl",
      ].join("\t") + "\n-2.50\t-5\t\ta=1",
    );
  });

  it("puts a trend's compared days beside the days they are compared with", () => {
    const previous = [
      { date: "2025-01-01", value: 8 },
      { date: "2025-02-01", value: null },
    ];
    expect(
      trendCsv([{ label: "Visits", current: points(10, 12), previous }]),
    ).toBe(
      "date,Visits,comparison_date,Visits comparison\r\n" +
        "2026-01-01,10,2025-01-01,8\r\n" +
        "2026-02-01,12,2025-02-01,\r\n",
    );
  });

  it("has no comparison columns where the page compares nothing", () => {
    expect(
      trendCsv([{ label: "Visits", current: points(10), previous: [] }]),
    ).toBe("date,Visits\r\n2026-01-01,10\r\n");
  });

  it("lists tiles and a waterfall's movements by name", () => {
    expect(tileCsv([{ label: "Visits", value: 3, comparison: null }])).toBe(
      "metric,value,comparison\r\nVisits,3,\r\n",
    );
    const row = { current: "4", comparison: "2" };
    expect(
      waterfallCsv(
        [
          { ...row, kind: "opening", label: "" },
          { ...row, kind: "step", label: "Sold" },
        ],
        { openingDate: "2026-01-31", closingDate: "2026-02-28" },
        { comparison: null },
      ),
    ).toBe("movement,value\r\nOpening 2026-01-31,4\r\nSold,4\r\n");
  });
});

describe("the CSV of a period that holds today", () => {
  const whole = { start: "2026-12-01", end: "2026-12-22" };

  it("has the complete days beside the number, which the comparison is set against", () => {
    expect(
      tileCsv([{ label: "Orders", value: 640, comparison: 800, whole: 600 }]),
    ).toBe("metric,value,comparison,complete_days\r\nOrders,640,800,600\r\n");
    const tiles = [
      { label: "Orders", value: 640, comparison: 800, whole: 600 },
    ];
    expect(drawnCsv("kpi_tiles", tiles, { whole })).toEqual({
      text: "metric,value,comparison,complete_days,complete_to\r\nOrders,640,800,600,2026-12-22\r\n",
    });
    // Each tile ends on a day of its own, which a drawing's data does not hold.
    const days = { today: "2026-12-23", late: { "shop.cost": "2026-12-19" } };
    expect(drawnCsv("kpi_tiles", tiles, { whole, days })).toEqual({
      text: "metric,value,comparison,complete_days\r\nOrders,640,800,600\r\n",
    });
    expect(
      trendCsv(
        [
          {
            label: "Visits",
            current: points(10),
            previous: [{ date: "2025-01-01", value: 8 }],
          },
        ],
        "2026-01-20",
      ),
    ).toBe(
      "date,Visits,comparison_date,Visits comparison,complete_to\r\n" +
        "2026-01-01,10,2025-01-01,8,2026-01-20\r\n",
    );
    expect(
      waterfallCsv(
        [
          {
            kind: "step",
            label: "Sold",
            current: "9",
            comparison: "8",
            base: "7",
          },
        ],
        { openingDate: "2026-11-30", closingDate: "2026-12-23" },
        { comparison: { start: "2025-12-01", end: "2025-12-22" }, whole },
      ),
    ).toBe(
      "movement,value,comparison,complete_days,complete_to\r\nSold,9,8,7,2026-12-22\r\n",
    );
  });

  it("gives every tile of a block the same columns, also one whose period is whole", () => {
    const late = { today: "2026-12-23", late: { "shop.cost": "2026-12-19" } };
    expect(completeColumns({ days: late }).cells()).toEqual([null, null]);
    expect(completeColumns({ whole }).cells(600, whole)).toEqual([
      600,
      "2026-12-22",
    ]);
    expect(completeColumns({}).headings).toEqual([]);
    expect(completeColumns({}).cells(1, whole)).toEqual([]);
  });
});

describe("the CSV of a drawing", () => {
  it("is the file a drawn map already holds, and none where the block has its own", () => {
    const csv = "/api/v1/query-results/1.csv";
    // A drawn table keeps its own controls, its download among them.
    expect(drawnCsv("table", { csv })).toBeNull();
    expect(drawnCsv("map", [{ csv }, { csv: "other" }])).toEqual({
      href: csv,
    });
    expect(drawnCsv("notice", [])).toBeNull();
  });

  it("is written by the host from the rows a script hands over", () => {
    expect(
      scriptCsv([
        ["market", "visits"],
        ["=cmd", 2],
      ]),
    ).toBe("market,visits\r\n'=cmd,2\r\n");
    for (const refused of ["a,b", [["a", { b: 1 }]], [{ a: 1 }]])
      expect(() => scriptCsv(refused)).toThrow(/mb\.csv takes/);
  });
});

describe("a CSV that says what it does not hold", () => {
  it("heads an empty column with each sentence, and adds no line", () => {
    const written = 'name,sales\r\n"two\r\nlines, ""quoted""",2\r\n,3';
    expect(csvWithNotes(written, ["Not here.", "Nor this, either."])).toBe(
      'name,sales,Not here.,"Nor this, either."\r\n"two\r\nlines, ""quoted""",2,,\r\n,3,,\r\n',
    );
  });

  it("is the same file where there is nothing to say", () => {
    expect(csvWithNotes("name\r\na\r\n", [])).toBe("name\r\na\r\n");
  });
});
