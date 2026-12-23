import { waterfallOf, waterfallRefs } from "@metrics-book/charts/waterfall";
import {
  columnsOf,
  tableDataset,
  tableKeyed,
  tableSortColumn,
} from "@metrics-book/charts/page-queries";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import {
  decideTags,
  InvalidPolicyTag,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import { withoutWords } from "./block-about.js";
import type { ReadPool } from "./catalog.js";
import type { Queryable } from "./freshness.js";
import { readRunsInForce } from "./lineage-flags.js";
import type { DatasetCatalog } from "./query.js";
import {
  type createPlacementReader,
  dimensionTags,
  invalidPolicyTagRefusal,
} from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";
import { publishedRowPolicies } from "./row-scope.js";
import { unavailable } from "./service-error.js";

type Sections = CatalogPage["sections"];
type Inputs = Sections[number]["blocks"][number][string];

/**
 * After access or masking removes a column, the first visible metric in each
 * dataset decides whether its query follows the period. Every split reads
 * those same columns, but the dataset that supplies its rows may differ.
 */
export function visibleTableDates(before: Inputs, after: Inputs): Inputs {
  if (
    !Array.isArray(before.columns) ||
    !Array.isArray(after.columns) ||
    before.columns.length === after.columns.length
  )
    return after;
  const first = new Map<string, boolean>();
  for (const column of after.columns) {
    if (
      typeof column !== "string" &&
      "metric" in column &&
      !first.has(column.dataset)
    )
      first.set(column.dataset, column.follows_period === true);
  }
  // Older catalogs name no individual dated columns. A rows-only notice
  // then proves "all" only if the rows dataset alone remains.
  if (
    !before.columns.some(
      (column) => typeof column !== "string" && "follows_period" in column,
    ) &&
    (before.dates !== "rows" ||
      first.size !== 1 ||
      !first.has(tableDataset(before) ?? ""))
  )
    return after;
  const dated = [...first.values()].some(Boolean);
  function notice<T extends Record<string, unknown>>(target: T) {
    const clean = { ...target };
    delete clean.dates;
    const main = tableDataset(target);
    if (!dated) return { ...clean, dates: "all" as const };
    return main === undefined || first.get(main)
      ? clean
      : { ...clean, dates: "rows" as const };
  }
  return {
    ...notice(after),
    ...(after.splits && { splits: after.splits.map(notice) }),
  };
}

/** The fields an entry of a block's metrics or columns is limited by. */
const fieldsOf = (entry: unknown): string[] =>
  typeof entry === "object" &&
  entry !== null &&
  "where" in entry &&
  Array.isArray(entry.where)
    ? entry.where.map((each: { field: string }) => each.field)
    : [];

type Metric = { dataset: string; metric: string };

/** The metric an entry names, `dataset.metric`. */
const metricOf = (entry: unknown): string => {
  const { dataset, metric } = entry as Metric;
  return `${dataset}.${metric}`;
};

const entriesOf = (kind: string, inputs: Inputs): unknown[] => {
  if (kind === "waterfall") {
    const spec = waterfallOf(inputs);
    return spec === null ? [] : waterfallRefs(spec);
  }
  return [
    ...(inputs.metrics ?? []),
    ...(Array.isArray(inputs.columns) ? inputs.columns : []),
  ];
};

/**
 * One block's inputs without its hidden figures. A table sorted by one opens
 * in its usual order: the sort names the figure's label.
 */
function withoutHidden(
  inputs: Inputs,
  shown: (entry: unknown) => boolean,
): Inputs {
  const { sort, direction, ...rest } = inputs;
  const columns = Array.isArray(inputs.columns) ? inputs.columns : [];
  const hidden = columnsOf({
    columns: columns.filter((entry) => !shown(entry)),
  });
  return visibleTableDates(inputs, {
    ...rest,
    ...(tableSortColumn(hidden, sort) === undefined && {
      ...(sort !== undefined && { sort }),
      ...(direction !== undefined && { direction }),
    }),
    ...(inputs.metrics && { metrics: inputs.metrics.filter(shown) }),
    ...(columns.length > 0 && { columns: columns.filter(shown) }),
  });
}

/** What a tile applies to, as mb build wrote it (`applies_when`). */
type Applies = NonNullable<
  NonNullable<Inputs["metrics"]>[number]["applies_when"]
>;

const appliesOf = (entry: unknown): Applies | undefined =>
  typeof entry === "object" && entry !== null && "applies_when" in entry
    ? (entry.applies_when as Applies | undefined)
    : undefined;

/**
 * The tiles without what they apply to where `kept` says no. The tile itself
 * stays, as one that could not be decided does. The block loses its title and
 * questions with it, as they may name the field that is left out.
 */
export const withoutApplies = (
  pages: readonly Sections[],
  kept: (rule: Applies) => boolean,
  /** What becomes of a block that loses one. */
  words: (
    block: Sections[number]["blocks"][number],
  ) => typeof block = withoutWords,
): readonly Sections[] =>
  pages.map((sections) =>
    sections.map((section) => ({
      ...section,
      blocks: section.blocks.map((block) => {
        const tiles = block.kpi_tiles;
        const drops = (entry: unknown) => {
          const rule = appliesOf(entry);
          return rule !== undefined && !kept(rule);
        };
        if (!tiles?.metrics?.some(drops)) return block;
        return words({
          ...block,
          kpi_tiles: {
            ...tiles,
            metrics: tiles.metrics.map((entry) => {
              if (!drops(entry)) return entry;
              const plain = { ...entry };
              delete plain.applies_when;
              return plain;
            }),
          },
        });
      }),
    })),
  );

/** The fields these sections' tiles apply by, each once: the header reads them. */
export const appliedFields = (sections: Sections): string[] => [
  ...new Set(
    sections.flatMap(({ blocks }) =>
      blocks.flatMap(({ kpi_tiles: tiles }) =>
        (tiles?.metrics ?? []).flatMap(
          (entry) => appliesOf(entry)?.field ?? [],
        ),
      ),
    ),
  ),
];

/** What the catalog says of the limited figures' fields and metrics. */
type Evidence = {
  tags: Awaited<ReturnType<typeof dimensionTags>>;
  /** The metrics a row rule protects, `dataset.metric`, and such datasets by name. */
  ruled: ReadonlySet<string>;
};

/**
 * The metrics whose dataset, or another the catalog says they read, a row rule
 * protects: the policies that keep a metric's descriptor from every reader of
 * it (catalog.ts, pageMetricDescriptors).
 */
async function ruledMetrics(
  db: Queryable,
  catalog: DatasetCatalog,
  metrics: ReadonlyMap<string, string>,
): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string; datasets: string[] }>(
    "select id, datasets from catalog_node where kind = 'metric' and id = any($1::text[])",
    [[...metrics.keys()].map((metric) => `metric:${metric}`)],
  );
  const reads = new Map(
    [...metrics].map(([metric, dataset]) => [
      metric,
      [
        dataset,
        ...(rows.find(({ id }) => id === `metric:${metric}`)?.datasets ?? []),
      ],
    ]),
  );
  const policies = await publishedRowPolicies(db, catalog, [
    ...new Set([...reads.values()].flat()),
  ]);
  return new Set(
    [...metrics.keys()].filter((metric) =>
      reads.get(metric)?.some((name) => policies.get(name)?.protected),
    ),
  );
}

