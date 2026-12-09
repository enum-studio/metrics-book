import {
  guideRanges,
  rangeFilter,
  type Range,
} from "@metrics-book/charts/page-filters";

// The AQL each page block sends for its data, shared by the browser, which
// sends it per block today, and the api's page read, which plans it
// (docs/specs/2026-12-02-page-query-planner.md). One text in both places is
// what lets a test prove the planned page gives every block the same number.

export type Grain = "day" | "week" | "month";

/** One metric over one range: the scalar a tile, notice or guide figure reads. */
export const scalarAql = (metric: string, date: string, range: Range) =>
  `explore { measures { value: ${metric} } filters { ${rangeFilter(date, range)} } }`;

/** One metric's points over a range, one per grain step: a sparkline or a trend line. */
export const seriesAql = (
  metric: string,
  date: string,
  range: Range,
  grain: Grain,
) =>
  `explore { dimensions { bucket: ${date} | ${grain}() } measures { value: ${metric} } filters { ${rangeFilter(date, range)} } sorts { bucket asc } }`;

/** Several metrics of one dataset over one range, `value_0` onwards in request order: a tile group. */
export const scalarsAql = (
  metrics: readonly string[],
  date: string,
  range: Range,
) =>
  `explore { measures { ${metrics.map((metric, index) => `value_${String(index)}: ${metric}`).join(", ")} } filters { ${rangeFilter(date, range)} } }`;

/** A statement's label: the display dimension of the page's entity, at most two rows. */
export const statementQuery = (label: string) => ({
  aql: `explore { dimensions { entity_name: ${label} } }`,
  limit: 2,
  page_size: 2,
});

/** Whether a statement label names a declared entity dimension, `model.field`. */
export const statementLabel = (label: unknown): label is string =>
  typeof label === "string" &&
  /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(label);

/**
 * The ranges a guide figure reads: the page's own on a page with a filter bar
 * (`filtered`), else the guide period, the last 90 days against the same days
 * a year before.
 */
export function figureRanges(
  page: { range: Range; comparison: Range | null },
  filtered: boolean,
  today: string,
): { range: Range; comparison: Range | null } {
  if (filtered) return { range: page.range, comparison: page.comparison };
  return guideRanges(today);
}

/** A period of a metric's part in a page read. */
export type PartPeriod = "current" | "comparison" | "spark" | "previous_spark";

/**
 * The names a page read gives a block's parts. The planner names its asks
 * with these and the browser asks for its parts with them, so the two sides
 * cannot drift apart. A metric's part is its prefix and a period:
 * `tile:0:current`, `figure:shop.orders:comparison`.
 */
export const partNames = {
  tile: (index: number) => `tile:${String(index)}`,
  trend: (index: number) => `trend:${String(index)}`,
  figure: (ref: { dataset: string; metric: string }) =>
    `figure:${ref.dataset}.${ref.metric}`,
  notice: "notice",
  table: "table",
  statement: "statement",
  /** A map block's metric at `index` in its list: `map:0:current`, `map:0:comparison`. */
  map: (index: number) => `map:${String(index)}`,
  /**
   * A guide block's own refusal, when the catalog refuses the list its
   * figures come from: every figure of that block fails with it.
   */
  figures: "figures",
  /** One period of a metric's part. */
  period: (prefix: string, period: PartPeriod) => `${prefix}:${period}`,
} as const;

/** A block a project's script draws (`draw:`) instead of the built-in drawing. */
export const drawnByScript = (inputs: Readonly<Record<string, unknown>>) =>
  inputs.draw !== undefined;

/**
 * Whether the page read answers a trend's metric at `index`. The trend shows
 * its first metric when the page opens, and its chosen metric lives only in
 * the browser, so the read plans that tab alone; any other tab reads on its
 * own once opened. A script gets every metric's series, so a drawn trend has
 * every tab planned.
 */
