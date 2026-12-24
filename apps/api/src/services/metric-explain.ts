import {
  guideRanges,
  metricKey,
  rangeFilter,
  type Range,
} from "@metrics-book/charts/page-filters";
import type { Principal } from "../access/principal.js";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import { readBookValues } from "./book-values.js";
import type { CatalogService, MetricEdgeTerm, MetricEdges } from "./catalog.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import { numeric } from "./metric-values-data.js";
import type { QueryService } from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import { ServiceError } from "./service-error.js";

/** The page's range, and the range it compares with (null for none). */
export type ExplainRanges = { current: Range; comparison: Range | null };
/** The dates an answer read, so a screen shows them without computing them. */
export type ExplainPeriod = {
  from: string;
  to: string;
  comparison_from: string | null;
  comparison_to: string | null;
};
export const explainPeriod = (ranges: ExplainRanges): ExplainPeriod => ({
  from: ranges.current.start,
  to: ranges.current.end,
  comparison_from: ranges.comparison?.start ?? null,
  comparison_to: ranges.comparison?.end ?? null,
});
/** A guide's default (G4): 90 days to the metrics' last complete day against the same days a year before. */
export async function guideExplainRanges(
  days: DataDaysReader,
  refs: readonly { dataset: string; metric: string }[],
): Promise<ExplainRanges> {
  const named = refs.map((ref) => metricKey(ref));
  const { range, comparison } = guideRanges(
    await days.read({
      datasets: new Set(refs.map(({ dataset }) => dataset)),
      named,
    }),
    named,
  );
  return { current: range, comparison };
}
type Visible = Extract<MetricEdgeTerm, { visible: true }>;
type Ref = Pick<Visible, "dataset" | "metric" | "date">;
type Moves = NonNullable<MetricAnswer["moves_with"]>;

/** How the explanations read: each reader is decided and recorded by the caller's service layer. */
export type ExplainReaders = {
  edges: (ref: { dataset: string; metric: string }) => Promise<MetricEdges>;
  value: (ref: Ref, range: Range) => Promise<string | null>;
  /**
   * Reads many metrics at once: one read per dataset, date and range, each
   * decided and recorded like `value`. A metric it leaves out is read alone.
   */
  values?: (
    refs: readonly Ref[],
    ranges: ExplainRanges,
  ) => Promise<
    Map<string, { value: string | null; comparison: string | null }>
  >;
  movesWith: (ref: { dataset: string; metric: string }) => Promise<Moves>;
};

/**
 * The value reader for one answer. With a batch reader every visible term is
 * read up front, so an answer of many lines costs one read per dataset and
 * range rather than one per line, and stays inside the caller's query
 * allowance; without one, or for a term the batch left out, each value is
 * read alone.
 */
async function valueReader(
  readers: ExplainReaders,
  refs: readonly Ref[],
  ranges: ExplainRanges,
): Promise<(ref: Ref, range: Range) => Promise<string | null>> {
  if (readers.values === undefined || refs.length === 0) return readers.value;
  const read = await readers.values(refs, ranges);
  return (ref, range) => {
    const entry = read.get(keyOf(ref));
    if (entry === undefined) return readers.value(ref, range);
    if (range === ranges.current) return Promise.resolve(entry.value);
    if (range === ranges.comparison) return Promise.resolve(entry.comparison);
    return readers.value(ref, range);
  };
}

export type BridgeLine =
  | {
      visible: true;
      dataset: string;
      metric: string;
      label: string | null;
      short_name?: string;
      kind: "start" | "step" | "subtotal";
      sign: 1 | -1 | null;
      value: string | null;
      comparison: string | null;
      /** The line's value over the start line's value; null without both. */
      share: number | null;
    }
  | { visible: false };
export type BridgeAnswer = {
  dataset: string;
  metric: string;
  label: string | null;
  short_name?: string;
  period: ExplainPeriod;
  /** True when the line cap or the depth cap left lines out. */
  truncated: boolean;
  lines: BridgeLine[];
};
export type DriverTerm =
  | {
      visible: true;
      dataset: string;
      metric: string;
      label: string | null;
      short_name?: string;
      current: string | null;
      prior: string | null;
      /** The term's part of the parent's change, a fraction like `change`, in proportion to the log of the term's ratio. */
      points: number | null;
    }
  | { visible: false };
export type DriverInfluence =
  | {
      visible: true;
      dataset: string;
      metric: string;
      label: string | null;
      short_name?: string;
      direction: Moves[number]["direction"] | null;
      reason: string | null;
      current: string | null;
      prior: string | null;
    }
  | { visible: false };
