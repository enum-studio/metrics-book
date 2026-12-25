import { describe, expect, it } from "vitest";
import { type Project, resolve } from "./build.js";
import { type ListBlock, type ListMetric, renderList } from "./list.js";
import { type Reply, readReply } from "./reply.js";
import { matchValue } from "./values.js";

const metric = (
  dataset: string,
  name: string,
  splits: string[],
): ListMetric => ({
  dataset,
  name,
  label: name.replaceAll("_", " "),
  shortName: null,
  alsoCalled: [],
  definition: "A number.",
  splits: splits.map((label) => ({
    field: `orders.${label.toLowerCase()}`,
    label,
  })),
});
// In the list m1 is ads.spend, m2 sales.cac, m3 sales.margin, m4 sales.net;
// f1 is Channel and f2 is Country.
const metrics = [
  metric("ads", "spend", ["Channel"]),
  metric("sales", "cac", []),
  metric("sales", "margin", ["Channel", "Country"]),
  metric("sales", "net", ["Channel", "Country"]),
];
const block: ListBlock = {
  page: { path: "management/overview", title: "Overview" },
  place: "0.1",
  key: "0123456789ab",
  section: "This week",
  name: "Sales by channel",
  kind: "table",
  questions: [],
  metrics: ["sales.net"],
  splitBy: ["Channel"],
  choices: [],
  buttons: [],
  filters: ["orders.country"],
};
const list = renderList([block], metrics);
const project: Project = {
  values: (field) =>
    ({
      "orders.country": {
        names: { DE: "Germany", DK: "Denmark" },
        alsoCalled: { DE: ["Tyskland"] },
        listed: ["DE", "DK"],
      },
      "orders.channel": { listed: ["a", "b", "c", "d", "e", "f", "g"] },
    })[field],
  filterable: new Set(["orders.country"]),
};
const reply = (over: Partial<Reply>): Reply => ({
  outcome: "made",
  whole: true,
  block: null,
  choice: null,
  make: null,
  period: null,
  compare: null,
  values: [],
  missing: [],
  open: [],
  ...over,
});
const make = (over: Partial<NonNullable<Reply["make"]>>) =>
  reply({
    make: {
      kind: "table",
      metrics: ["m4"],
      rows: "f2",
      columns: null,
      ...over,
    },
  });
const ask = (given: Reply, question = "net sales by country") =>
  resolve(given, list, question, project);

