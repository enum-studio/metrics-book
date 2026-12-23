import type { QueryInput } from "@metrics-book/charts/page-filters";
import {
  figureMetric,
  pivotDataset,
  pivotOf,
  tableDataset,
  tableParts,
  type PageHeader,
} from "@metrics-book/charts/page-queries";
import { z } from "zod";

/**
 * A figure of a page that something of the page does not reach, so it reads as
 * narrowed and is not. `kind` says what misses it: a filter with a value now
 * or the entity the page is open for (`filter`), the page's period
 * (`period`), or what the block groups by, where every row then repeats one
 * total (`rows`).
 */
export const unappliedFigure = z.object({
  block: z.string(),
  dataset: z.string(),
  metric: z.string(),
  /** Absent for a reader who sees the field masked, with `filter`. */
  field: z.string().optional(),
  kind: z.enum(["filter", "period", "rows"]),
  /** The filter's name or the entity's parameter; absent for `rows`. */
  filter: z.string().optional(),
});
export type UnappliedFigure = z.infer<typeof unappliedFigure>;

type Ref = { dataset: string; metric: string };
type Inputs = Readonly<Record<string, unknown>>;

/** The blocks that read figures under the page's filters, as `page_reach` checks them. */
const READING_BLOCKS: ReadonlySet<string> = new Set([
  "custom",
  "kpi_tiles",
  "map",
  "notice",
  "pivot",
  "profit_and_loss",
  "table",
  "trend",
  "waterfall",
]);

export type NarrowedPage = {
  sections: readonly { blocks: readonly Readonly<Record<string, Inputs>>[] }[];
  header?: PageHeader | undefined;
  /** The page's applied dimension filters, without its entity. */
  filters: QueryInput["filters"];
  definitions: readonly { name: string; dimension?: string | undefined }[];
  /** The entity the page is open for, as the parameter its path names. */
  entity: { name: string; dimension: string } | null;
};