export type DriversAnswer = {
  dataset: string;
  metric: string;
  label: string | null;
  short_name?: string;
  period: ExplainPeriod;
  current: string | null;
  prior: string | null;
  /** The parent's change as a fraction of the prior value; null without one. */
  change: number | null;
  sentence: string | null;
  terms: DriverTerm[];
  influences: DriverInfluence[];
};

/** A bridge walks at most this deep and draws at most this many lines. */
const MAX_DEPTH = 6;
export const MAX_LINES = 40;
/** Influences beyond this many are left out: each costs two value reads. */
const MAX_INFLUENCES = 12;

type Edge = MetricEdges["edges"][number];
type Planned =
  | {
      term: Pick<
        Visible,
        "dataset" | "metric" | "label" | "short_name" | "date"
      >;
      kind: "start" | "step" | "subtotal";
      sign: 1 | -1 | null;
    }
  | { hidden: true };

const sumEdge = (node: MetricEdges) =>
  node.edges.find((edge) => edge.operator === "sum");
const keyOf = (ref: { dataset: string; metric: string }) =>
  `${ref.dataset}.${ref.metric}`;
/** Every term of the edge, or null when the caller may not see one of them. */
const visibleTerms = (edge: Edge): Visible[] | null => {
  const terms = edge.children.flatMap((term) => (term.visible ? [term] : []));
  return terms.length === edge.children.length ? terms : null;
};
const opens = (terms: readonly Visible[]) =>
  terms.findIndex((term) => term.sign === 1);

/**
 * The lines of a metric's sum, depth first. The first positive term opens
 * each sum: its own sum opens the bridge when it has one, so the start line
 * is the deepest opening term. Every other term is a signed step, and every
 * metric whose sum was walked closes as a subtotal, the metric asked for last.
 *
 * A sum with a term the caller may not see answers like the catalog: one
 * hidden line and the metric's own subtotal, never its visible terms, since
 * the result less the visible terms is the hidden one.
 *
 * At most MAX_LINES lines: each sum keeps room for its subtotal and steps,
 * opens a nested sum only in the room left, and drops steps past the cap.
 */
export async function planBridge(
  root: MetricEdges,
  edges: ExplainReaders["edges"],
): Promise<{ lines: Planned[]; truncated: boolean }> {
  const top = sumEdge(root);
  if (top === undefined)
    throw new ServiceError(
      400,
      "metric_tree.no_sum_edge",
      "This metric is not the result of a sum in the metric tree.",
      undefined,
      {
        field: "metric",
        rule: "A bridge walks a metric's sum edges in semantic/metric_tree.yml.",
        suggestion:
          "Ask for a metric that is the parent of a sum edge, such as a tree root.",
      },
    );
  const topTerms = visibleTerms(top);
  if (topTerms !== null && opens(topTerms) < 0)
    throw new ServiceError(
      400,
      "metric_tree.no_positive_term",
      "This metric's sum has no term with sign 1 to open the bridge from.",
      undefined,
      {
        field: "metric",
        value: topTerms.length,
        rule: "A bridge opens from the first term of the sum that adds (sign 1).",
        suggestion:
          "Ask for a metric whose sum in semantic/metric_tree.yml adds at least one term.",
      },
    );
  const seen = new Set<string>([keyOf(root)]);
  let truncated = false;
  async function walk(
    node: MetricEdges,
    edge: Edge,
    depth: number,
    budget: number,
  ): Promise<Planned[]> {
    const close: Planned = { term: node, kind: "subtotal", sign: null };
    const terms = visibleTerms(edge);
    if (terms === null) return [{ hidden: true }, close];
    const at = Math.max(opens(terms), 0);
    const first = terms[at];
    if (first === undefined) return [close];
    const steps = terms.filter((_, index) => index !== at);
    // One line for the subtotal and one for each step; the rest may open.
    const room = budget - 1 - steps.length;
    const lines: Planned[] = [];
    let opened = false;
    if (first.sign === 1 && !seen.has(keyOf(first))) {
      const own = await edges(first);
      const nested = sumEdge(own);
      const nestedTerms = nested === undefined ? [] : visibleTerms(nested);
      if (
        nested !== undefined &&
        (nestedTerms === null || opens(nestedTerms) >= 0)
      ) {
        if (depth + 1 >= MAX_DEPTH || room < 2) truncated = true;
        else {
          seen.add(keyOf(first));
          lines.push(...(await walk(own, nested, depth + 1, room)));
          opened = true;
        }
      }
    }
    if (!opened) lines.push({ term: first, kind: "start", sign: null });
    const left = budget - 1 - lines.length;
    if (steps.length > left) truncated = true;
    for (const term of steps.slice(0, Math.max(left, 0)))
      lines.push({ term, kind: "step", sign: term.sign });
    lines.push(close);
    return lines;
  }
  const lines = await walk(root, top, 0, MAX_LINES);
  return { lines, truncated };
}