describe("resolve, a new block", () => {
  it("builds a table as the built catalog holds one", () => {
    expect(ask(make({ metrics: ["m4", "m3"] }))).toMatchObject({
      outcome: "made",
      gaps: [],
      block: {
        table: {
          rows: "orders.country",
          columns: [
            { metric: "net", dataset: "sales" },
            { metric: "margin", dataset: "sales" },
          ],
        },
      },
    });
  });

  it("narrows by a typed value through where, under a heading that says so", () => {
    const got = ask(
      {
        ...make({ kind: "kpi_tiles", rows: null }),
        values: [{ field: "f2", typed: "tyskland" }],
      },
      "net sales in Tyskland",
    );
    expect(got).toMatchObject({
      outcome: "made",
      gaps: [],
      block: {
        kpi_tiles: {
          metrics: [
            {
              label: "net, Germany",
              where: [
                { field: "orders.country", label: "Country", values: ["DE"] },
              ],
            },
          ],
        },
      },
    });
  });

  it("calls an unknown value a part and does not apply it", () => {
    const got = ask(
      {
        ...make({ kind: "kpi_tiles", rows: null }),
        values: [{ field: "f2", typed: "Atlantis" }],
      },
      "sales in Atlantis",
    );
    expect(got).toMatchObject({
      outcome: "made",
      gaps: [{ code: "value_not_found", typed: "Atlantis" }],
    });
    expect(JSON.stringify(got)).not.toContain("where");
  });

  it("draws one line a value for a trend split, and only the asked ones", () => {
    const all = ask(make({ kind: "trend" }));
    expect(all).toMatchObject({
      block: {
        trend: {
          metrics: [{ label: "net, Germany" }, { label: "net, Denmark" }],
        },
      },
    });
    const one = ask(
      {
        ...make({ kind: "trend" }),
        values: [{ field: "f2", typed: "Germany" }],
      },
      "Germany over time",
    );
    expect(one).toMatchObject({
      block: { trend: { metrics: [{ label: "net, Germany" }] } },
    });
  });

  it("draws a table where the lines were not listed, though some have names", () => {
    const named = { names: { DE: "Germany" } };
    const got = resolve(make({ kind: "trend" }), list, "net sales by country", {
      ...project,
      values: () => named,
    });
    expect(got).toMatchObject({
      selection: { kind: "table" },
      gaps: [{ code: "not_over_time" }],
    });
  });

  it("draws a table where the lines are too many, and says so", () => {
    expect(ask(make({ kind: "trend", rows: "f1" }))).toMatchObject({
      block: { table: { rows: "orders.channel" } },
      selection: { kind: "table" },
      gaps: [{ code: "not_over_time" }],
    });
  });

  it("says why a metric cannot be split, and draws nothing", () => {
    expect(ask(make({ metrics: ["m2"], rows: "f1" }))).toEqual({
      outcome: "none",
      gaps: [{ code: "not_split_by", metric: "cac", field: "Channel" }],
      open: [],
    });
  });

  it.each([
    ["an unknown metric", make({ metrics: ["m99"] })],
    ["two datasets", make({ metrics: ["m4", "m1"], rows: "f1" })],
    ["a table without rows", make({ rows: null })],
    ["tiles with rows", make({ kind: "kpi_tiles" })],
    [
      "five tiles",
      make({
        kind: "kpi_tiles",
        rows: null,
        metrics: ["m4", "m3", "m4", "m3", "m4"],
      }),
    ],
    ["no make", reply({})],
    ["an unknown block", reply({ outcome: "shown", block: "b9" })],
    [
      "a value the person did not type",
      { ...make({}), values: [{ field: "f2", typed: "France" }] },
    ],
    [
      "an unknown reference among what is missing",
      {
        ...make({}),
        missing: [
          { code: "not_measured" as const, metric: "m99", field: null },
        ],
      },
    ],
  ])("gives no answer for %s", (_, given) => {
    expect(ask(given)).toMatchObject({ outcome: "none" });
    expect(ask(given)).not.toHaveProperty("block");
  });
});

describe("resolve, what is called a part", () => {
  const missing = (
    code: Reply["missing"][number]["code"],
    field: string | null = null,
  ) => ({ code, metric: null, field });

  it("names a gap", () => {
    expect(
      ask({ ...make({}), missing: [missing("not_measured")] }),
    ).toMatchObject({ gaps: [{ code: "not_measured" }] });
  });

  it("drops a split the block does have, and nothing else", () => {
    const got = ask({
      ...make({}),
      whole: false,
      missing: [missing("something_else"), missing("not_split_by", "f2")],
    });
    expect(got.gaps).toEqual([{ code: "something_else" }]);
  });

  it("keeps a missing split of a metric that is not drawn", () => {
    const got = ask({
      ...make({ rows: "f1" }),
      whole: false,
      missing: [{ code: "not_split_by", metric: "m2", field: "f1" }],
    });
    expect(got.gaps).toEqual([
      { code: "not_split_by", metric: "cac", field: "Channel" },
    ]);
  });

  it("says another number is shown only when it is", () => {
    const instead = (metric: string, given: Reply = make({})) =>
      ask({
        ...given,
        whole: false,
        missing: [{ code: "not_measured", metric, field: null }],
      }).gaps;
    expect(instead("m4")).toEqual([{ code: "not_measured", metric: "net" }]);
    expect(instead("m2")).toEqual([{ code: "not_measured" }]);
    expect(instead("m4", reply({ outcome: "none" }))).toEqual([
      { code: "not_measured" },
    ]);
  });

  it("is a part when the reply says so and names nothing", () => {
    expect(ask({ ...make({}), whole: false }).gaps).toEqual([
      { code: "something_else" },
    ]);
  });

  it("keeps it as the reason when there is no answer", () => {
    expect(
      ask(reply({ outcome: "none", missing: [missing("something_else")] })),
    ).toEqual({
      outcome: "none",
      gaps: [{ code: "something_else" }],
      open: [],
    });
  });
});