export const trendTabPlanned = (
  inputs: Readonly<Record<string, unknown>>,
  index: number,
) => index === 0 || drawnByScript(inputs);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const inputsOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

export type TableColumn = {
  name: string;
  kind: "dimension" | "metric" | "record";
  bar: boolean;
  dataset?: string;
  type?: string;
  show?: unknown;
};

/** A table block's columns: its rows dimension first, then each declared column. */
export const columnsOf = (
  inputs: Readonly<Record<string, unknown>>,
): TableColumn[] => {
  const columns: unknown[] = Array.isArray(inputs.columns)
    ? inputs.columns
    : [];
  return [inputs.rows, ...columns].flatMap((value: unknown): TableColumn[] => {
    if (typeof value === "string")
      return [{ name: value, kind: "dimension", bar: false }];
    const column = inputsOf(value);
    if (typeof column.metric === "string")
      return [
        {
          name: column.metric,
          kind: "metric",
          bar: column.bar === true,
          dataset:
            typeof column.dataset === "string" ? column.dataset : undefined,
        },
      ];
    if (typeof column.dimension === "string")
      return [{ name: column.dimension, kind: "dimension", bar: false }];
    if (typeof column.record === "string")
      return [
        {
          name: `record:${column.record}${column.show === "count" ? "_count" : ""}`,
          kind: "record",
          bar: false,
          type: column.record,
          show: column.show,
        },
      ];
    return [];
  });
};

/** Explore groups field references; a computed segment needs an ad hoc dimension first. */
export function segmentDimension(field: string, alias: string) {
  const parts = field.split(".");
  parts[parts.length - 1] = `page_segment_${alias}`;
  const reference = parts.join(".");
  return {
    reference,
    declaration: `dimension ${reference} = coalesce(${field}, '');`,
  };
}

/**
 * One output name per field, in order: the field's own last name part, so the
 * table's CSV heads its columns with names a person recognises. A name taken
 * earlier, or one that is not a plain identifier, gets a numbered fallback.
 */
export function readableAliases(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name, index) => {
    const last = (name.split(".").at(-1) ?? "").toLowerCase();
    const stem = /^[a-z][a-z0-9_]*$/.test(last)
      ? last
      : `column_${String(index + 1)}`;
    let alias = stem;
    for (let n = 2; taken.has(alias); n++) alias = `${stem}_${String(n)}`;
    taken.add(alias);
    return alias;
  });
}

/**
 * The public demo refuses any answer over 1 MiB, and a row-level table over a
 * year easily passes that, so an anonymous viewer reads this many rows and is
 * told the table is cut.
 */
export const ANONYMOUS_TABLE_ROWS = 2_000;

/**
 * What a table needs of its dataset: its models' fields and its dimensions,
 * and its metrics when the catalog lists them whole (`truncated` false).
 */
export type TableSchema = {
  models: readonly {
    name: string;
    fields: readonly { name: string; primary_key?: boolean }[];
  }[];
  dimensions: readonly { name: string }[];
  metrics?: readonly { name: string }[];
  truncated?: boolean;
};

/**
 * The dataset a table names: its own `dataset`, else the dataset the build
 * resolved for its first metric column; undefined when it names none.
 */
export function tableDataset(
  inputs: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof inputs.dataset === "string") return inputs.dataset;
  return columnsOf(inputs).find((column) => column.kind === "metric")?.dataset;
}

/** The display label a table shows in its first column instead of the row key, `model.field`. */
export const tableLabel = (
  inputs: Readonly<Record<string, unknown>>,
): string | undefined =>
  typeof inputs.label === "string" && statementLabel(inputs.label)
    ? inputs.label
    : undefined;

/**
 * Whether a dataset holds everything a table reads: its rows, label,
 * dimension columns, segments, metric columns and the fields the page's
 * filters narrow. A table that names no dataset reads from the first one
 * that does, so a filter or column another dataset lacks is never refused
 * because a dataset earlier in the catalog also holds the rows.
 */