export async function explainBridge(
  readers: ExplainReaders,
  root: MetricEdges,
  ranges: ExplainRanges,
): Promise<BridgeAnswer> {
  const { lines: planned, truncated } = await planBridge(root, readers.edges);
  const value = await valueReader(
    readers,
    planned.flatMap((line) => ("hidden" in line ? [] : [line.term])),
    ranges,
  );
  const read: (BridgeLine & { visible: true })[] = [];
  const lines: BridgeLine[] = [];
  for (const line of planned) {
    if ("hidden" in line) {
      lines.push({ visible: false });
      continue;
    }
    const current = await value(line.term, ranges.current);
    const comparison =
      ranges.comparison === null
        ? null
        : await value(line.term, ranges.comparison);
    const answer = {
      visible: true as const,
      dataset: line.term.dataset,
      metric: line.term.metric,
      label: line.term.label,
      ...shortOf(line.term),
      kind: line.kind,
      sign: line.sign,
      value: current,
      comparison,
      share: null,
    };
    read.push(answer);
    lines.push(answer);
  }
  // Shares are of the line that opens the bridge: the start line, or the
  // subtotal of an opening sum that hides a term. The asked metric's own
  // collapsed sum has no share.
  const opener = read[0];
  const base =
    opener !== undefined &&
    (opener.kind === "start" ||
      (opener.kind === "subtotal" && planned.length > 2))
      ? opener.value
      : null;
  for (const line of read)
    line.share =
      base === null || line.value === null || Number(base) === 0
        ? null
        : Number(line.value) / Number(base);
  return {
    dataset: root.dataset,
    metric: root.metric,
    label: root.label,
    ...shortOf(root),
    period: explainPeriod(ranges),
    truncated,
    lines,
  };
}

/**
 * Each term's part of the parent's change, a fraction like the change, in
 * proportion to the log of its ratio, so the parts add up to the change.
 * Null when a term is hidden, a value is missing or not positive, or there
 * is no comparison.
 */
export function splitChange(
  parent: { current: string | null; prior: string | null },
  terms: readonly ({ current: string | null; prior: string | null } | null)[],
): (number | null)[] {
  const none = terms.map(() => null);
  const positive = (value: string | null) =>
    value !== null && Number.isFinite(Number(value)) && Number(value) > 0;
  if (
    !positive(parent.current) ||
    !positive(parent.prior) ||
    terms.some(
      (term) =>
        term === null || !positive(term.current) || !positive(term.prior),
    )
  )
    return none;
  const change = Number(parent.current) / Number(parent.prior) - 1;
  const logs = terms.map((term) =>
    term === null ? 0 : Math.log(Number(term.current) / Number(term.prior)),
  );
  const total = logs.reduce((sum, value) => sum + value, 0);
  return logs.map((value) => (total === 0 ? 0 : (change * value) / total));
}

type Named = { label: string | null; short_name?: string; metric: string };
const shortOf = ({ short_name }: Pick<Named, "short_name">) =>
  short_name === undefined ? {} : { short_name };
const lowerFirst = (text: string) =>
  /^[A-Z][a-z]/u.test(text)
    ? `${text.charAt(0).toLowerCase()}${text.slice(1)}`
    : text;
const upperFirst = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
/** "more orders" for a count (`number_of_<objects>`), else "a higher order value". */
function moved(term: Named, up: boolean) {
  const name = lowerFirst(
    term.short_name ?? term.label ?? term.metric.replaceAll("_", " "),
  );
  return term.metric.startsWith("number_of_")
    ? {
        text: `${up ? "more" : "fewer"} ${name.replace(/^number of /iu, "")}`,
        plural: true,
      }
    : { text: `a ${up ? "higher" : "lower"} ${name}`, plural: false };
}