describe("resolve, a block a page has", () => {
  const shown = (over: Partial<Reply> = {}) =>
    reply({ outcome: "shown", block: "b1", ...over });

  it("offers it at its place", () => {
    expect(ask(shown())).toMatchObject({
      outcome: "found",
      page: "management/overview",
      place: "0.1",
      key: "0123456789ab",
      filters: [],
      gaps: [],
    });
    expect(ask(shown())).not.toHaveProperty("opens");
  });

  it("carries the press that puts it on the split it chose", () => {
    const opens = { split: "orders.country", key: "table.orders.by" };
    const pressed = renderList(
      [
        {
          ...block,
          buttons: ["orders.channel", "orders.country"],
          choices: [
            {
              label: "Channel",
              field: "orders.channel",
              splitLabel: "Channel",
            },
            {
              label: "Market",
              field: "orders.country",
              splitLabel: "Country",
              opens,
            },
          ],
        },
      ],
      metrics,
    );
    const at = (choice: string | null) =>
      resolve(shown({ choice }), pressed, "sales by country", project);
    expect(at("c2")).toMatchObject({ choice: "orders.country", opens });
    expect(at(null)).not.toHaveProperty("opens");
  });

  it("sets the page's filter to a typed value", () => {
    expect(
      ask(
        shown({ values: [{ field: "f2", typed: "Denmark" }] }),
        "sales in Denmark",
      ),
    ).toMatchObject({
      filters: [{ field: "orders.country", values: ["DK"] }],
      gaps: [],
    });
  });

  it("counts only the split in view under split buttons", () => {
    const buttons = renderList(
      [
        {
          ...block,
          filters: [],
          splitBy: ["Channel", "Country"],
          buttons: ["orders.channel", "orders.country"],
          choices: [
            {
              label: "Channel",
              field: "orders.channel",
              splitLabel: "Channel",
            },
            { label: "Market", field: "orders.country", splitLabel: "Country" },
          ],
        },
      ],
      metrics,
    );
    const at = (choice: string | null) =>
      resolve(
        shown({
          choice,
          values: [{ field: "f2", typed: "Denmark" }],
        }),
        buttons,
        "sales in Denmark",
        project,
      ).gaps;
    expect(at(null)).toEqual([{ code: "not_narrowed", typed: "Denmark" }]);
    expect(at("c1")).toEqual([{ code: "not_narrowed", typed: "Denmark" }]);
    expect(at("c2")).toEqual([]);
  });

  it("opens on the first button even where the list does not offer it", () => {
    const unlisted = renderList(
      [
        {
          ...block,
          filters: [],
          splitBy: ["Country"],
          choices: [
            { label: "Market", field: "orders.country", splitLabel: "Country" },
          ],
          buttons: ["orders.email", "orders.country"],
        },
      ],
      metrics,
    );
    const got = resolve(
      shown({ values: [{ field: "f2", typed: "Denmark" }] }),
      unlisted,
      "sales in Denmark",
      project,
    );
    expect(got.gaps).toEqual([{ code: "not_narrowed", typed: "Denmark" }]);
  });

  it("says when it could not narrow to a value", () => {
    const unfiltered = renderList([{ ...block, filters: [] }], metrics);
    expect(
      resolve(
        shown({ values: [{ field: "f2", typed: "Denmark" }] }),
        unfiltered,
        "sales in Denmark",
        project,
      ),
    ).toMatchObject({ gaps: [{ code: "not_narrowed", typed: "Denmark" }] });
  });
});

describe("matchValue", () => {
  const field = {
    names: { meta_ads: "Meta Ads", google_ads: "Google Ads" },
    alsoCalled: { meta_ads: ["Facebook", "Instagram"] },
  };

  it("matches a name, another word or the stored value, in any case", () => {
    for (const typed of ["meta ads", " FACEBOOK ", "meta_ads"])
      expect(matchValue(typed, field)?.value).toBe("meta_ads");
  });

  it("reads a stored underscore as a space", () => {
    expect(matchValue("paid search", { listed: ["paid_search"] })?.value).toBe(
      "paid_search",
    );
  });

  it("guesses nothing", () => {
    expect(matchValue("face", field)).toBeNull();
    expect(matchValue("x", { listed: ["X", "x"] })).toBeNull();
  });
});

describe("readReply", () => {
  it("takes the shape and nothing else", () => {
    expect(readReply(reply({}))).not.toBeNull();
    expect(readReply({ ...reply({}), script: "alert(1)" })).toBeNull();
    expect(
      readReply({
        ...make({}),
        make: { kind: "custom", metrics: [], rows: null, columns: null },
      }),
    ).toBeNull();
    expect(
      readReply(make({ metrics: Array.from({ length: 100 }, () => "m1") })),
    ).toBeNull();
  });
});
