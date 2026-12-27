import { formatDifference, type NumberBrand } from "@metrics-book/charts";
import { shownName } from "../../shell/text";
import type { Values } from "../values/queries";
import type { Metric } from "./queries";

/** One metric a metric is worked out from. */
export type Term = {
  dataset: string;
  metric: string;
  name: string;
  sign: 1 | -1;
  /** In the metric's own dataset, so the same row rules narrow both. */
  sameRows: boolean;
};
/** How a metric is worked out from others: its equation, as the page draws it. */
export type Sum = {
  operator: "sum" | "product" | "ratio";
  terms: readonly Term[];
  /** The metric is the gap between its two terms as a share of the second one. */
  share: boolean;
};

/** More terms than this read better as words than as an equation. */
const TERMS_MAX = 5;
const PLAN_GAP = "plan_variance_of_";

/**
 * The equation of a metric, from what the catalog says of it: the metric tree's
 * first edge, or for a plan variance the metric less its plan. Undefined where
 * there is none, or where a term is not visible to this reader.
 */
export function sumOf(
  metric: Pick<
    Metric,
    "name" | "dataset" | "tree_edges" | "built_from" | "definition_hidden"
  >,
  nameOf: (dataset: string, metric: string) => string | undefined,
): Sum | undefined {
  if (metric.definition_hidden === true) return undefined;
  const edge = metric.tree_edges?.[0];
  if (edge !== undefined) {
    const terms = edge.children.flatMap((child): Term[] =>
      child.visible
        ? [
            {
              dataset: child.dataset,
              metric: child.metric,
              name: shownName(child, child.metric),
              sign: edge.operator === "sum" && child.sign === -1 ? -1 : 1,
              sameRows: child.dataset === metric.dataset,
            },
          ]
        : [],
    );
    return terms.length === edge.children.length &&
      terms.length > 1 &&
      terms.length <= TERMS_MAX
      ? { operator: edge.operator, terms, share: false }
      : undefined;
  }
  if (!metric.name.startsWith(PLAN_GAP)) return undefined;
  const actual = metric.name.slice(PLAN_GAP.length);
  const terms = [actual, `plan_${actual}`].flatMap((name, index): Term[] => {
    const id = metric.built_from.anchors.find(
      (anchor) => anchor.name === name,
    )?.id;
    const dataset = id?.slice("metric:".length, -(name.length + 1));
    const named = dataset === undefined ? undefined : nameOf(dataset, name);
    return dataset === undefined || named === undefined
      ? []
      : [
          {
            dataset,
            metric: name,
            name: named,
            sign: index === 0 ? 1 : -1,
            sameRows: dataset === metric.dataset,
          },
        ];
  });
  return terms.length === 2
    ? { operator: "sum", terms, share: true }
    : undefined;
}

type Answer = Pick<Values, "from" | "to" | "headline" | "format">;
export type Amounts = {
  terms: readonly { value: number; format: string | null }[];
  /** A plan variance's gap, in the unit of its terms. */
  gap?: number;
};

const daysBetween = (from: string, to: string) =>
  Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10));
/**
 * Whether a term is read to an earlier day only because it is not final yet: a
 * period in months keeps its first day, one in days is moved back whole.
 */
const isEarly = (
  term: Term | undefined,
  own: Pick<Answer, "from" | "to">,
  answer: Answer | undefined,
) =>
  term?.sameRows === true &&
  answer !== undefined &&
  answer.headline.value !== null &&
  answer.to < own.to &&
  (answer.from === own.from ||
    daysBetween(answer.from, own.from) === daysBetween(answer.to, own.to));

/** Values are not rounded when they are read, so only floating point may miss. */
const CLOSE = 1e-6;
const numberOf = (answer: Answer | undefined) =>
  answer?.headline.value == null ? null : Number(answer.headline.value);

/**
 * The equation's amounts over the metric's own days, or null while they do not
 * prove it: the page then shows the names alone. A term that is not final yet,
 * such as refunds that still arrive, answers fewer days. Where it is the only
 * one of a sum, its amount is what the others leave, which is what the metric
 * counted for it. That is worked out only within the metric's own dataset: a
 * row rule on another one may show this reader fewer of the term's rows than
 * the metric counts.
 */
export function amountsOf(
  sum: Sum,
  own: Answer | undefined,
  answers: readonly (Answer | undefined)[],
): Amounts | null {
  const result = numberOf(own);
  if (own === undefined || result === null) return null;
  const values = answers.map((answer) =>
    answer?.from === own.from && answer.to === own.to ? numberOf(answer) : null,
  );
  const missing = values.flatMap((value, index) =>
    value === null ? [index] : [],
  );
  const signed = (list: readonly (number | null)[]) =>
    sum.terms.reduce(
      (total, term, index) => total + term.sign * (list[index] ?? 0),
      0,
    );
  const [left] = missing;
  if (
    sum.operator === "sum" &&
    !sum.share &&
    missing.length === 1 &&
    left !== undefined &&
    isEarly(sum.terms[left], own, answers[left])
  ) {
    const rest = (result - signed(values)) * (sum.terms[left]?.sign ?? 1);
    if (rest < 0) return null;
    values[left] = rest;
  } else if (left !== undefined) return null;
  const known = values.map((value) => value ?? 0);
  const [first = 0, second = 0] = known;
  const worked = sum.share
    ? second === 0
      ? null
      : signed(known) / Math.abs(second)
    : sum.operator === "sum"
      ? signed(known)
      : sum.operator === "product"
        ? known.reduce((total, value) => total * value, 1)
        : second === 0
          ? null
          : first / second;
  const size = Math.max(
    Math.abs(result),
    sum.operator === "sum" && !sum.share ? Math.max(...known.map(Math.abs)) : 0,
  );
  if (worked === null || Math.abs(worked - result) > CLOSE * size) return null;
  return {
    terms: known.map((value, index) => ({
      value,
      format: answers[index]?.format ?? null,
    })),
    ...(sum.share && { gap: signed(known) }),
  };
}

/** The sign between two terms, as an equation writes it. */
export const joinOf = (sum: Sum, index: number) =>
  index === 0
    ? sum.terms[0]?.sign === -1
      ? "\u2212"
      : ""
    : sum.operator === "product"
      ? "\u00d7"
      : sum.operator === "ratio"
        ? "\u00f7"
        : sum.terms[index]?.sign === -1
          ? "\u2212"
          : "+";

export const gapText = (
  gap: number,
  format: string | null,
  brand: NumberBrand,
) => formatDifference(gap, format, brand);

const dayAfter = (day: string) =>
  new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

/**
 * The first day a term taken off can still change, and which one: the term is
 * read to an earlier day than the metric itself (`matures_after_days`).
 */
export function stillArriving(
  sum: Sum | undefined,
  own: Pick<Values, "to"> | undefined,
  answers: readonly (Pick<Values, "to"> | undefined)[],
): { from: string; term: Term } | undefined {
  if (sum === undefined || own === undefined || sum.share) return undefined;
  return sum.terms
    .flatMap((term, index) => {
      const to = answers[index]?.to;
      return term.sign === -1 &&
        term.sameRows &&
        to !== undefined &&
        to < own.to
        ? [{ from: dayAfter(to), term }]
        : [];
    })
    .sort((left, right) => left.from.localeCompare(right.from))[0];
}