/** "Net sales is up 16.0%. A higher order value explains 11.1 points and more orders 4.9." */
export function driverSentence(
  parent: Named,
  change: number | null,
  terms: readonly DriverTerm[],
): string | null {
  if (change === null) return null;
  const percent = change * 100;
  const subject = parent.short_name ?? parent.label ?? parent.metric;
  const flat =
    Math.abs(percent) < 0.05
      ? `${subject} is flat.`
      : `${subject} is ${percent > 0 ? "up" : "down"} ${Math.abs(percent).toFixed(1)}%.`;
  const split = terms
    .flatMap((term) =>
      term.visible &&
      term.points !== null &&
      term.current !== null &&
      term.prior !== null
        ? [{ term, points: term.points }]
        : [],
    )
    .sort((left, right) => Math.abs(right.points) - Math.abs(left.points));
  if (split.length === 0 || split.length !== terms.length) return flat;
  const clauses = split.map(({ term, points }, index) => {
    const { text, plural } = moved(
      term,
      Number(term.current) >= Number(term.prior),
    );
    const explains = Math.sign(points) === Math.sign(change) || points === 0;
    const verb = `${explains ? "explain" : "offset"}${plural ? "" : "s"}`;
    const amount = Math.abs(points * 100).toFixed(1);
    return index === 0
      ? `${upperFirst(text)} ${verb} ${amount} points`
      : `${text}${explains ? "" : ` ${verb}`} ${amount}`;
  });
  const last = clauses.pop();
  return `${flat} ${clauses.length ? `${clauses.join(", ")} and ${String(last)}` : String(last)}.`;
}

/**
 * What a drivers answer reads beside its metric: the product's terms, or null
 * when the caller may not see one of them, and the metrics that influence it.
 */
export function driverTerms(root: MetricEdges) {
  const product = root.edges.find((edge) => edge.operator === "product");
  return {
    product,
    visible: product === undefined ? null : visibleTerms(product),
    influences: root.edges
      .filter((edge) => edge.operator === "influences")
      .flatMap((edge) => edge.children)
      .slice(0, MAX_INFLUENCES),
  };
}

/** The terms of a metric's sum an equation shows; none when the caller may not see one of them. */
export const sumTerms = (root: MetricEdges): Visible[] => {
  const edge = sumEdge(root);
  return edge === undefined ? [] : (visibleTerms(edge) ?? []);
};

export async function explainDrivers(
  readers: ExplainReaders,
  root: MetricEdges,
  ranges: ExplainRanges,
): Promise<DriversAnswer> {
  // A product with a term the caller may not see answers like the catalog:
  // one hidden term and no split, since the result over the visible terms
  // is the hidden one.
  const { product, visible, influences: influenceTerms } = driverTerms(root);
  if (product === undefined)
    throw new ServiceError(
      400,
      "metric_tree.no_product_edge",
      "This metric is not the result of a product in the metric tree.",
      undefined,
      {
        field: "metric",
        rule: "Drivers split a metric's change over its product edge in semantic/metric_tree.yml.",
        suggestion:
          "Ask for a metric that is the parent of a product edge, such as net sales before refunds.",
      },
    );
  const value = await valueReader(
    readers,
    [
      root,
      ...(visible ?? []),
      ...influenceTerms.filter((term): term is Visible => term.visible),
    ],
    ranges,
  );
  const pair = async (ref: Ref) => ({
    current: await value(ref, ranges.current),
    prior:
      ranges.comparison === null ? null : await value(ref, ranges.comparison),
  });
  const parent = await pair(root);
  let terms: DriverTerm[] = [{ visible: false }];
  if (visible !== null) {
    const values: { current: string | null; prior: string | null }[] = [];
    for (const term of visible) values.push(await pair(term));
    const points = splitChange(parent, values);
    terms = visible.map((term, index) => ({
      visible: true,
      dataset: term.dataset,
      metric: term.metric,
      label: term.label,
      ...shortOf(term),
      current: values[index]?.current ?? null,
      prior: values[index]?.prior ?? null,
      points: points[index] ?? null,
    }));
  }
  const change =
    parent.current === null ||
    parent.prior === null ||
    Number(parent.prior) === 0
      ? null
      : (Number(parent.current) - Number(parent.prior)) /
        Math.abs(Number(parent.prior));
  const moves = influenceTerms.some((term) => term.visible)
    ? await readers.movesWith(root)
    : [];
  const influences: DriverInfluence[] = [];
  for (const term of influenceTerms) {
    if (!term.visible) {
      influences.push({ visible: false });
      continue;
    }
    const move = moves.find(
      (entry) => entry.dataset === term.dataset && entry.metric === term.metric,
    );
    influences.push({
      visible: true,
      dataset: term.dataset,
      metric: term.metric,
      label: term.label,
      ...shortOf(term),
      direction: move?.direction ?? null,
      reason: move?.reason ?? null,
      ...(await pair(term)),
    });
  }
  return {
    dataset: root.dataset,
    metric: root.metric,
    label: root.label,
    ...shortOf(root),
    period: explainPeriod(ranges),
    ...parent,
    change,
    sentence: driverSentence(root, change, terms),
    terms,
    influences,
  };
}