/** The page a link opens: a tile's as mb build wrote it, any other as its path. */
const linkedPath = (link: unknown): string | undefined =>
  typeof link === "string"
    ? link
    : typeof link === "object" &&
        link !== null &&
        "page" in link &&
        typeof link.page === "string"
      ? link.page
      : undefined;

/** This without its link, unless `keep` takes it. A column's key stays: its table's rows are read with it. */
function keepLink<T>(entry: T, keep: (page: string) => boolean): T {
  if (typeof entry !== "object" || entry === null || !("link" in entry))
    return entry;
  const page = linkedPath(entry.link);
  if (page !== undefined && keep(page)) return entry;
  const kept: T & { link?: unknown } = { ...entry };
  delete kept.link;
  return kept;
}

/** A text's link to a page, in the one spelling `mb check` lets through. */
const TEXT_LINK = /\[([^[\]]*)\]\(\/pages\/([^()\s]+)\)/gu;

/**
 * A block's inputs with only the links `keep` takes: a tile's, a table's own
 * and those of its splits and columns, a map's, the ones a script may open and
 * those in a text, whose words stay.
 * What is asked about and what is left out is this one walk, so no kind of link
 * is in one and not in the other. A table that loses one keeps what it said of
 * its rows, so it is grouped alike for every reader.
 */
