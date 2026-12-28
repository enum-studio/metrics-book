import { expect, it } from "vitest";
import {
  cutOutsideLinks,
  METRIC_LINK,
  metricLinks,
  metricLinkWords,
  metricOfAddress,
  namedReferences,
} from "./references.js";

const names: Record<string, string> = {
  number_of_memberships_sold: "Memberships sold",
};
const named = (key: string) => names[key];

it("reads a reference as the name it is given, else as its key in words", () => {
  expect(
    namedReferences("Share of [[number_of_memberships_sold]] renewed.", named),
  ).toBe("Share of Memberships sold renewed.");
  expect(namedReferences("Sum of [[net_sales]] and [1] more.", named)).toBe(
    "Sum of Net sales and [1] more.",
  );
});

it("reads a reference a cut left open at the end, and nothing else as one", () => {
  expect(namedReferences("Every sale in [[number_of_member", named)).toBe(
    "Every sale in Number of member",
  );
  expect(namedReferences("Every sale in [[orders]", named)).toBe(
    "Every sale in Orders",
  );
  expect(namedReferences("Every sale in [[sales.", named)).toBe(
    "Every sale in Sales",
  );
  expect(namedReferences("Mid [[orders] text", named)).toBe(
    "Mid [[orders] text",
  );
  expect(namedReferences("A [[ ]] gap and [x]", named)).toBe("A  gap and [x]");
});

it("reads a qualified key by its own name, not its path", () => {
  expect(
    namedReferences("See [[template:ecommerce@1/metric:net_sales]].", named),
  ).toBe("See Net sales.");
  expect(namedReferences("See [[sales.net_sales]].", named)).toBe(
    "See Net sales.",
  );
});

it("leaves what the api withheld as it says it", () => {
  expect(namedReferences("Orders less another metric.", named)).toBe(
    "Orders less another metric.",
  );
});

const NET = "/catalog/metrics/sales/net_sales";

it("reads a link to a metric as its own words", () => {
  expect(namedReferences(`Less [the net](${NET}), by day.`, named)).toBe(
    "Less the net, by day.",
  );
  // Words a file wraps read on one line, and end no sentence.
  expect(metricLinkWords(`Less [the\n  net excl. VAT](${NET}).`)).toBe(
    "Less the net excl. VAT.",
  );
  // A link to anything else is not a metric's, and keeps its address.
  for (const other of [
    "See [churn](/catalog/terms/term:churn).",
    "See [all metrics](/catalog/metrics).",
    `See ![a picture](${NET}).`,
  ])
    expect(namedReferences(other, named)).toBe(other);
});

it("shows neither brackets nor an address of a link a cut left open", () => {
  const text = `Less [the net sales](${NET}`;
  for (let at = "Less [t".length; at <= text.length; at++) {
    const shown = namedReferences(text.slice(0, at), named);
    if (at === text.indexOf("]") + 1) continue;
    expect(shown, text.slice(0, at)).toMatch(/^Less [a-z ]+$/u);
  }
  expect(namedReferences(text, named)).toBe("Less the net sales");
  // Another link's address, a number and a range are no metric's link.
  for (const other of [
    "See [churn](/catalog/terms/te",
    "As said in [1",
    "Open for [0, 30) days",
  ])
    expect(namedReferences(other, named)).toBe(other);
});

it("takes one spelling of a link to a metric and no other", () => {
  expect(metricLinks(`A [b c](${NET}) and [d](/catalog/metrics/x/y).`)).toEqual(
    [
      {
        at: 2,
        written: `[b c](${NET})`,
        words: "b c",
        dataset: "sales",
        metric: "net_sales",
      },
      {
        at: expect.any(Number) as number,
        written: "[d](/catalog/metrics/x/y)",
        words: "d",
        dataset: "x",
        metric: "y",
      },
    ],
  );
  for (const other of [
    `[](${NET})`,
    `[ ](${NET})`,
    `![a](${NET})`,
    `\\[a](${NET})`,
    `[a\\](${NET})`,
    `[a [b] c](${NET})`,
    `[a\n\nb](${NET})`,
    `[a\r\n\r\nb](${NET})`,
    `[a] (${NET})`,
    `[a]( ${NET})`,
    `[a](<${NET}>)`,
    `[a](${NET} "title")`,
    `[a](${NET}/)`,
    `[a](${NET}/values)`,
    `[a](${NET}?by=x)`,
    `[a](${NET}#x)`,
    `[a](https://example.com${NET})`,
    `[a](${NET.toUpperCase()})`,
    "[a](/catalog/metrics/sales/net%5Fsales)",
    "[a](/catalog/metrics/sales/net\\_sales)",
    "[a](/catalog/metrics/sales)",
    "[a][b]",
  ])
    expect(metricLinks(other), other).toEqual([]);
  expect(metricOfAddress(NET)).toEqual({
    dataset: "sales",
    metric: "net_sales",
  });
  for (const other of [`${NET}/`, `${NET}/values`, `x${NET}`, `${NET}\n`])
    expect(metricOfAddress(other), other).toBeUndefined();
  expect(new RegExp(`^${METRIC_LINK}:`, "u").test(`[a](${NET}): why`)).toBe(
    true,
  );
});

it("reads a long text of open brackets in linear time", () => {
  for (const token of ["[", "[a ", "[[a ", "[a](", `[a](${NET} `, "[a\n"]) {
    const text = token.repeat(200_000);
    const started = performance.now();
    namedReferences(text);
    metricLinks(text);
    expect(performance.now() - started, token).toBeLessThan(2000);
  }
  const one = `[${"a".repeat(1_000_000)}]`;
  const started = performance.now();
  expect(namedReferences(one)).toBe(one);
  expect(performance.now() - started).toBeLessThan(2000);
});

it("ends no sentence inside a link's words", () => {
  const first = (text: string) => /^.*?[.!?](?=\s|$)/su.exec(text)?.[0] ?? text;
  const link = "[Net sales excl. VAT](/catalog/metrics/orders/net_sales)";
  expect(cutOutsideLinks(`Gets ${link} a day. More.`, first)).toBe(
    "Gets Net sales excl. VAT a day.",
  );
  expect(
    cutOutsideLinks("See [this vs.](/catalog/metrics/a/b) that.", first),
  ).toBe("See this vs. that.");
});

it.each([
  "[0, 30) days",
  "[start, end)",
  "[start_date, end_date)",
  "[2026-01-01, 2026-02-01)",
  "[day 1, day 30)",
])("keeps the bracket of the range %s", (range) => {
  expect(namedReferences(`In ${range}, by day.`)).toBe(`In ${range}, by day.`);
  expect(namedReferences(`In ${range}`)).toBe(`In ${range}`);
});

it("joins no two words by a mark the text holds itself", () => {
  expect(cutOutsideLinks("The mar\ue000gin is.", (text) => text)).toBe(
    "The mar gin is.",
  );
});

it("reads long runs of spaces in linear work", () => {
  const words = `a${" ".repeat(200_000)}b`;
  const text = `[${words}](/catalog/metrics/orders/net_sales)`;
  const started = performance.now();
  metricLinkWords(text);
  namedReferences(text);
  expect(performance.now() - started).toBeLessThan(1000);
});