/**
 * The number one value read answers, or null when the query service masked
 * the measure for this caller: a rounded figure or a hash is not the value,
 * so it reads as missing, as in the batched reads.
 */
export function readValue(answer: {
  result: {
    fields: readonly string[];
    records: readonly (readonly unknown[])[];
  };
  masked_fields?: readonly { field: string }[];
}): string | null {
  if ((answer.masked_fields ?? []).some((entry) => entry.field === "value"))
    return null;
  return numeric(
    answer.result.records[0]?.[answer.result.fields.indexOf("value")],
  );
}

/** The AQL that reads one metric over one range of its dataset date. */
export const rangeValueAql = (ref: Ref, range: Range) =>
  ref.date === null
    ? null
    : `explore { measures { value: ${ref.metric} } filters { ${rangeFilter(ref.date, range)} } }`;

/**
 * A metric's edges as a page export may read them: a term in a dataset the
 * export does not query is hidden, as from a reader who may not see it.
 */
export function withinExport(
  principal: Principal,
  root: MetricEdges,
): MetricEdges {
  const queried = principal.page_export?.query_datasets;
  if (queried === undefined) return root;
  return {
    ...root,
    edges: root.edges.map((edge) => ({
      ...edge,
      children: edge.children.map((term) =>
        term.visible && !queried.includes(term.dataset)
          ? { visible: false as const }
          : term,
      ),
    })),
  };
}

/**
 * The bridge and drivers routes. Every term's edges are read through the
 * catalog service and every value through the query service, so Cerbos
 * decides each read and audit_event records it.
 */
export function createMetricExplain(deps: {
  catalog: Pick<CatalogService, "metricEdges" | "getMetric">;
  queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "measureGroups"
  >;
  now?: () => Date;
  /** The days every number ends on. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
}) {
  /** Without asked dates, a guide's default period (G4). */
  const rangesOr = async (
    ranges: ExplainRanges | undefined,
    ref: { dataset: string; metric: string },
  ) => ranges ?? guideExplainRanges(deps.days ?? clockDays(deps.now), [ref]);
  function readers(
    principal: Principal,
    options: { requestId?: string; responseSignal?: AbortSignal },
  ): ExplainReaders {
    return {
      edges: async (ref) =>
        withinExport(
          principal,
          await deps.catalog.metricEdges(principal, { name: keyOf(ref) }),
        ),
      movesWith: async (ref) =>
        (await deps.catalog.getMetric(principal, { name: keyOf(ref) }))
          .moves_with ?? [],
      value: async (ref, range) => {
        const aql = rangeValueAql(ref, range);
        if (aql === null) return null;
        // The query service adds a page export's pinned periods itself.
        const answer = await unstoredQuery(deps.queries)(
          principal,
          {
            dataset: ref.dataset,
            aql,
            limit: 2,
            page_size: 2,
          },
          options,
        );
        return readValue(answer);
      },
      values: async (refs, ranges) =>
        (
          await readBookValues(
            deps.queries,
            principal,
            refs,
            Object.fromEntries(refs.map((ref) => [keyOf(ref), ref.date])),
            ranges,
            options.requestId,
            undefined,
            options.responseSignal,
          )
        ).values,
    };
  }
  async function explain<T>(
    principal: Principal,
    ref: { dataset: string; metric: string },
    work: (readers: ExplainReaders, root: MetricEdges) => Promise<T>,
    options: { requestId?: string; responseSignal?: AbortSignal },
  ) {
    const bound = readers(principal, options);
    return work(bound, await bound.edges(ref));
  }
  return {
    bridge: (
      principal: Principal,
      ref: { dataset: string; metric: string },
      ranges: ExplainRanges | undefined,
      options: { requestId?: string; responseSignal?: AbortSignal } = {},
    ) =>
      explain(
        principal,
        ref,
        async (bound, root) =>
          explainBridge(bound, root, await rangesOr(ranges, ref)),
        options,
      ),
    drivers: (
      principal: Principal,
      ref: { dataset: string; metric: string },
      ranges: ExplainRanges | undefined,
      options: { requestId?: string; responseSignal?: AbortSignal } = {},
    ) =>
      explain(
        principal,
        ref,
        async (bound, root) =>
          explainDrivers(bound, root, await rangesOr(ranges, ref)),
        options,
      ),
  };
}
export type MetricExplain = ReturnType<typeof createMetricExplain>;