export function tableHolds(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  filterFields: readonly string[] = [],
): boolean {
  const model = schema.models.find((entry) =>
    entry.fields.some((field) => `${entry.name}.${field.name}` === inputs.rows),
  );
  const qualify = (name: string) =>
    name.includes(".") || !model ? name : `${model.name}.${name}`;
  const fields = new Set([
    ...schema.models.flatMap((entry) =>
      entry.fields.map((field) => `${entry.name}.${field.name}`),
    ),
    ...schema.dimensions.map((field) => field.name),
  ]);
  const columns = columnsOf(inputs);
  const label = tableLabel(inputs);
  const segments = Object.entries(inputsOf(inputs.segments)).map(
    ([name, value]) => (name === "mine" ? String(value) : name),
  );
  const dimensions = [
    ...columns
      .filter((column) => column.kind === "dimension")
      .map((column) => qualify(column.name)),
    ...(label === undefined ? [] : [label]),
    ...segments.map(qualify),
    ...filterFields,
  ];
  if (!dimensions.every((name) => fields.has(name))) return false;
  if (schema.metrics === undefined || schema.truncated === true) return true;
  const metrics = new Set(schema.metrics.map((metric) => metric.name));
  return columns.every(
    (column) => column.kind !== "metric" || metrics.has(column.name),
  );
}

/**
 * For a table that names no dataset: a refusal meaning the reader may not see
 * that dataset (status 403 or 404) is passed over as undefined; any other
 * error is thrown. The api and the screen both use it.
 */
export function passOverHidden(error: unknown): undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 403 || status === 404) return undefined;
  throw error;
}

/**
 * The order a table that names no dataset tries the catalog's datasets in:
 * the first one holding everything the table reads, then the rest in catalog
 * order; when none does, the catalog's own order, so the first holding its
 * rows answers. A dataset the reader may not see (a 403 or 404) is passed
 * over; any other error is thrown, so the real one reaches the caller.
 */
export async function tableDatasetOrder(
  inputs: Readonly<Record<string, unknown>>,
  datasets: readonly string[],
  schemaOf: (dataset: string) => Promise<TableSchema>,
  filterFields: readonly string[] = [],
): Promise<string[]> {
  for (const dataset of datasets) {
    const schema = await schemaOf(dataset).catch(passOverHidden);
    if (schema !== undefined && tableHolds(inputs, schema, filterFields))
      return [dataset, ...datasets.filter((name) => name !== dataset)];
  }
  return [...datasets];
}

export type TableField = {
  name: string;
  alias: string;
  expr: string;
  declaration?: string;
};

/**
 * A table block's query on one dataset, or null when the dataset does not
 * hold the block's rows dimension. `date` is the first metric column's date
 * field, null when it has none or the table has no metric.
 */
