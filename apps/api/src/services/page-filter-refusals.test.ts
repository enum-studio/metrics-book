import { describe, expect, it } from "vitest";
import {
  refuseOtherCurrency,
  refuseUnfiltered,
  refuseUnreadFilters,
  refuseUnusedParameter,
} from "./page-filter-refusals.js";
import type { PageFilterDefinition } from "./pages.js";

const definitions: PageFilterDefinition[] = [
  { name: "period", kind: "period", default: "month_to_date" },
  { name: "compare", kind: "compare", default: "prior_period" },
  { name: "country", kind: "dimension", dimension: "customers.country_code" },
  { name: "currency", kind: "currency", default: "EUR" },
  // The shell has it; this page leaves it out.
  { name: "channel", kind: "dimension", dimension: "orders.channel" },
];
const page = {
  filters: ["period", "compare", "country", "currency"],
  filter_definitions: definitions,
  days: { today: "2026-12-29" },
};
type Search = Record<string, string | string[]>;
const caught = (run: () => void): unknown => {
  try {
    run();
    return null;
  } catch (error) {
    return error;
  }
};
const refusal = (search: Search, on = page) =>
  caught(() => {
    refuseUnreadFilters(on, search, "monday");
  });

const PERIOD_RULE =
  "period is one of today, yesterday, week_to_date, month_to_date, quarter_to_date, year_to_date, last_7_days, last_30_days, last_month, last_quarter, last_year. It takes no dates.";

describe("a filter the page cannot read", () => {
  it("is refused by name, with the names the page takes and a call that works", () => {
    expect(refusal({ nonsense: "x" })).toMatchObject({
      status: 400,
      code: "pages.filter_not_offered",
      message: "This page has no filter named nonsense.",
      field: "filters.nonsense",
      value: "x",
      rule: "This page takes the filters period, compare, country, currency.",
      suggestion:
        'Use one of those names, such as filters: {"period":"last_month"}, or query the metric with the filter you need.',
    });
  });

  it("is refused where the project has it and this page does not list it", () => {
    expect(refusal({ channel: ["web"] })).toMatchObject({
      code: "pages.filter_not_offered",
      field: "filters.channel",
    });
    expect(
      refusal({ period: "last_month" }, { ...page, filters: [] }),
    ).toMatchObject({
      rule: "This page takes no filters.",
      suggestion:
        "Leave filters out, or query the metric with the filter you need.",
    });
  });

  it.each(["customers.country_code", "country_code", "Country"])(
    "names the filter %s stands for",
    (key) => {
      expect(refusal({ [key]: ["DK"] })).toMatchObject({
        suggestion: 'Pass filters: {"country":["<value>"]}.',
      });
    },
  );

  it("repeats no more than a little of a long name or value", () => {
    const long = "x".repeat(1024);
    const error = refusal({ [long]: long }) as Record<string, string>;
    for (const text of [error.message, error.field, error.value])
      expect(text?.length).toBeLessThan(130);
  });
});