function keepLinks(inputs: Inputs, keep: (page: string) => boolean): Inputs {
  const kept: Inputs = { ...keepLink(inputs, keep) };
  if (Array.isArray(kept.links)) {
    const links = kept.links.filter(
      (page) => typeof page === "string" && keep(page),
    );
    if (links.length > 0) kept.links = links;
    else delete kept.links;
  }
  if (kept.metrics)
    kept.metrics = kept.metrics.map((entry) => keepLink(entry, keep));
  if (kept.splits)
    kept.splits = kept.splits.map((entry) => keepLink(entry, keep));
  if (Array.isArray(kept.columns))
    kept.columns = kept.columns.map((entry) => keepLink(entry, keep));
  if (typeof kept.text === "string")
    kept.text = kept.text.replace(
      TEXT_LINK,
      (link, words: string, page: string) => (keep(page) ? link : words),
    );
  const keyed = "rows" in inputs ? tableKeyed(inputs) : undefined;
  if (keyed !== undefined && tableKeyed(kept) !== keyed) kept.keyed = keyed;
  return kept;
}

const pagesKeeping = (
  pages: readonly Sections[],
  keep: (page: string) => boolean,
): readonly Sections[] =>
  pages.map((sections) =>
    sections.map((section) => ({
      ...section,
      blocks: section.blocks.map((block) =>
        Object.fromEntries(
          Object.entries(block).map(([kind, inputs]) => [
            kind,
            keepLinks(inputs, keep),
          ]),
        ),
      ),
    })),
  );

/**
 * The pages with no link to a page this reader may not open: its path, and a
 * tile's title and filters, are the page's, so they are left out with it. One
 * decision covers every linked page; without `mayOpen` nothing links any.
 */
async function openableLinks(
  pages: readonly Sections[],
  mayOpen?: (paths: readonly string[]) => Promise<ReadonlySet<string>>,
): Promise<readonly Sections[]> {
  const linked = new Set<string>();
  pagesKeeping(pages, (page) => {
    linked.add(page);
    return true;
  });
  if (linked.size === 0) return pages;
  const open = mayOpen === undefined ? new Set() : await mayOpen([...linked]);
  if ([...linked].every((path) => open.has(path))) return pages;
  return pagesKeeping(pages, (page) => open.has(page));
}

/**
 * The fields of these this reader sees masked, or that nobody may read: by the
 * tags the catalog puts on them, none at all when `tags` is null. A field the
 * catalog cannot place is hidden, and Cerbos failing refuses.
 */
export async function hiddenFields(
  authorizer: Authorizer,
  principal: Principal,
  fields: readonly string[],
  tags: Evidence["tags"],
) {
  const found =
    tags === null
      ? []
      : fields.map((field) => ({ field, carried: tags.get(field) }));
  const decision = await decideTags(
    authorizer,
    principal,
    found.flatMap(({ carried }) =>
      carried === undefined || carried.lineage
        ? []
        : [...carried.tags, ...carried.unfit],
    ),
  ).catch((error: unknown) => {
    throw error instanceof InvalidPolicyTag
      ? invalidPolicyTagRefusal(error)
      : unavailable(error);
  });
  const hidden = new Set(
    found.flatMap(({ field, carried }) =>
      carried === undefined ||
      carried.lineage ||
      [...carried.tags, ...carried.unfit].some((tag) =>
        decision.masked.has(tag),
      )
        ? [field]
        : [],
    ),
  );
  return { hidden, decision };
}

/**
 * Each page's sections without the limited figures this reader may not have:
 * one whose field they see masked, and one over a dataset a row rule protects.
 * The page names the field and its values, as git wrote them, which the mask or
 * the rule may keep from this reader; a query filtering on a masked field is
 * refused, and a ruled dataset's plan holds no filtered measure (page-plan.ts).
 * So neither the figure nor its filter is sent: never the whole metric in its
 * place. A block left with no figure goes too, as a block over a dataset the
 * reader may not see does. One tag read and one decision cover every page
 * given. Cerbos failing refuses them all. The query's own masking decides every
 * figure that is left (query-masking.ts).
 *
 * What a tile applies to is decided with them, by its field: a masked field and
 * its values are not sent, nor are text or numbers over a dataset a row rule
 * protects, since git names values the rule may keep from this reader. True and
 * false name none. The tile stays, and nothing says why.
 */