export function tableQuery(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  options: {
    /** The page is for one entity. */
    entity: boolean;
    recordKey?: string;
    anonymous: boolean;
    date: string | null;
    range: Range;
  },
): {
  aql: string;
  key: string;
  aliases: TableField[];
  measures: TableField[];
  limit: number;
  page_size: number;
} | null {
  const columns = columnsOf(inputs);
  const metrics = columns.filter((column) => column.kind === "metric");
  const model = schema.models.find((entry) =>
    entry.fields.some((field) => `${entry.name}.${field.name}` === inputs.rows),
  );
  if (!model && !schema.dimensions.some((field) => field.name === inputs.rows))
    return null;
  const qualify = (name: string) =>
    name.includes(".") || !model ? name : `${model.name}.${name}`;
  const entityRows =
    options.entity ||
    typeof inputs.link === "string" ||
    (Array.isArray(inputs.actions) && inputs.actions.length > 0) ||
    columns.some((column) => column.kind === "record");
  const primaryKey = entityRows
    ? model?.fields.find((field) => field.primary_key)?.name
    : undefined;
  const key = options.recordKey ?? qualify(primaryKey ?? String(inputs.rows));
  const segments = inputsOf(inputs.segments);
  const mine = options.anonymous ? undefined : segments.mine;
  const label = tableLabel(inputs);
  const dimensions = [
    ...new Set([
      ...columns
        .filter((column) => column.kind === "dimension")
        .map((column) => column.name),
      key,
      ...(label === undefined ? [] : [label]),
      ...Object.keys(segments).filter((name) => name !== "mine"),
      ...(typeof mine === "string" ? [mine] : []),
    ]),
  ];
  // The query's output names head the CSV download, so they read as words.
  const outputs = readableAliases([
    ...dimensions,
    ...metrics.map((column) => column.name),
  ]);
  const output = (index: number) => {
    const alias = outputs[index];
    if (alias === undefined)
      throw new Error(
        `The table has no output name for field ${String(index)}.`,
      );
    return alias;
  };
  const aliases = dimensions.map((name, index): TableField => {
    const alias = output(index);
    const segment =
      Object.hasOwn(segments, name) || mine === name
        ? segmentDimension(qualify(name), alias)
        : undefined;
    return {
      name,
      alias,
      expr: segment?.reference ?? qualify(name),
      ...(segment !== undefined && { declaration: segment.declaration }),
    };
  });
  const measures = metrics.map((column, index) => ({
    name: column.name,
    alias: output(dimensions.length + index),
    expr: column.name,
  }));
  // A cut table keeps the highest keys first, with every other dimension
  // breaking ties, so each visit keeps the same rows.
  const keyAlias = aliases.find((field) => field.name === key)?.alias;
  const order =
    options.anonymous && keyAlias !== undefined
      ? ` sorts { ${[
          `${keyAlias} desc`,
          ...aliases
            .filter((field) => field.alias !== keyAlias)
            .map((field) => `${field.alias} asc`),
        ].join(", ")} }`
      : "";
  const aql = [
    ...aliases.flatMap((field) =>
      field.declaration === undefined ? [] : [field.declaration],
    ),
    `explore { dimensions { ${aliases.map((field) => `${field.alias}: ${field.expr}`).join(", ")} } ${measures.length ? `measures { ${measures.map((field) => `${field.alias}: ${field.expr}`).join(", ")} }` : ""} ${options.date === null ? "" : `filters { ${rangeFilter(options.date, options.range)} }`}${order} }`,
  ].join("\n");
  return {
    aql,
    key,
    aliases,
    measures,
    // One row past the cap tells a cut table from one that fits.
    limit: options.anonymous ? ANONYMOUS_TABLE_ROWS + 1 : 50_000,
    page_size: 1000,
  };
}

/**
 * The record key a table's rows carry for a reader: the key of the page's
 * record type for the rows' entity, for a signed-in reader only.
 */
export const tableRecordKey = (
  inputs: Readonly<Record<string, unknown>>,
  recordTypes:
    | readonly { entity?: string | undefined; key?: string | undefined }[]
    | undefined,
  anonymous: boolean,
): string | undefined =>
  anonymous
    ? undefined
    : recordTypes?.find((type) => type.entity === inputs.rows)?.key;

/**
 * Whether the page read answers a table's first page. The read plans the
 * table without a record key, so a record key that changes the query leaves
 * the table to read its own, and the read plans nothing for it.
 */
export function readPlansTable(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  options: Parameters<typeof tableQuery>[2],
): boolean {
  if (options.recordKey === undefined) return true;
  const keyed = tableQuery(inputs, schema, options);
  const plain = tableQuery(inputs, schema, {
    ...options,
    recordKey: undefined,
  });
  return keyed?.aql === plain?.aql;
}

/** The views a map block can show; the first in its `views` list is where it opens. */
export const MAP_VIEWS = ["points", "heatmap", "clusters"] as const;
export type MapView = (typeof MAP_VIEWS)[number];