export type UnappliedLookups = {
  /** The metric's date field; it fails for a metric the reader may not see. */
  date(ref: Ref): Promise<string | null>;
  /** The refusal of a metric whose figure this reader is not shown, or null. */
  withheld?: ((ref: Ref) => Promise<unknown>) | undefined;
  /** Which fields do not reach which metrics, which of them this reader may be told by name, and whether the metric is hidden (`QueryService.fieldsMissed`). */
  missed(
    dataset: string,
    metrics: readonly string[],
    fields: readonly string[],
    splitBy: readonly string[],
  ): Promise<
    readonly {
      metric: string;
      field: string;
      named: boolean;
      hidden: boolean;
    }[]
  >;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every metric a block reads, not those a hint links or a drawn table lists for their words. */
function refsOf(value: unknown): Ref[] {
  if (Array.isArray(value)) return value.flatMap(refsOf);
  if (!isRecord(value)) return [];
  const { dataset, metric } = value;
  if (typeof dataset === "string" && typeof metric === "string")
    return [{ dataset, metric }];
  return Object.entries(value).flatMap(([key, each]) =>
    key === "hint_metrics" ? [] : refsOf(each),
  );
}

type Split = { refs: Ref[]; fields: string[]; dated: Ref[] };

/** What a block's figures are grouped by, and the figure that dates each dataset. */
function splitsOf(kind: string, inputs: Inputs): Split[] {
  const { heat } = inputs;
  // The heat lies under the map's points with places of its own.
  return kind === "map" && isRecord(heat)
    ? [splitOf(kind, inputs), { ...splitOf(kind, heat), refs: refsOf(heat) }]
    : [splitOf(kind, inputs)];
}

function splitOf(kind: string, inputs: Inputs): Split {
  if (kind === "table") {
    const refs = refsOf(inputs.columns);
    const main = tableDataset(inputs);
    return {
      refs,
      // A name without a model is the dataset's own dimension: undecided.
      fields: typeof inputs.rows === "string" ? [inputs.rows] : [],
      dated:
        main === undefined
          ? []
          : tableParts(inputs, main).flatMap(({ dataset, dated }) =>
              dated === undefined
                ? []
                : [{ dataset, metric: figureMetric(dated) }],
            ),
    };
  }
  if (kind === "pivot") {
    const pivot = pivotOf(inputs);
    const dataset = pivot === null ? null : pivotDataset(pivot);
    if (pivot === null || dataset === null)
      return { refs: [], fields: [], dated: [] };
    const refs = pivot.metrics.map(({ metric }) => ({ dataset, metric }));
    return {
      refs,
      fields: [pivot.rows, pivot.columns],
      dated: refs.slice(0, 1),
    };
  }
  if (kind === "map")
    return {
      refs: refsOf(inputs.metrics),
      fields: typeof inputs.points === "string" ? [inputs.points] : [],
      dated: [],
    };
  return { refs: refsOf(inputs), fields: [], dated: [] };
}

/**
 * The page's figures that a filter, the entity, the period or their own rows
 * do not reach, for this reader. A metric they may not see, or whose figure is
 * withheld from them, is never named. A field they see masked is not named
 * either: the figure is still said to miss something. A hidden metric that a
 * drawn block lists for its script is left out: it is a helper, such as the
 * last day with data, and no figure on the page. Any other block draws the
 * hidden metric it names, so that one is marked.
 */
export async function unappliedFigures(
  page: NarrowedPage,
  lookups: UnappliedLookups,
  only?: ReadonlySet<string>,
): Promise<UnappliedFigure[]> {
  const scope = [
    ...page.filters.map(({ field }) => ({
      field,
      name:
        page.definitions.find(({ dimension }) => dimension === field)?.name ??
        field,
    })),
    ...(page.entity === null
      ? []
      : [{ field: page.entity.dimension, name: page.entity.name }]),
  ];
  const shown = new Map<string, Promise<boolean>>();
  const mayShow = (ref: Ref) => {
    const key = `${ref.dataset}.${ref.metric}`;
    let answer = shown.get(key);
    if (answer === undefined) {
      answer = Promise.all([lookups.date(ref), lookups.withheld?.(ref)]).then(
        ([, refusal]) => refusal === null || refusal === undefined,
        () => false,
      );
      shown.set(key, answer);
    }
    return answer;
  };
  const blocks = [
    ...(page.header === undefined
      ? []
      : [
          {
            // The page read's own name for the top (HEADER_BLOCK).
            block: "header",
            kind: "header",
            inputs: { facts: page.header.facts } as Inputs,
          },
        ]),
    ...page.sections.flatMap((section, at) =>
      section.blocks.flatMap((entry, index) =>
        Object.entries(entry)
          .filter(([kind]) => READING_BLOCKS.has(kind))
          .map(([kind, inputs]) => ({
            block: `${String(at)}.${String(index)}`,
            kind,
            inputs,
          })),
      ),
    ),
  ].filter(({ block }) => only === undefined || only.has(block));
  const wanted: (UnappliedFigure & { field: string })[] = [];
  const splits = blocks.flatMap(({ block, kind, inputs }) =>
    splitsOf(kind, inputs).map((split) => ({ block, split })),
  );
  for (const { block, split } of splits) {
    const refs = new Map(
      split.refs.map((ref) => [`${ref.dataset}.${ref.metric}`, ref]),
    );
    const dates = new Map<string, string | null>();
    for (const ref of split.dated)
      if (await mayShow(ref)) dates.set(ref.dataset, await lookups.date(ref));
    for (const ref of refs.values()) {
      if (!(await mayShow(ref))) continue;
      const figure = { block, dataset: ref.dataset, metric: ref.metric };
      for (const { field, name } of scope)
        wanted.push({ ...figure, field, kind: "filter", filter: name });
      const date = dates.get(ref.dataset);
      if (date != null)
        wanted.push({
          ...figure,
          field: date,
          kind: "period",
          filter: "period",
        });
      for (const field of split.fields)
        if (field.includes("."))
          wanted.push({ ...figure, field, kind: "rows" });
    }
  }
  const scripts = new Set(
    blocks.filter(({ kind }) => kind === "custom").map(({ block }) => block),
  );
  const missed = new Map<string, { named: boolean; hidden: boolean }>();
  await Promise.all(
    [...new Set(wanted.map(({ dataset }) => dataset))].map(async (dataset) => {
      const own = wanted.filter((each) => each.dataset === dataset);
      for (const { metric, field, named, hidden } of await lookups.missed(
        dataset,
        [...new Set(own.map(({ metric }) => metric))],
        [...new Set(own.map(({ field }) => field))],
        // A chart over the period splits by its date.
        [
          ...new Set(
            own.flatMap(({ kind, field }) =>
              kind === "filter" ? [] : [field],
            ),
          ),
        ],
      ))
        missed.set(JSON.stringify([dataset, metric, field]), { named, hidden });
    }),
  );
  const found = wanted.flatMap((figure): UnappliedFigure[] => {
    const { dataset, metric, field, ...rest } = figure;
    const miss = missed.get(JSON.stringify([dataset, metric, field]));
    const { block, kind } = rest;
    if (miss === undefined || (miss.hidden && scripts.has(block))) return [];
    if (miss.named) return [figure];
    return [{ block, dataset, metric, kind }];
  });
  // Two fields left unnamed say the same.
  return [
    ...new Map(found.map((each) => [JSON.stringify(each), each])).values(),
  ];
}