describe("a period or comparison the page has no name for", () => {
  it("is refused with every name there is", () => {
    expect(refusal({ period: "fortnight" })).toMatchObject({
      status: 400,
      code: "pages.filter_value_unknown",
      message: 'The filter period has no period "fortnight".',
      field: "filters.period",
      value: "fortnight",
      rule: PERIOD_RULE,
      suggestion:
        'Pass filters: {"period":"last_month"}. For any other days, query the metric with a filter on its date.',
    });
  });

  it.each([
    ["last month", "last_month"],
    ["Last-Month", "last_month"],
    ["previous month", "last_month"],
    ["this month", "month_to_date"],
    ["YTD", "year_to_date"],
    ["last 30 days", "last_30_days"],
    // Days that are a period's own, however the range is written.
    ["2026-11-01 to 2026-11-30", "last_month"],
    ["2026-11-01/2026-11-30", "last_month"],
    ["2026-11-01..2026-11-30", "last_month"],
    ["2026-11", "last_month"],
    ["2026-07-01 - 2026-09-30", "last_quarter"],
    ["2026-12-01 to 2026-12-29", "month_to_date"],
  ])("%s is refused with %s to send", (given, period) => {
    expect(refusal({ period: given })).toMatchObject({
      code: "pages.filter_value_unknown",
      value: given,
      suggestion: `Pass filters: {"period":"${period}"}.`,
    });
  });

  it("is refused with last month for its days, also on the first of a month", () => {
    const first = { ...page, days: { today: "2026-12-01" } };
    expect(
      refusal({ period: "2026-11-01 to 2026-11-30" }, first),
    ).toMatchObject({ suggestion: 'Pass filters: {"period":"last_month"}.' });
  });

  it("is refused where the days are no period's, and for two dates in a list", () => {
    for (const given of ["2026-10-01 to 2026-10-31", "2026-10", "2026-13"])
      expect(refusal({ period: given })).toMatchObject({
        suggestion: expect.stringContaining("For any other days") as string,
      });
    expect(refusal({ period: ["2026-11-01", "2026-11-30"] })).toMatchObject({
      value: "2026-11-01, 2026-11-30",
      suggestion: 'Pass filters: {"period":"last_month"}.',
    });
  });

  it.each([
    ["last year", "prior_year"],
    ["previous_period", "prior_period"],
  ])("%s as a comparison is refused with %s to send", (given, compare) => {
    expect(refusal({ compare: given })).toMatchObject({
      message: `The filter compare has no comparison "${given}".`,
      rule: "compare is one of prior_period, prior_year, none.",
      suggestion: `Pass filters: {"compare":"${compare}"}.`,
    });
  });
});

it("lets through what the page reads, and what names a block", () => {
  const searches: Search[] = [
    {},
    { period: "last_month", compare: "none", country: ["DK", "SE"] },
    // A list of one, as a dimension's value is sent.
    { period: ["last_month"], compare: ["prior_year"] },
    // Cleared: the period's default and every country.
    { period: "", compare: [], country: [] },
    // These are refused by the block they name, or keep only the map's place.
    {
      "trend.net_sales.grain": "week",
      "table.orders.country.by": "orders.campaign",
      "table.0.1.open": ["DK"],
      "table.0.1.sort": "net_sales",
      map_place: "Aarhus",
    },
  ];
  for (const search of searches) expect(refusal(search)).toBeNull();
});

it("refuses an entity for a page that is about none", () => {
  const entity = { name: "product", dimension: "products.id", value: "P-1" };
  expect(
    caught(() => {
      refuseUnusedParameter({ parameter: null }, "P-1");
    }),
  ).toMatchObject({
    status: 400,
    code: "pages.parameter_unused",
    field: "parameter",
    value: "P-1",
  });
  refuseUnusedParameter({ parameter: null }, undefined);
  refuseUnusedParameter({ parameter: entity }, "P-1");
});

it("refuses filters for the list of pages and for a page of the book", () => {
  expect(
    caught(() => {
      refuseUnfiltered({ filters: { period: "last_month" } }, undefined);
    }),
  ).toMatchObject({
    code: "pages.filter_not_offered",
    message: "The list of pages takes no filters.",
    value: "period",
  });
  expect(
    caught(() => {
      refuseUnfiltered({ parameter: "P-1" }, "book");
    }),
  ).toMatchObject({
    code: "pages.parameter_unused",
    message: "book takes no parameter.",
  });
  refuseUnfiltered({ filters: {} }, "book");
  refuseUnfiltered({}, undefined);
});

it("refuses text that would call the page's amounts by another currency", () => {
  const text = (search: Search) =>
    caught(() => {
      refuseOtherCurrency(page, search);
    });
  expect(text({ currency: "USD" })).toMatchObject({
    code: "pages.filter_value_unknown",
    message: "The page's numbers are not converted to USD.",
    suggestion: 'Pass filters: {"currency":"EUR"}, or leave currency out.',
  });
  expect(text({ currency: ["EUR"] })).toBeNull();
  expect(text({ currency: "" })).toBeNull();
  expect(text({})).toBeNull();
});