export async function readableFigures(
  deps: {
    authorizer: Authorizer;
    catalog: DatasetCatalog;
    /** The pages of these the reader may open; absent, no block links any. */
    mayOpen?: (paths: readonly string[]) => Promise<ReadonlySet<string>>;
  } & (
    | { pool: ReadPool; placements?: undefined }
    | {
        pool: ReadPool & Queryable;
        /** The service's kept tag catalog; absent, each read reads its own. */
        placements?: ReturnType<typeof createPlacementReader>;
      }
  ),
  principal: Principal,
  pages: readonly Sections[],
  read: (
    fields: readonly string[],
    metrics: ReadonlyMap<string, string>,
  ) => Promise<Evidence> = async (fields, metrics) => {
    const kept =
      deps.placements &&
      (await deps.placements("", await readRunsInForce(deps.pool)));
    return readSnapshot(deps.pool, async (db) => ({
      tags: await dimensionTags(db, fields, kept),
      ruled: await ruledMetrics(db, deps.catalog, metrics),
    }));
  },
): Promise<{ pages: readonly Sections[]; masking?: MaskingAudit }> {
  pages = await openableLinks(pages, deps.mayOpen);
  const figures = pages.flatMap((sections) =>
    sections.flatMap(({ blocks }) =>
      blocks.flatMap((block) =>
        Object.entries(block).map(([kind, inputs]) => ({
          kind,
          entries: entriesOf(kind, inputs),
        })),
      ),
    ),
  );
  const invalid = figures.some(
    ({ kind, entries }) => kind === "waterfall" && !entries.length,
  );
  const limited = figures.flatMap(({ entries }) =>
    entries.filter((entry) => fieldsOf(entry).length > 0),
  );
  const applied = figures.flatMap(({ entries }) =>
    entries.flatMap((entry) => appliesOf(entry) ?? []),
  );
  if (limited.length === 0 && applied.length === 0)
    return { pages: invalid ? wholeFigures(pages) : pages };
  const fields = [
    ...new Set([
      ...limited.flatMap(fieldsOf),
      ...applied.map(({ field }) => field),
    ]),
  ];
  const { tags, ruled } = await read(
    fields,
    new Map([
      ...limited.map(
        (entry) => [metricOf(entry), (entry as Metric).dataset] as const,
      ),
      // A dataset's own name is no metric's, so it stands for itself.
      ...applied.map(({ source }) => [source, source] as const),
    ]),
  );
  const { hidden, decision } = await hiddenFields(
    deps.authorizer,
    principal,
    fields,
    tags,
  );
  const masking = tags === null ? {} : { masking: maskingAudit(decision) };
  if (!invalid && hidden.size === 0 && ruled.size === 0)
    return { pages, ...masking };
  const shown = (entry: unknown) => {
    const by = fieldsOf(entry);
    return (
      by.length === 0 ||
      (!ruled.has(metricOf(entry)) && !by.some((field) => hidden.has(field)))
    );
  };
  return {
    ...masking,
    pages: withoutApplies(
      pages,
      ({ field, values, source }) =>
        !hidden.has(field) &&
        (!ruled.has(source) ||
          values.every((value) => typeof value === "boolean")),
    ).map((sections) => readableSections(sections, shown)),
  };
}

/**
 * The pages with no limited figure and no link at all: for an answer that only
 * names pages, when what this reader may have of them cannot be read.
 */
export const wholeFigures = (pages: readonly Sections[]) =>
  pagesKeeping(
    withoutApplies(pages, () => false),
    () => false,
  ).map((sections) =>
    readableSections(sections, (entry) => fieldsOf(entry).length === 0),
  );

const readableSections = (
  sections: Sections,
  shown: (entry: unknown) => boolean,
): Sections =>
  sections.flatMap((section) => {
    const blocks = section.blocks.flatMap((block) => {
      if (
        Object.entries(block).every(([kind, inputs]) => {
          const entries = entriesOf(kind, inputs);
          return (
            (kind !== "waterfall" || entries.length > 0) && entries.every(shown)
          );
        })
      )
        return [block];
      // Dropping just the hidden term would reveal its contribution in the residual.
      if (block.waterfall) return [];
      // It loses a figure here, so also the words written for all of them.
      const kept = withoutWords(
        Object.fromEntries(
          Object.entries(block).map(([kind, inputs]) => [
            kind,
            withoutHidden(inputs, shown),
          ]),
        ),
      );
      return Object.values(kept).some(
        ({ metrics, columns }) =>
          metrics?.length === 0 || columns?.length === 0,
      )
        ? []
        : [kept];
    });
    return blocks.length === 0 ? [] : [{ ...section, blocks }];
  });
