import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import type { AlertPreview } from "./alert-preview-data";
import {
  counted,
  inPeriod,
  latestFigure,
  latestName,
  numbers,
  ruleSentence,
  type MetricFacts,
  messageLimitText,
} from "./alert-words";

const FACTS: MetricFacts = {
  name: "shop.returns",
  label: "Return rate",
  format: "0.0%",
  fields: ["orders.country"],
  dated: true,
  fieldName: (field) => (field === "orders.country" ? "country" : field),
};
const percent = numbers("0.0%", DEFAULT_NUMBER_BRAND);

type Rule = Parameters<typeof ruleSentence>[0];
it.each<[Rule, string]>([
  [
    {
      metric: "shop.returns",
      when: { above: 0.1 },
      grain: "month",
      by: "orders.country",
    },
    "Return rate above 10.0% in a month, for each country",
  ],
  [
    {
      metric: "shop.returns",
      when: { change: "-15%", against: "prior_period" },
      grain: "week",
      filters: [{ field: "orders.country", values: ["DK", "SE"] }],
    },
    "Return rate of DK and SE down 15% on the week before",
  ],
  [
    {
      metric: "shop.returns",
      when: { change: "±20%", against: "prior_year" },
      grain: "month",
    },
    "Return rate changes by 20% on the same month last year",
  ],
  [
    {
      metric: "shop.returns",
      when: { below: 0.3, at_least: 0.1 },
      grain: "day",
    },
    "Return rate between 10.0% and 30.0% in a day",
  ],
])("says a rule in one sentence: %j", (rule, said) => {
  expect(ruleSentence(rule, FACTS, percent.value)).toBe(said);
});

it("names a split by the metric's own breakdown and counts in English", () => {
  expect(counted(1, "country")).toBe("1 country");
  expect(counted(3, "country")).toBe("3 countries");
  expect(counted(2, "channel")).toBe("2 channels");
});

it("names the latest period as a person says it", () => {
  const now = new Date("2026-12-18T09:00:00Z");
  expect(latestName("month", "2026-11-01", now)).toBe("November");
  expect(latestName("month", "2025-11-01", now)).toBe("November 2025");
  expect(latestName("week", "2026-12-07", now)).toBe("last week");
  expect(latestName("day", "2026-12-17", now)).toBe("yesterday");
  expect(inPeriod("November")).toBe("in November");
  expect(inPeriod("last week")).toBe("last week");
  expect(inPeriod("yesterday")).toBe("yesterday");
});

it("headlines the latest change, or no number when the metric is masked", () => {
  const preview = {
    masked: false,
    rule: { by: null },
    periods: [{ start: "2026-11-01", end: "2026-11-30", value: "80", over: 1 }],
    latest: { groups: [{ change: -0.2 }] },
  } as unknown as AlertPreview;
  const when = { change: "-15%", against: "prior_period" } as const;
  expect(latestFigure(preview, when, "value", percent)).toEqual({
    text: "-20%",
    over: true,
  });
  expect(
    latestFigure({ ...preview, masked: true }, when, "value", percent),
  ).toBeNull();
});

it("says a limit for each Slack channel only where the alert posts in one", () => {
  const limit = { count: 3, per: "week" } as const;
  expect(messageLimitText(limit, "each person", true)).toBe(
    "Sends each person at most 3 emails and 3 Slack messages a week, and at most 3 messages a week in each Slack channel. Metrics Book still shows everything.",
  );
  expect(messageLimitText(limit, "each person")).not.toContain("channel");
});