/** A map block's views, in its own order, `points` alone when it names none. */
export function mapViews(inputs: Readonly<Record<string, unknown>>): MapView[] {
  const listed: unknown[] = Array.isArray(inputs.views) ? inputs.views : [];
  const views = [
    ...new Set(
      listed.flatMap((view) => MAP_VIEWS.find((each) => each === view) ?? []),
    ),
  ];
  return views.length === 0 ? ["points"] : views;
}

/**
 * The most points a map reads for one metric: the points with the highest
 * values, so a map over more places than it can draw keeps the ones that
 * matter. One more row tells a cut map from one that fits.
 */
export const MAP_POINTS = 5_000;

/** How many points a map reads for one reader: an anonymous one reads as many as a table does. */
export const mapPointLimit = (anonymous: boolean) =>
  anonymous ? Math.min(MAP_POINTS, ANONYMOUS_TABLE_ROWS) : MAP_POINTS;

/** The output names of a map's query, one per field it reads. */
export type MapFields = {
  key: string;
  latitude: string;
  longitude: string;
  label?: string;
  category?: string;
  value: string;
};

/**
 * Whether the page read answers a map's metric at `index`. The map opens on
 * its first metric, and the reader's choice lives only in the browser, so the
 * read plans that metric alone; another reads on its own once picked, as a
 * trend's tab does.
 */
export const mapMetricPlanned = (index: number) => index === 0;

/** The dataset a map's query reads: its own `dataset`, else its metric's. */
export const mapDataset = (
  inputs: Readonly<Record<string, unknown>>,
  ref: { dataset: string },
) => (typeof inputs.dataset === "string" ? inputs.dataset : ref.dataset);

/**
 * A map block's query for one metric: one row per point that has a latitude
 * and a longitude, with its label and category when set, and the metric over
 * `range` on the metric's values date (no period filter when the metric has
 * none), highest first with the points that have no value last. Null when the
 * block does not name its points, latitude and longitude. `limit` is one more
 * than the points the reader gets, so a cut map is told from one that fits.
 */
export function mapQuery(
  inputs: Readonly<Record<string, unknown>>,
  metric: string,
  options: { date: string | null; range: Range; anonymous?: boolean },
): { aql: string; fields: MapFields; limit: number; page_size: number } | null {
  const { points, latitude, longitude, label, category } = inputs;
  if (
    typeof points !== "string" ||
    typeof latitude !== "string" ||
    typeof longitude !== "string"
  )
    return null;
  const dimensions: (readonly [keyof MapFields, string])[] = [
    ["key", points],
    ["latitude", latitude],
    ["longitude", longitude],
    ...(typeof label === "string" ? [["label", label] as const] : []),
    ...(typeof category === "string" ? [["category", category] as const] : []),
  ];
  // The output names head the CSV download, so they read as the fields' own.
  const aliases = readableAliases([
    ...dimensions.map(([, field]) => field),
    metric,
  ]);
  const alias = (index: number) => {
    const name = aliases[index];
    if (name === undefined)
      throw new Error(`The map has no output name for field ${String(index)}.`);
    return name;
  };
  const fields = Object.fromEntries([
    ...dimensions.map(([role], index) => [role, alias(index)]),
    ["value", alias(dimensions.length)],
  ]) as MapFields;
  // A point with no place cannot be drawn: the query leaves it out, so the
  // table in a Markdown export and the map list the same points.
  const placed = [latitude, longitude].map((field) => `${field} is not null`);
  const filter = ` filters { ${[...(options.date === null ? [] : [rangeFilter(options.date, options.range)]), ...placed].join(", ")} }`;
  return {
    aql: `explore { dimensions { ${dimensions.map(([, field], index) => `${alias(index)}: ${field}`).join(", ")} } measures { ${fields.value}: ${metric} }${filter} sorts { ${fields.value} desc nulls last, ${fields.key} asc } }`,
    fields,
    limit: mapPointLimit(options.anonymous === true) + 1,
    page_size: 1000,
  };
}
