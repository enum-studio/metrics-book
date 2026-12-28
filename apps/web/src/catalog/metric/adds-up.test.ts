import { expect, it } from "vitest";
import { amountsOf, joinOf, stillArriving, sumOf, type Sum } from "./adds-up";

type Of = Parameters<typeof sumOf>[0];
const none: Of["built_from"] = { anchors: [], truncated: false };
const child = (metric: string, sign: 1 | -1 = 1, dataset = "shop") => ({
  visible: true as const,
  dataset,
  metric,
  label: metric.toUpperCase(),
  sign,
  date: null,
});
const tree = (
  operator: "sum" | "product" | "ratio",
  children: NonNullable<Of["tree_edges"]>[number]["children"],
): Of => ({
  name: "total",
  dataset: "shop",
  built_from: none,
  tree_edges: [{ operator, children }],
});
const nameOf = (_: string, metric: string) => metric.toUpperCase();
const made = (of: Of): Sum => {
  const sum = sumOf(of, nameOf);
  if (!sum) throw new Error("no equation");
  return sum;
};
const read = (
  value: string | number | null,
  to = "2026-12-26",
  from = "2026-01-01",
) => ({
  from,
  to,
  format: "#,##0",
  headline: {
    value: value === null ? null : String(value),
    comparison: null,
    change: null,
    verdict: null,
  },
});
const amounts = (
  sum: Sum,
  own: ReturnType<typeof read> | undefined,
  ...answers: (ReturnType<typeof read> | undefined)[]
) => amountsOf(sum, own, answers)?.terms.map((term) => term.value) ?? null;

const net = made(tree("sum", [child("sales"), child("refunds", -1)]));

it("calls a term what the rest of the page calls it, else by its label", () => {
  const terms = (short?: string) =>
    sumOf(tree("sum", [child("sales"), child("fees")]), () => short)?.terms.map(
      (term) => term.name,
    );
  expect(terms("Sales")).toEqual(["Sales", "Sales"]);
  expect(terms()).toEqual(["SALES", "FEES"]);
});

it("writes a sum with a minus, and proves its amounts", () => {
  expect(net.terms.map((term) => [term.name, term.sign])).toEqual([
    ["SALES", 1],
    ["REFUNDS", -1],
  ]);
  expect(net.share).toBe(false);
  expect([joinOf(net, 0), joinOf(net, 1)]).toEqual(["", "\u2212"]);
  expect(amounts(net, read(800), read(1000), read(200))).toEqual([1000, 200]);
  const lossFirst = made(tree("sum", [child("cost", -1), child("sales")]));
  expect([joinOf(lossFirst, 0), joinOf(lossFirst, 1)]).toEqual(["\u2212", "+"]);
});

it("writes a product and a ratio, where a sign means nothing", () => {
  const product = made(tree("product", [child("orders"), child("aov", -1)]));
  expect(product.terms.map((term) => term.sign)).toEqual([1, 1]);
  expect(joinOf(product, 1)).toBe("\u00d7");
  expect(amounts(product, read(5000), read(100), read(50))).toEqual([100, 50]);
  const ratio = made(tree("ratio", [child("sales"), child("orders")]));
  expect(joinOf(ratio, 1)).toBe("\u00f7");
  expect(amounts(ratio, read(50), read(5000), read(100))).toEqual([5000, 100]);
  expect(amounts(ratio, read(50), read(5000), read(0))).toBeNull();
});

const anchor = (name: string) => ({
  id: `metric:shop.${name}`,
  name,
  label: null,
  kind: "metric" as const,
  summary: "",
  aliases: [],
  from_template: false,
});
const variance: Of = {
  name: "plan_variance_of_sales",
  dataset: "shop",
  built_from: {
    anchors: [anchor("sales"), anchor("plan_sales")],
    truncated: false,
  },
};

it("writes a plan variance as the metric less its plan, with the share and the gap", () => {
  const sum = made(variance);
  expect(sum.share).toBe(true);
  expect(sum.terms.map((term) => [term.metric, term.sign])).toEqual([
    ["sales", 1],
    ["plan_sales", -1],
  ]);
  expect(amountsOf(sum, read(-0.1), [read(900), read(1000)])).toEqual({
    terms: [
      { value: 900, format: "#,##0" },
      { value: 1000, format: "#,##0" },
    ],
    gap: -100,
  });
  expect(amounts(sum, read(0.1), read(900), read(1000))).toBeNull();
  expect(amounts(sum, read(0), read(900), read(0))).toBeNull();
  // A share is never filled in from what the other term leaves.
  expect(
    amounts(sum, read(-0.1), read(900), read(1000, "2026-12-10")),
  ).toBeNull();
});

it("gives no equation when a term is not visible to the reader", () => {
  expect(
    sumOf(
      tree("sum", [child("sales"), { visible: false }, child("fees")]),
      nameOf,
    ),
  ).toBeUndefined();
  expect(sumOf(tree("product", [{ visible: false }]), nameOf)).toBeUndefined();
  // The plan is not among what the reader may see, or has no name for them.
  expect(
    sumOf(
      {
        ...variance,
        built_from: { anchors: [anchor("sales")], truncated: false },
      },
      nameOf,
    ),
  ).toBeUndefined();
  expect(
    sumOf(variance, (_, metric) =>
      metric === "plan_sales" ? undefined : metric,
    ),
  ).toBeUndefined();
});

it("gives no equation for a hidden definition, one term or too many", () => {
  const visible = tree("sum", [child("sales"), child("refunds", -1)]);
  expect(
    sumOf({ ...visible, definition_hidden: true }, nameOf),
  ).toBeUndefined();
  expect(
    sumOf({ ...variance, definition_hidden: true }, nameOf),
  ).toBeUndefined();
  expect(sumOf(tree("sum", [child("sales")]), nameOf)).toBeUndefined();
  expect(
    sumOf(
      tree(
        "sum",
        ["a", "b", "c", "d", "e", "f"].map((m) => child(m)),
      ),
      nameOf,
    ),
  ).toBeUndefined();
  expect(
    sumOf({ name: "sales", dataset: "shop", built_from: none }, nameOf),
  ).toBeUndefined();
});

it("gives a term read to an earlier day what the others leave", () => {
  const early = read(150, "2026-12-10");
  expect(amounts(net, read(800), read(1000), early)).toEqual([1000, 200]);
  // A period in days is moved back whole, so its first day is earlier too.
  const days = read(800, "2026-12-26", "2026-09-28");
  const sales = read(1000, "2026-12-26", "2026-09-28");
  const refunds = read(150, "2026-12-12", "2026-09-14");
  expect(amounts(net, days, sales, refunds)).toEqual([1000, 200]);
  expect(stillArriving(net, days, [sales, refunds])?.from).toBe("2026-12-13");
  // So is one in months, where the days still open reach into a new month.
  const months = read(150, "2026-11-28", "2025-12-01");
  expect(amounts(net, read(800), read(1000), months)).toEqual([1000, 200]);
  // More would have to be taken off than there is: the amounts prove nothing.
  expect(amounts(net, read(1200), read(1000), early)).toBeNull();
  // Not for a term that was not read at all, nor for two of them.
  expect(amounts(net, read(800), read(1000), undefined)).toBeNull();
  expect(amounts(net, read(800), read(1000, "2026-12-10"), early)).toBeNull();
  const product = made(tree("product", [child("orders"), child("aov")]));
  expect(
    amounts(product, read(5000), read(100), read(50, "2026-12-10")),
  ).toBeNull();
});

it("never works out an amount the reader's own read may have been narrowed to", () => {
  // Another dataset has row rules of its own: this reader's refunds may be
  // fewer than the metric counts, so what is left is not theirs to see.
  const apart = made(
    tree("sum", [child("sales"), child("refunds", -1, "service")]),
  );
  const early = read(150, "2026-12-10");
  expect(amounts(apart, read(800), read(1000), early)).toBeNull();
  expect(stillArriving(apart, read(800), [read(1000), early])).toBeUndefined();
  // Nor where it is another term that a rule may narrow: the rest would tell.
  const besideFees = made(
    tree("sum", [
      child("sales"),
      child("fees", -1, "service"),
      child("refunds", -1),
    ]),
  );
  expect(
    amounts(besideFees, read(800), read(1000), read(10), early),
  ).toBeNull();
  // Read for the same days it is the reader's own number, and shows.
  expect(amounts(apart, read(800), read(1000), read(200))).toEqual([1000, 200]);
  // No value, fewer days at the start, or a value of its own that does not
  // add up: nothing is filled in.
  for (const own of [
    read(null),
    read(null, "2026-12-10"),
    read(150, "2026-12-10", "2026-02-01"),
    read(150),
  ])
    expect(amounts(net, read(800), read(1000), own)).toBeNull();
});

it("shows no amounts that do not add up, or that are missing a value", () => {
  expect(amounts(net, read(800), read(1000), read(300))).toBeNull();
  // Floating point may miss by a hair, and nothing else may.
  expect(amounts(net, read(0.1), read(0.3), read(0.2))).toEqual([0.3, 0.2]);
  expect(amounts(net, read(800), read(1001), read(200))).toBeNull();
  expect(amounts(net, read(8000), read(1000000), read(987100))).toBeNull();
  expect(amounts(net, read(null), read(1000), read(200))).toBeNull();
  expect(amounts(net, undefined, read(1000), read(200))).toBeNull();
  expect(amounts(net, read(800), read(null), read(null))).toBeNull();
});

it("says from which day a term taken off can still change", () => {
  const sum = made(
    tree("sum", [child("sales"), child("refunds", -1), child("returns", -1)]),
  );
  const own = read(700);
  expect(
    stillArriving(sum, own, [
      read(1000, "2026-11-01"),
      read(200, "2026-12-10"),
      read(100, "2026-11-30"),
    ]),
  ).toMatchObject({ from: "2026-12-01", term: { metric: "returns" } });
  // A term added on, one read to the same day and one not read say nothing.
  expect(
    stillArriving(sum, own, [read(1000, "2026-11-01"), own, undefined]),
  ).toBeUndefined();
  expect(stillArriving(sum, undefined, [])).toBeUndefined();
  expect(stillArriving(undefined, own, [])).toBeUndefined();
  expect(
    stillArriving(made(variance), own, [own, read(1, "2026-12-01")]),
  ).toBeUndefined();
});
