import { randomUUID } from "node:crypto";
import type { ValueNames } from "@metrics-book/charts";
import { metricsOfBlock } from "@metrics-book/charts/drawn-refs";
import {
  type DataDays,
  segmentKey,
  tableSplitKeys,
  tableSplitsOf,
  withTableSplit,
} from "@metrics-book/charts/page-filters";
import {
  columnsOf,
  tableDataset,
  tableSortColumn,
} from "@metrics-book/charts/page-queries";
import type { Pool } from "pg";
import type { z } from "zod";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  pageResourcesOf,
  recordTypeResource,
  catalogUi,
  type CatalogAction,
  type CatalogPage,
  type PageCatalog,
  type ProjectApp,
  catalogDigest,
  isServed,
  type MenuFolder,
  linksOf,
  offeredAction,
  unresolvedMenuEntries,
  validPagePath,
} from "../access/page-catalog.js";
import { mayReadEveryones } from "./action-sent.js";
import { serviceLabels } from "./action-words.js";
import { ownAbout, questionsOf } from "./page-about.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import { type CatalogService, pageFigureNames } from "./catalog.js";
import { readSnapshot } from "./read-snapshot.js";
import type {
  DrawnMetrics,
  PageDescriptions,
  PageMetricDescriptor,
} from "./catalog-shapes.js";
import type { PageDataFreshness } from "./page-freshness.js";
import { invalidName } from "./audit-name.js";
import { answerVersion, FRESH_SECONDS } from "./answer-version.js";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import { auditedRead } from "./audited-read.js";
import { withoutAbout, withoutWords } from "./block-about.js";
import { catalogTag } from "./catalog-tree.js";
import type { EntityLookup } from "./entity-lookup.js";
import { entityParameter, type EntityParameter } from "./entity-parameter.js";
import type { HiddenNumbers, NumberRef } from "./hidden-numbers.js";
import { pageDatasets } from "./page-datasets.js";
import { served } from "./ui.js";
import { type DatasetCatalog, notFound, unavailable } from "./query.js";
import { inOrder } from "./priority-gate.js";
import { recordDatasets } from "./records.js";
import {
  describedDimensionNames,
  descriptorMetricNames,
  drawnMetricWants,
  type PageNames,
  tableMetricNames,
  withHeaderMetrics,
} from "./page-metric-names.js";
import {
  appliedFields,
  readableFigures,
  visibleTableDates,
  wholeFigures,
  withoutApplies,
} from "./page-figures.js";
import { addressKey } from "./space-blocks.js";
import { createPlacementReader } from "./query-masking.js";
import { withParameter } from "./page-export-scope.js";
import { linksOnly } from "./metric-links.js";
import { readableValueNames } from "./value-names.js";
import { ServiceError } from "./service-error.js";
import {
  appsOnScreen,
  guestActionsOf,
  openApps,
  servedApps,
  shellApp,
  shellAppEntry,
} from "./apps.js";
import { pausedNames } from "./pauses.js";
import { liveColumns, type LiveColumns } from "./live-columns.js";
import { heldActions, heldFill, heldOpens } from "./part-keys.js";
import { frontPagePaths, shellParts } from "./shell-parts.js";
import {
  authorizeEach,
  authorizeInChunks,
  offeredActions,
  openPages,
  queryableEntities,
  visibleDatasets,
  mayRunEach,
  runQuestions,
  entitiesOf,
} from "./visibility.js";

/** One entry of a shell group: a page the reader may view, or the goals app. */
type ShellEntry = {
  path: string;
  title: string;
  kind: "dashboard" | "guide";
  subpages: { path: string; title: string; tab: string }[];
  reading_minutes?: number;
  badge: { metric: string; dataset: string } | null;
  /** A lucide icon name `mb check` has allowed, or null for the web's guess. */
  icon: string | null;
  app?: "goals";
  /** The folder of its group it stands in. */
  folder?: MenuFolder;
};
/** One screen of a project's app that the reader may open. */
type AppEntry = ReturnType<typeof shellAppEntry>[number] & {
  folder?: MenuFolder;
};

const isGoals = (entry: ShellEntry | AppEntry) =>
  "app" in entry && entry.app === "goals";
/**
 * Goals without its folder, where the folder holds nothing else: everyone may
 * open Goals, so it alone would name a folder whose pages a reader may not.
 */
const goalsOutsideFolders = (
  entries: readonly (ShellEntry | AppEntry)[],
): (ShellEntry | AppEntry)[] =>
  entries.map((entry) => {
    if (
      !isGoals(entry) ||
      entries.some(
        (other) => !isGoals(other) && other.folder?.name === entry.folder?.name,
      )
    )
      return entry;
    const goals = { ...entry };
    delete goals.folder;
    return goals;
  });

const GUIDE_SECTION_KEYS = ["start", "book", "read", "plan", "follow"] as const;
const BOOK_TITLE = "Metrics Book";

export { pageDatasets };

/** One section of the Guides tree as a reader sees it. */
export type GuideSection = {
  key: "start" | "book" | "read" | "plan" | "follow";
  title: string;
  pages: {
    path: string;
    title: string;
    subtitle: string;
    screens: string[];
    reading_minutes: number | null;
    core: boolean;
  }[];
};

/** A common job of the Guides overview: one line, opening a guide at a section. */
export type GuideJob = {
  title: string;
  line: string;
  /** The guide's page path, opened at `/pages/<path>`. */
  path: string;
  /** The id of the guide's section that covers the job. */
  anchor: string;
};

export type PageDeps = {
  pool: Pick<Pool, "query" | "connect">;
  pages: PageCatalog;
  authorizer: Authorizer;
  /** Pages name datasets; a person sees only what they may describe. */
  catalog: DatasetCatalog;
  catalogService: Pick<
    CatalogService,
    | "catalogTree"
    | "pageMetricDescriptors"
    | "pageDescriptions"
    | "drawnMetrics"
    | "pageDataFreshness"
  >;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  logger?: Logger;
  /** Which key numbers a reader may not see, as their home leaves them out. */
  hidden?: HiddenNumbers;
  /**
   * Whether the reader sees the open entity of an entity page. Without it an
   * entity page opens for any key, as a plan of the pages does.
   */
  entities?: EntityLookup;
  /** The days a page's periods and changes follow. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
};

/** A shell filter as one page offers it. */
export type PageFilterDefinition = PageCatalog["shell"]["filters"][number] & {
  show?: "always";
  needed?: "one" | "several";
  /** Where a needed filter's values are listed; left out when none is the reader's to query. */
  choices?: { dataset: string };
};

/** A page's family as the person sees it: the parent first, then the sub pages they may view. */
export type PageFamily = {
  title: string;
  tabs: { path: string; tab: string }[];
};

export type PageAnswer = Omit<
  CatalogPage,
  | "actions"
  | "audience"
  | "parameter"
  | "dimension"
  | "entity_datasets"
  | "entity_label"
  | "parent"
  | "subpages"
  | "tab"
  | "filter_options"
  | "header"
> & {
  live_parts?: LiveColumns["live_parts"];
  live_views?: LiveColumns["live_views"];
  live_left_out?: LiveColumns["live_left_out"];
  live_tagged?: LiveColumns["live_tagged"];
  live_unchecked?: LiveColumns["live_unchecked"];
  header?: ReaderHeader;
  /** Each block's key, by section and block: an address and a hit carry it. */
  block_keys?: string[][];
  family: PageFamily | null;
  actions: z.output<typeof offeredAction>[];
  /** Which of them stand with the page's own buttons. */
  page_actions?: string[];
  record_types: Pick<
    PageCatalog["record_types"][number],
    "name" | "entity" | "key" | "fields" | "attach" | "labels"
  >[];
  /** The days its numbers end on: every reader of the page takes them from here. */
  days: DataDays;
  reference_date?: string;
  metric_descriptors?: {
    viewer: string;
    items: Record<string, PageMetricDescriptor>;
  };
  descriptions?: PageDescriptions & { viewer: string };
  /**
   * What the page's drawings are told of their metrics, `dataset.metric` to
   * its words, format and kind of number: present wherever the page is read,
   * an export and a stored preview included.
   */
  drawn_metrics?: { viewer: string; items: DrawnMetrics };
  filter_definitions?: PageFilterDefinition[];
  /** What a person reads for the stored values of text dimensions. */
  value_names?: ValueNames;
  areas?: PageCatalog["areas"];
  data_freshness?: PageDataFreshness;
  /** The page that lists this entity page's entities, where the reader may open it. */
  list?: { path: string; title: string };
  parameter:
    | (EntityParameter & {
        /** The open entity's key; `[name]` at the page's own path, with none chosen. */
        value: string;
      })
    | null;
};

type Hinted = { hint?: string; hint_metrics?: { dataset: string }[] };

/**
 * What a page, section or block says behind its (?), for this reader: the text,
 * or nothing when it links a metric of a dataset they may not describe. What it
 * explains stays. The build lists the metrics a hint links; an address in the
 * text itself says its dataset too, and one in another spelling says none.
 */
export const visibleHint = (
  { hint, hint_metrics }: Hinted,
  datasets: ReadonlySet<string>,
): { hint?: string } =>
  hint !== undefined &&
  (hint_metrics ?? []).every(({ dataset }) => datasets.has(dataset)) &&
  linksOnly(hint, datasets)
    ? { hint }
    : {};

/** The same entry with its hint as this reader may see it, and no list of the metrics the hint links. */
function withVisibleHint<T extends Hinted>(
  entry: T,
  datasets: ReadonlySet<string>,
): T {
  if (entry.hint === undefined && entry.hint_metrics === undefined)
    return entry;
  const rest = { ...entry };
  delete rest.hint;
  delete rest.hint_metrics;
  return { ...rest, ...visibleHint(entry, datasets) };
}

/** Whether a block names only datasets its reader may see, and query where it reads rows. */
export const blockVisible = (
  block: CatalogPage["sections"][number]["blocks"][number],
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
) =>
  Object.values(block).every(
    (inputs) =>
      (inputs.datasets ?? []).every(
        (dataset) => datasets.has(dataset) && queryable.has(dataset),
      ) &&
      // A text's own links to metrics, beside the datasets the build lists.
      (typeof inputs.text !== "string" || linksOnly(inputs.text, datasets)) &&
      // Every dataset the block names anywhere, nested lines included,
      // so a block shape that nests its metrics cannot slip past.
      pageDatasets(inputs).every(
        (name) =>
          datasets.has(name) &&
          (inputs.code === undefined || queryable.has(name)),
      ),
  );

type Block = CatalogPage["sections"][number]["blocks"][number];

/**
 * A table as this reader may have it: without the metric columns of a dataset
 * they may not read, and without the splits whose own dataset they may not,
 * so neither the answer nor any export says they exist. The dataset that
 * decides the rows must be queryable. A table with no usable split or
 * no remaining declared metric is omitted. A script's table reads what its code names, so it is
 * never cut.
 */
export function tableInView(
  block: Block,
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
): Block | undefined {
  const { table } = block;
  if (table === undefined) return block;
  const open = (name: string) => datasets.has(name) && queryable.has(name);
  if (table.code !== undefined) {
    // A script's table is never cut, but the metrics it lists for their words
    // are still told only where this reader may open their dataset.
    const named = Array.isArray(table.metrics) ? table.metrics : [];
    const heard = named.filter(({ dataset }) => open(dataset));
    return heard.length === named.length
      ? block
      : { ...block, table: { ...table, metrics: heard } };
  }
  const splits = tableSplitsOf(table);
  const offered = splits.filter((split) => {
    const dataset = tableDataset(withTableSplit(table, split.rows));
    return dataset !== undefined && open(dataset);
  });
  const [first] = offered;
  if (splits.length > 0 && first === undefined) return undefined;
  const opened =
    first === undefined ? table : withTableSplit(table, first.rows);
  const main = tableDataset(opened);
  if (main !== undefined && !open(main)) return undefined;
  const columns = Array.isArray(opened.columns) ? opened.columns : [];
  const closed = (column: (typeof columns)[number]) =>
    typeof column !== "string" && "metric" in column && !open(column.dataset);
  const gone = columns.filter(closed);
  // The metrics a drawn table lists are told of by name only, never read, so
  // one of a dataset this reader may not open is left out: the drawing keeps
  // its plain text and learns neither the name nor the definition.
  const listed = Array.isArray(opened.metrics) ? opened.metrics : [];
  const told = listed.filter(({ dataset }) => open(dataset));
  if (
    gone.length === 0 &&
    told.length === listed.length &&
    offered.length === splits.length
  )
    return block;
  const kept = columns.filter((column) => !closed(column));
  if (
    gone.length > 0 &&
    !kept.some((column) => typeof column !== "string" && "metric" in column)
  )
    return undefined;
  const { sort, direction, ...rest } = opened;
  // A table sorted by a column that is gone opens in its usual order.
  const sorts =
    tableSortColumn(columnsOf({ columns: gone }), sort) === undefined;
  return {
    ...block,
    table: visibleTableDates(opened, {
      ...rest,
      ...(sorts && sort !== undefined && { sort }),
      ...(sorts && direction !== undefined && { direction }),
      ...(Array.isArray(opened.columns) && { columns: kept }),
      ...(listed.length > 0 && { metrics: told }),
      // With one split left there is nothing to choose, and its rows are its own.
      ...(splits.length > 0 && { splits: [...offered] }),
    }),
  };
}

/**
 * A map as this reader may have it: without its heat layer when they may not
 * read every dataset the heat names, so neither the answer nor any export
 * says it exists. The points stand on their own, as a table keeps its rows
 * without a closed dataset's columns.
 */
export function mapInView(
  block: Block,
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
): Block {
  const { map } = block;
  if (map === undefined || map.heat === undefined) return block;
  const open = (name: string) => datasets.has(name) && queryable.has(name);
  if (pageDatasets(map.heat).every(open)) return block;
  const points = { ...map };
  delete points.heat;
  return { ...block, map: points };
}

/** Keep a table's address when neighbours disappear. A closed first split
 * must never be named in a visible key. */
export function blockInView(
  block: Block,
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
  key: string | undefined,
  place: string,
  words: (block: Block) => Block = withoutWords,
): Block | undefined {
  const cut = tableInView(
    mapInView(block, datasets, queryable),
    datasets,
    queryable,
  );
  if (cut === undefined || !blockVisible(cut, datasets, queryable))
    return undefined;
  // A block this reader gets less of goes without the words written for it.
  const shown = cut === block ? cut : words(cut);
  const [first] = tableSplitsOf(shown.table);
  if (key === undefined || first === undefined || shown.table === undefined)
    return shown;
  const [original] = tableSplitsOf(block.table);
  const stable =
    original?.rows === first.rows
      ? key
      : `table.${"split_key" in (block.table ?? {}) ? "print." : ""}${place}.by`;
  return { ...shown, table: { ...shown.table, split_key: stable } };
}

/** A header with the fields the reader's own tiles apply by, read with it. */
type ReaderHeader = NonNullable<CatalogPage["header"]> & { applies?: string[] };

/**
 * An entity page's header as this reader may have it: none when they may not
 * query the dataset its dimensions are read from, as a block over it is left
 * out, and without a metric of a dataset they may not. It reads what the tiles
 * of `sections` apply to as well, which are the ones this reader gets.
 */
export const visibleHeader = (
  header: CatalogPage["header"],
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
  sections: CatalogPage["sections"] = [],
): ReaderHeader | undefined => {
  const reads = (name: string) => datasets.has(name) && queryable.has(name);
  if (header === undefined || !reads(header.dataset)) return undefined;
  const applies = appliedFields(sections);
  const shown: ReaderHeader = {
    ...header,
    facts: header.facts.filter(
      (fact) => "dimension" in fact || reads(fact.dataset),
    ),
  };
  // An export asks again with an answer's own header and fewer sections.
  delete shown.applies;
  return applies.length > 0 ? { ...shown, applies } : shown;
};

/** The sections without the blocks the reader may not see, and without a section that empties. */
const sectionsInView = (
  sections: CatalogPage["sections"],
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
  words?: (block: Block) => Block,
) => {
  const keys = tableSplitKeys(sections);
  return sections.flatMap((section, at) => {
    const blocks = section.blocks.flatMap((block, index) => {
      const place = `${String(at)}.${String(index)}`;
      const shown = blockInView(
        block,
        datasets,
        queryable,
        keys[place],
        place,
        words,
      );
      return shown === undefined ? [] : [shown];
    });
    return blocks.length === 0 && section.blocks.length > 0
      ? []
      : [{ ...section, blocks }];
  });
};

/**
 * The sections without a block that names a dataset the person may not
 * describe, and without a section that empties. A hint that links such a
 * dataset's metric is left out on its own, and so is what a tile applies to
 * where the header's dataset, which it is read from, is one they may not query:
 * the tile's own dataset may be open when that one is not.
 */
export const visibleSections = (
  sections: CatalogPage["sections"],
  datasets: ReadonlySet<string>,
  queryable: ReadonlySet<string>,
  /** What becomes of a block this cuts: without its words, unless given. */
  words?: (block: Block) => Block,
) => {
  const [open = []] = withoutApplies(
    [sectionsInView(sections, datasets, queryable, words)],
    ({ source }) => datasets.has(source) && queryable.has(source),
    words,
  );
  return open.map((section) => ({
    ...withVisibleHint(section, datasets),
    blocks: section.blocks.map((block) =>
      Object.fromEntries(
        Object.entries(block).map(([name, inputs]) => [
          name,
          withVisibleHint(inputs, datasets),
        ]),
      ),
    ),
  }));
};

const viewTakesPeriod = (
  apps: readonly ProjectApp[],
  view: string | undefined,
) =>
  apps.some(({ name, views = {} }) =>
    Object.entries(views).some(
      ([each, { takes }]) =>
        `${name}.${each}` === view && takes?.includes("period") === true,
    ),
  );

/** Match the catalog's period rule after a reader loses dated columns.
 * Keep controls when another visible block or grouping still uses them. */
function allDates(
  sections: CatalogPage["sections"],
  header: CatalogPage["header"],
  apps: readonly ProjectApp[],
) {
  let own = false;
  for (const fact of header?.facts ?? []) {
    if (!("metric" in fact)) continue;
    // Keep an older catalog's controls if it has no per-fact dates.
    if (fact.follows_period !== false) return false;
    own = true;
  }
  for (const { blocks } of sections)
    for (const block of blocks)
      for (const [kind, inputs] of Object.entries(block)) {
        const drawn = inputs.draw !== undefined || inputs.code !== undefined;
        if (!drawn && ["glossary", "naming", "prose", "records"].includes(kind))
          continue;
        if (kind === "app") {
          // A view reads the period only when its `takes` names it.
          if (viewTakesPeriod(apps, inputs.view)) return false;
          continue;
        }
        if (
          kind === "table"
            ? inputs.period !== false &&
              (inputs.dates !== "all" ||
                drawn ||
                tableSplitsOf(inputs).some(({ dates }) => dates !== "all"))
            : inputs.period !== false
        )
          return false;
        own = true;
      }
  return own;
}

/** Every metric the sections name, in any block, at most 64. */
function pageMetricNames(sections: CatalogPage["sections"]) {
  const names = new Set<string>();
  for (const { blocks } of sections)
    for (const block of blocks)
      for (const inputs of Object.values(block))
        for (const entry of [
          inputs.metric,
          ...(inputs.metrics ?? []),
          ...(Array.isArray(inputs.columns) ? inputs.columns : []),
        ]) {
          if (
            typeof entry !== "object" ||
            !("metric" in entry) ||
            typeof entry.dataset !== "string"
          )
            continue;
          names.add(`${entry.dataset}.${entry.metric}`);
          if (names.size === 64) return [...names];
        }
  return [...names];
}

/** Apply governed names to the figures a page draws, preserving page-authored headings. */
function namedFigures(
  sections: CatalogPage["sections"],
  labels: ReadonlyMap<string, string>,
): CatalogPage["sections"] {
  if (labels.size === 0) return sections;
  const labelOf = (ref: unknown) => {
    if (
      !ref ||
      typeof ref !== "object" ||
      !("metric" in ref) ||
      typeof ref.metric !== "string" ||
      !("dataset" in ref) ||
      typeof ref.dataset !== "string"
    )
      return undefined;
    return labels.get(`${ref.dataset}.${ref.metric}`);
  };
  const named = <T extends { label?: string }>(entry: T) => {
    const label = entry.label === undefined ? labelOf(entry) : undefined;
    return label === undefined ? entry : { ...entry, label };
  };
  type Json = z.core.util.JSONType;
  const line = (entry: Json): Json => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return entry;
    const label = entry.label === undefined ? labelOf(entry.metric) : undefined;
    return {
      ...entry,
      ...(label !== undefined && { label }),
      ...(Array.isArray(entry.lines) && { lines: entry.lines.map(line) }),
    };
  };
  return sections.map((section) => ({
    ...section,
    blocks: section.blocks.map((block) =>
      Object.fromEntries(
        Object.entries(block).map(([kind, inputs]) => [
          kind,
          {
            ...inputs,
            // A script's own `metrics` are names it asks about, never a line
            // to word: it reads what the reader may see with `mb.metric`.
            ...(kind !== "custom" &&
              inputs.text === undefined &&
              inputs.metrics !== undefined && {
                metrics: inputs.metrics.map(named),
              }),
            ...(Array.isArray(inputs.columns) && {
              columns: inputs.columns.map((ref) =>
                typeof ref === "object" && "metric" in ref ? named(ref) : ref,
              ),
            }),
            ...(Array.isArray(inputs.lines) && {
              lines: inputs.lines.map(line),
            }),
          },
        ]),
      ),
    ),
  }));
}

export function createPageService({
  pages,
  pool,
  authorizer,
  catalog,
  catalogService,
  audit,
  logger,
  hidden,
  entities,
  days = clockDays(),
}: PageDeps) {
  const byPath = new Map(pages.pages.map((page) => [page.path, page]));
  // The menu and the pages are one build, so this is empty. When it is not,
  // the shell leaves the entry out (a page that is not served is never
  // offered) and the api says so once, instead of a reader finding out.
  for (const { path, where } of unresolvedMenuEntries(pages))
    logger?.warn("the navigation names a page the catalog does not hold", {
      path,
      where,
    });
  // Rides in the cache version: the tab asks again whenever the pages its menu
  // was read from are not these.
  const digest = catalogDigest(pages);
  const nameMetrics = new Map(Object.entries(pages.figure_name_metrics ?? {}));
  // One scoped catalog read for all the pages in a link listing. A page
  // without inferred names opens without a catalog read.
  const figureNames = (paths: string[], datasets: ReadonlySet<string>) => {
    const names = new Set(paths.flatMap((path) => nameMetrics.get(path) ?? []));
    const requested = [...names].filter((name) =>
      datasets.has(name.slice(0, name.indexOf("."))),
    );
    return requested.length === 0
      ? Promise.resolve(new Map<string, string>())
      : readSnapshot(pool, (db) =>
          pageFigureNames(db, [...datasets], requested),
        ).catch((error: unknown) => {
          if (error instanceof ServiceError && error.status !== 503)
            throw error;
          logger?.warn("inferred figure labels unavailable");
          return new Map<string, string>();
        });
  };
  const groupOf = new Map<string, string>();
  for (const group of pages.shell.groups)
    for (const entry of group.pages) {
      if (typeof entry !== "string" && "app" in entry) continue;
      const path = typeof entry === "string" ? entry : entry.page;
      if (!groupOf.has(path)) groupOf.set(path, group.name);
    }
  const resourcesOf = pageResourcesOf(pages);
  // The pages that list an entity page's entities: a block there links to it.
  // One beside it comes first, then the catalog's own order.
  const listsOf = new Map<string, CatalogPage[]>();
  for (const page of pages.pages)
    if (page.parameter === null)
      for (const link of new Set(
        page.sections.flatMap(({ blocks }) =>
          blocks.flatMap((block) =>
            Object.values(block).flatMap(({ link }) =>
              typeof link === "string" ? [link] : [],
            ),
          ),
        ),
      ))
        listsOf.set(link, [...(listsOf.get(link) ?? []), page]);
  const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  for (const [link, listed] of listsOf)
    listed.sort(
      (one, other) =>
        Number(folder(other.path) === folder(link)) -
        Number(folder(one.path) === folder(link)),
    );
  // Tags are read across datasets here, so one kept catalog is enough.
  const placements = createPlacementReader(pool, 1);

  /**
   * One decision per group, in batches of CHUNK; Cerbos failing answers 503.
   * A group is allowed only when every resource in it is.
   */
  async function decideGroups(
    principal: Principal,
    groups: AccessResource[][],
    action = "view",
  ) {
    try {
      return await authorizeEach(authorizer, principal, action, groups);
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  /** The tier:north_star metrics of these datasets, which a home leads with. */
  async function northStars(datasets: ReadonlySet<string>) {
    const { rows } = await pool
      .query<{ dataset: string; name: string; attrs: unknown }>(
        `select dataset, name, attrs from catalog_node
          where kind = 'metric' and dataset = any($1::text[])
            and attrs->'tags' ? 'tier:north_star'
            and id not like 'template:%' and not (attrs @> '{"hidden": true}'::jsonb)
          order by dataset, name`,
        [[...datasets]],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return rows.flatMap((row) =>
      catalogTag(row.attrs, "tier") === "north_star"
        ? [{ dataset: row.dataset, metric: row.name }]
        : [],
    );
  }

  /** Whether the person may take the action on each page: a sub page needs its parent too. */
  const decide = (
    principal: Principal,
    listed: readonly CatalogPage[],
    action = "view",
  ) => decideGroups(principal, listed.map(resourcesOf), action);

  const opened = openPages(authorizer, pages);
  /** Which of these pages the person may open: a block links only to those. */
  const mayOpen = (principal: Principal) => (paths: readonly string[]) =>
    opened(principal, paths);

  const subpagesOf = (page: CatalogPage) =>
    page.subpages.flatMap((path) => {
      const sub = byPath.get(path);
      return sub === undefined ? [] : [sub];
    });

  /**
   * The family the person sees, or null when they see no sub page in it. An
   * entity page's tabs are read for the same entity: each path carries the
   * value the open page was read for.
   */
  async function familyOf(
    principal: Principal,
    page: CatalogPage,
    value: string | null,
  ): Promise<PageFamily | null> {
    const head = page.parent === null ? page : byPath.get(page.parent);
    if (head === undefined) return null;
    const subpages = subpagesOf(head);
    if (subpages.length === 0) return null;
    const decisions = await decide(principal, subpages);
    const visible = subpages.filter((_, index) => decisions[index]);
    if (visible.length === 0) return null;
    return {
      title: head.title,
      tabs: [head, ...visible].map(({ path, tab, parameter }) => ({
        path:
          parameter === null || value === null
            ? path
            : withParameter(path, parameter, value),
        tab,
      })),
    };
  }

  /** The page that lists an entity page's entities, the first this reader may open. */
  async function listOf(principal: Principal, page: CatalogPage) {
    const listed =
      page.parameter === null
        ? []
        : (listsOf.get(page.parent ?? page.path) ?? []);
    if (listed.length === 0) return undefined;
    const decisions = await decide(principal, listed);
    const found = listed.find((_, index) => decisions[index]);
    return found && { path: found.path, title: found.title };
  }

  /** The exact page, then the entity page whose other segments match, with the value its parameter takes. */
  function candidates(path: string) {
    const found: { page: CatalogPage; value: string | null }[] = [];
    if (!validPagePath(path)) return found;
    const exact = byPath.get(path);
    if (exact !== undefined && exact.parameter === null)
      found.push({ page: exact, value: null });
    const parts = path.split("/");
    for (const page of pages.pages) {
      const segments = page.path.split("/");
      if (page.parameter === null || segments.length !== parts.length) continue;
      const at = segments.indexOf(`[${page.parameter}]`);
      if (
        at >= 0 &&
        segments.every(
          (segment, index) => index === at || segment === parts[index],
        )
      ) {
        found.push({ page, value: segmentKey(parts[at] ?? "") });
        break;
      }
    }
    return found;
  }

  async function resolvePage(principal: Principal, path: string) {
    const found = candidates(path);
    const decisions = await decideGroups(
      principal,
      found.length === 0
        ? [
            [
              {
                kind: "page",
                id: validPagePath(path) ? `page:${path}` : invalidName(path),
                attr: {},
              },
            ],
          ]
        : found.map(({ page }) => resourcesOf(page)),
    );
    // A sub page whose parent Cerbos refuses answers like a missing page.
    const chosen = found.find((_, index) => decisions[index]);
    if (!chosen) throw notFound("page_not_found");
    return chosen;
  }

  /**
   * The Guides tree for one reader (spec 2026-12-02, R4): mb build already
   * applied `hide:`, `replaces:` and the sections, so what is left to do here
   * is the feature rule and the reader's decisions. A guide of a feature that
   * is off, or one Cerbos refuses, is absent; a section left with no guide is
   * left out.
   */
  function guidesOf(
    visible: ReadonlySet<CatalogPage>,
    readerGroups: readonly { book?: boolean }[],
  ): GuideSection[] {
    // The Metrics Book is the shell's one book group, as this reader sees it:
    // a team's book the reader is outside of is not theirs to have a section for.
    const hasBook = readerGroups.some((group) => group.book === true);
    const features = {
      // The build catalog holds a plan only when one is deployed.
      goals: (pages.goals ?? []).length > 0,
      book: hasBook,
    };
    const sections = guideSections(visible, features);
    // One source for the Metrics Book section: it is there whenever the reader
    // sees a book group, even with no app guide under it, and never otherwise.
    if (!hasBook || sections.some((section) => section.key === "book"))
      return sections;
    const order: readonly string[] = GUIDE_SECTION_KEYS;
    const book: GuideSection = { key: "book", title: BOOK_TITLE, pages: [] };
    return [...sections, book].sort(
      (one, other) => order.indexOf(one.key) - order.indexOf(other.key),
    );
  }

  /**
   * The common jobs of the guides this reader's tree lists, in its order. A
   * core guide that is hidden, replaced or not the reader's is not in the
   * tree, so its jobs are not either.
   */
  function guideJobsOf(sections: readonly GuideSection[]): GuideJob[] {
    const jobs = new Map(
      (pages.shell.guides ?? []).flatMap((section) =>
        section.pages.map((entry) => [entry.path, entry.jobs ?? []] as const),
      ),
    );
    return sections.flatMap((section) =>
      section.pages.flatMap((page) =>
        (jobs.get(page.path) ?? []).map((job) => ({
          title: job.title,
          line: job.line,
          path: page.path,
          anchor: job.anchor,
        })),
      ),
    );
  }

  function guideSections(
    visible: ReadonlySet<CatalogPage>,
    features: { goals: boolean; book: boolean },
  ): GuideSection[] {
    return (pages.shell.guides ?? []).flatMap((section) => {
      const listed = section.pages.flatMap((entry) => {
        const page = byPath.get(entry.path);
        if (page === undefined || !visible.has(page)) return [];
        if (entry.feature !== null && !features[entry.feature]) return [];
        return [
          {
            path: page.path,
            title: page.title,
            subtitle: page.subtitle,
            screens: page.screens ?? [],
            reading_minutes: page.reading_minutes ?? null,
            core: entry.core,
          },
        ];
      });
      return listed.length === 0
        ? []
        : [{ key: section.key, title: section.title, pages: listed }];
    });
  }

  /**
   * Whether the reader sees the entity an entity page is opened for (issue
   * #904). A key no row has and a key the reader may not see take the same
   * path and the same query, and both answer as a missing page. The page at
   * its own path, `[name]`, opens to choose one. A page no dataset holds the
   * entities of has nothing to look the key up in, for anyone, and opens.
   */
  async function entityShown(
    principal: Principal,
    page: CatalogPage,
    value: string | null,
    queryable: ReadonlySet<string>,
    requestId: string | undefined,
  ): Promise<boolean> {
    if (
      entities === undefined ||
      page.parameter === null ||
      value === null ||
      value === `[${page.parameter}]`
    )
      return true;
    const entity = entityParameter(page, pages.record_types, queryable);
    if (entity === null) return true;
    const holding = [
      ...(page.entity_datasets ?? []),
      ...(page.entity_label?.dataset == null
        ? []
        : [page.entity_label.dataset]),
    ];
    if (holding.length === 0) return true;
    // Every dataset that holds the entities is one the reader may not query:
    // no key is theirs to see.
    if (entity.choices === undefined) return false;
    return entities(
      principal,
      {
        dataset: entity.choices.dataset,
        dimension: entity.dimension,
        value,
      },
      requestId,
    );
  }

  /**
   * Keep the shell's calendar defaults even on a page with no date controls.
   * Reads and exports pass page.filters as shown, so the URL can only change
   * a listed filter. Never inherit a hidden dimension or its choices.
   */
  function filterDefinitions(
    page: CatalogPage,
    queryable: ReadonlySet<string>,
  ): PageFilterDefinition[] {
    return pages.shell.filters
      .filter(
        ({ name, kind }) =>
          page.filters.includes(name) ||
          kind === "period" ||
          kind === "compare",
      )
      .map((filter) => {
        if (!page.filters.includes(filter.name)) return filter;
        const option = page.filter_options?.[filter.name];
        if (option === undefined) return filter;
        if ("show" in option) return { ...filter, show: option.show };
        // One the page reads, when it holds the values: those it has data for.
        const own = new Set(pageDatasets(page.sections));
        const held = option.datasets.filter((name) => queryable.has(name));
        const dataset = held.find((name) => own.has(name)) ?? held[0];
        return {
          ...filter,
          needed: option.needed,
          ...(dataset !== undefined && { choices: { dataset } }),
        };
      });
  }

  /**
   * Whether a person has a list of sends, and whose: `everyone` where the
   * project has an action that sends and they may read everyone's, as the list
   * itself decides; else `own` where they may run such an action or have sent
   * something before. A project without actions asks nothing.
   */
  async function hasSends(
    principal: Principal,
  ): Promise<false | "own" | "everyone"> {
    // While viewing as someone, the list is refused, so nothing leads to it.
    if (
      principal.kind !== "person" ||
      principal.impersonation !== undefined ||
      pages.actions.length === 0
    )
      return false;
    const sending = pages.actions.filter(
      ({ target }) => !("records" in target),
    );
    if (sending.length > 0 && (await mayReadEveryones(authorizer, principal)))
      return "everyone";
    const may = await mayRunEach(authorizer, principal, sending, pages.actions);
    if (may.includes(true)) return "own";
    const { rows } = await pool
      .query<{ sent: boolean }>(
        "select exists(select from public.action_send where requested_by_kind='person' and requested_by=$1) as sent",
        [principal.id],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return rows[0]?.sent === true && "own";
  }

  /** Takes out each action that picks a row of a dataset the person may not query. */
  async function dropUnpickable(
    principal: Principal,
    runnable: Map<string, CatalogAction>,
  ) {
    const rowsOf = ({ fields }: CatalogAction) =>
      fields.flatMap(({ of }) => of ?? []);
    const picked = [...new Set([...runnable.values()].flatMap(rowsOf))];
    if (picked.length === 0) return;
    const [queryable, memberships] = await Promise.all([
      visibleDatasets(authorizer, catalog, principal, "query"),
      Promise.all(
        picked.map(async (entity) => ({
          entity,
          datasets: await recordDatasets(pool, { name: entity, entity }),
        })),
      ),
    ]);
    const seen = queryableEntities(memberships, new Set(queryable));
    for (const [name, action] of runnable)
      if (!rowsOf(action).every((entity) => seen.has(entity)))
        runnable.delete(name);
  }

  /**
   * These apps as this person's menu shows them now, and what is paused. The only place
   * an app's `version` is made, so a press is held to the one the menu was drawn with.
   */
  async function shownApps(
    principal: Principal,
    opened: Awaited<ReturnType<typeof openApps>>,
  ) {
    // The pages an app may open for this person, no other one named.
    const linked = await mayOpen(principal)(
      opened.flatMap(({ app }) => linksOf(app).pages),
    );
    const asked = new Set(opened.flatMap(({ app }) => app.actions ?? []));
    const offered = pages.actions.filter(({ name }) => asked.has(name));
    // For a visitor of an open demo Cerbos has said which permissions a guest holds, as
    // the app was opened. An action is theirs where it takes guests, and by no other way.
    const taking = guestActionsOf(servedApps(pages), offered);
    const may =
      principal.kind === "anonymous"
        ? offered.map(
            ({ name, target }) =>
              taking.has(name) &&
              "app" in target &&
              opened.some(
                ({ app, held }) =>
                  app.name === target.app && held.includes(target.permission),
              ),
          )
        : await mayRunEach(authorizer, principal, offered, pages.actions);
    const runnable = new Map(
      offered.flatMap((action, index) =>
        may[index] === true ? [[action.name, action] as const] : [],
      ),
    );
    await dropUnpickable(principal, runnable);
    const held = await pausedNames(
      pool,
      opened.map(({ app }) => app.name),
    );
    const openable = new Set(opened.map(({ app }) => app.name));
    return {
      held,
      apps: opened.map((each) =>
        shellApp(
          each,
          principal,
          linked,
          runnable,
          held,
          pages.actions,
          openable,
        ),
      ),
    };
  }

  /** The app's `version` in the menu this person would get now; undefined where it has no such app. */
  async function appVersion(
    principal: Principal,
    name: string,
  ): Promise<string | undefined> {
    try {
      const served = servedApps(pages);
      const mine = served.find((app) => app.name === name);
      // The menu's version names the linked apps the person may open, so they
      // are asked about here too.
      const asked = new Set([
        name,
        ...(mine === undefined ? [] : linksOf(mine).apps.map(({ app }) => app)),
      ]);
      const { apps } = await shownApps(
        principal,
        await openApps(
          authorizer,
          principal,
          served.filter((app) => asked.has(app.name)),
        ),
      );
      return apps.find((app) => app.name === name)?.version;
    } catch (cause) {
      throw cause instanceof ServiceError ? cause : unavailable(cause);
    }
  }

  const readShell = (
    principal: Principal,
    requestId: string = randomUUID(),
    options: { home?: boolean; apps?: boolean },
  ) =>
    auditedRead(
      audit,
      "page",
      principal,
      "pages",
      async () => {
        const listed = [
          ...groupOf.keys(),
          ...(pages.shell.guides ?? []).flatMap((section) =>
            section.pages.map((entry) => entry.path),
          ),
        ].flatMap((path) => {
          const page = byPath.get(path);
          return page === undefined ? [] : [page, ...subpagesOf(page)];
        });
        const ui = catalogUi(pages);
        // Only the web shell carries parts. A front screen's page is decided
        // with the others, also when no group lists it.
        const parts = options.apps === true ? pages.shell.parts : undefined;
        for (const path of frontPagePaths(parts, ui)) {
          const page = byPath.get(path);
          if (page !== undefined && !listed.includes(page)) listed.push(page);
        }
        // A project without apps asks nothing more here.
        const [decisions, opened, sends] = await Promise.all([
          decide(principal, listed),
          appsOnScreen(
            authorizer,
            principal,
            options.apps === true ? servedApps(pages) : [],
          ),
          options.apps === true && hasSends(principal),
        ]);
        const visible = new Set(listed.filter((_, index) => decisions[index]));
        const { held, apps } = await shownApps(principal, opened);
        const datasets = new Set(
          await visibleDatasets(authorizer, catalog, principal),
        );
        const admin = principal.roles.includes("admin");
        const groups = pages.shell.groups
          .map((group, position) => ({
            name: group.name,
            ...(group.teams === undefined ? {} : { teams: group.teams }),
            ...(group.book === true && { book: true }),
            pages: (pages.placed_apps?.[position] ?? group.pages).flatMap(
              (entry): (ShellEntry | AppEntry)[] => {
                const inFolder = typeof entry !== "string" &&
                  entry.folder !== undefined && { folder: entry.folder };
                if (!isServed(entry))
                  return shellAppEntry(entry, opened, held).map((screen) => ({
                    ...screen,
                    ...inFolder,
                  }));
                if (typeof entry !== "string" && "app" in entry)
                  // The build catalog holds a plan only when one is deployed;
                  // the entry then needs no query, number or decision.
                  return (pages.goals ?? []).length === 0
                    ? []
                    : [
                        {
                          path: "goals",
                          title: "Goals",
                          kind: "dashboard" as const,
                          subpages: [],
                          badge: null,
                          icon: null,
                          app: entry.app,
                          ...inFolder,
                        },
                      ];
                const path = typeof entry === "string" ? entry : entry.page;
                const page = byPath.get(path);
                if (page === undefined || !visible.has(page)) return [];
                const badge =
                  typeof entry === "string" ? undefined : entry.badge;
                return [
                  {
                    path,
                    title: page.title,
                    kind: page.kind,
                    subpages: subpagesOf(page)
                      .filter((sub) => visible.has(sub))
                      .map((sub) => ({
                        path: sub.path,
                        title: sub.title,
                        tab: sub.tab,
                      })),
                    ...(page.reading_minutes !== undefined && {
                      reading_minutes: page.reading_minutes,
                    }),
                    badge:
                      badge !== undefined && datasets.has(badge.dataset)
                        ? badge
                        : null,
                    icon:
                      typeof entry === "string" ? null : (entry.icon ?? null),
                    ...inFolder,
                  },
                ];
              },
            ),
          }))
          // The Goals entry is open to everyone, so on its own it would name a
          // folder to people who may open nothing in it. Alone in one, it stands
          // outside it for everyone but an admin.
          .map((group) => ({
            ...group,
            pages: admin ? group.pages : goalsOutsideFolders(group.pages),
          }))
          // It would also show a team's group, its name and teams, to people
          // outside the team. Alone in a team's group, it shows to that team and
          // admins only.
          .filter(
            (group) =>
              group.pages.some(
                (page) => !("app" in page) || page.app !== "goals",
              ) ||
              (group.pages.length > 0 &&
                (group.teams === undefined ||
                  admin ||
                  group.teams.some((team) => principal.roles.includes(team)))),
          );
        // The name a team's home gives it, for the teams shown here that the
        // reader is in, or all of them for an admin. Like a home, for
        // people only.
        const teams = [
          ...new Set(groups.flatMap((group) => group.teams ?? [])),
        ].filter(
          (team) =>
            principal.kind === "person" &&
            (admin || principal.roles.includes(team)),
        );
        const named =
          teams.length === 0
            ? []
            : (
                await pool
                  .query<{ role: string; heading: string }>(
                    "select role, heading from team_home where role=any($1::text[]) and heading is not null",
                    [teams],
                  )
                  .catch((cause: unknown) => {
                    throw unavailable(cause);
                  })
              ).rows;
        const dataDays = await days.read({ datasets });
        const guides = guidesOf(visible, groups);
        const guide_jobs = guideJobsOf(guides);
        const { filters, exports, csv } = pages.shell;
        const value_names =
          pages.value_names === undefined
            ? {}
            : readableValueNames(
                pages,
                catalog,
                new Set(
                  await visibleDatasets(
                    authorizer,
                    catalog,
                    principal,
                    "query",
                  ),
                ),
              );
        // A key number shows only where the catalog tree shows its metric:
        // the same described datasets, so the shell names no hidden one.
        // Only the dataset's describe decision: mb check and
        // page_catalog_json refuse hidden and template metrics at build.
        const keyNumbers = pages.shell.home?.metrics ?? [];
        const described = keyNumbers.filter((metric) =>
          datasets.has(metric.dataset),
        );
        // A number the reader may not see is left out here, so no home
        // draws an empty tile for it. Without a list, the north stars lead.
        const leftOut =
          options.home === true && hidden !== undefined && served(ui, "home")
            ? hidden
            : undefined;
        const leads =
          keyNumbers.length > 0 || leftOut === undefined
            ? described
            : await northStars(datasets);
        // Each team's own key numbers, for the teams of the groups shown
        // here: the reader can pick one of those, and its numbers then lead.
        const shownTeams = new Set(
          groups.flatMap((group) => group.teams ?? []),
        );
        const teamLists = (pages.shell.home?.teams ?? [])
          .filter(({ team }) => shownTeams.has(team))
          .map(({ team, metrics }) => ({
            team,
            metrics: metrics.filter((metric) => datasets.has(metric.dataset)),
          }));
        const unseen =
          (await leftOut?.(
            principal,
            [...leads, ...teamLists.flatMap(({ metrics }) => metrics)],
            requestId,
          )) ?? new Set<string>();
        const seen = (metric: NumberRef) =>
          !unseen.has(`${metric.dataset}.${metric.metric}`);
        const home =
          keyNumbers.length === 0
            ? {}
            : { home: { metrics: described.filter(seen) } };
        const homeTeams = teamLists
          .map(({ team, metrics }) => ({
            team,
            metrics: metrics.filter(seen),
            member:
              principal.kind === "person" && principal.roles.includes(team),
          }))
          .filter(({ metrics }) => metrics.length > 0);
        const homeHidden =
          keyNumbers.length === 0 ? leads.filter((each) => !seen(each)) : [];
        const chosen = shellParts(
          parts,
          ui,
          (path) => {
            const page = byPath.get(path);
            // A front screen has no entity to open.
            return (
              page !== undefined && page.parameter === null && visible.has(page)
            );
          },
          opened,
        );
        return {
          // ui says what the stack serves, so it does not vary by principal.
          answer: {
            days: dataDays,
            groups,
            ...(named.length > 0 && {
              team_names: Object.fromEntries(
                named.map(({ role, heading }) => [role, heading]),
              ),
            }),
            guides,
            guide_jobs,
            filters,
            ...(Object.keys(value_names).length > 0 && { value_names }),
            ...home,
            ...(homeHidden.length > 0 && { home_hidden: homeHidden }),
            ...(homeTeams.length > 0 && { home_teams: homeTeams }),
            exports,
            csv,
            ui,
            ...(apps.length > 0 && { apps }),
            ...(chosen !== undefined && { parts: chosen }),
            ...(sends && { sends: true as const }),
            ...(sends === "everyone" && { sends_everyone: true as const }),
          },
          // The goals entry and an app's are navigation, not a page read:
          // leave them out.
          rows:
            groups.reduce(
              (sum, group) =>
                sum + group.pages.filter((page) => !("app" in page)).length,
              0,
            ) + guides.reduce((sum, section) => sum + section.pages.length, 0),
        };
      },
      requestId,
    );

  return {
    resolvePage,
    appVersion,
    /** The filters a read of this page must name: one with a default opens on it. */
    neededFiltersOf: (path: string, queryable: ReadonlySet<string>) => {
      const page = byPath.get(path);
      return page === undefined
        ? []
        : filterDefinitions(page, queryable).filter(
            ({ needed, default: opens }) =>
              needed !== undefined && opens === undefined,
          );
    },
    /** The page's filters that take one value: an agent passes no second one. */
    pickOneFiltersOf: (path: string, queryable: ReadonlySet<string>) => {
      const page = byPath.get(path);
      return page === undefined
        ? []
        : filterDefinitions(page, queryable).filter(
            ({ pick }) => pick === "one",
          );
    },
    /** What an entity page at this path is read for, or null for any other page. */
    entityOf: (path: string, queryable: ReadonlySet<string>) => {
      const page = byPath.get(path);
      return page === undefined
        ? null
        : entityParameter(page, pages.record_types, queryable);
    },
    /**
     * The questions a page answers, for a list of pages the caller was already
     * allowed. Null where it asks none of its own, as for a sub page that only
     * carries its parent's answers.
     */
    purposeOf: (path: string) => {
      const page = byPath.get(path);
      const asked =
        page === undefined ? [] : questionsOf(ownAbout(page, pages.pages));
      return asked.length === 0 ? null : asked;
    },
    /** Whether Cerbos allows the action on the page and, for a sub page, its parent. */
    allows: async (principal: Principal, action: string, page: CatalogPage) =>
      (await decide(principal, [page], action))[0] === true,
    /**
     * One unaudited decision of `view` on the exact page at this path, no
     * parameters, and of its parent for a sub page: for a caller that
     * decides for other people and writes its own audit row.
     */
    mayViewPage: async (principal: Principal, path: string) => {
      const page = byPath.get(path);
      if (page === undefined || page.parameter !== null) return false;
      const [allowed] = await decide(principal, [page]);
      return allowed === true;
    },
    /**
     * The pages the person may open, with the blocks they see. When what they
     * may have of the limited figures cannot be read, those are left out so
     * every other link still answers; `exact` refuses instead, for a caller
     * that takes a block by its place. Saved blocks use the authored labels
     * because their stored keys identify the visible block as written.
     */
    linkPages: (
      principal: Principal,
      requestId?: string,
      exact = false,
      labels: "display" | "authored" = "display",
    ) =>
      auditedRead(
        audit,
        "page",
        principal,
        "pages",
        async () => {
          const listed = pages.pages.filter((page) => page.parameter === null);
          const [decisions, datasets, queryable] = await Promise.all([
            decide(principal, listed),
            visibleDatasets(authorizer, catalog, principal),
            visibleDatasets(authorizer, catalog, principal, "query"),
          ]);
          const allowed = new Set(datasets);
          const visible = listed.filter((_, index) => decisions[index]);
          // The same blocks at the same places as getPage answers.
          const readable = visible.map((page) =>
            visibleSections(page.sections, allowed, new Set(queryable)),
          );
          // One limited figure never takes the links of every page with it.
          const { pages: shown, masking } = await readableFigures(
            {
              pool,
              authorizer,
              catalog,
              placements,
              mayOpen: mayOpen(principal),
            },
            principal,
            readable,
          ).catch((error: unknown) => {
            if (
              exact ||
              !(error instanceof ServiceError && error.status === 503)
            )
              throw error;
            logger?.warn("limited figures left out of the page links", {
              error:
                error.cause instanceof Error ? error.cause.message : error.code,
            });
            return { pages: wholeFigures(readable), masking: undefined };
          });
          const names =
            labels === "display"
              ? await figureNames(
                  visible.map(({ path }) => path),
                  allowed,
                )
              : new Map<string, string>();
          return {
            answer: visible.map(({ path, title }, index) => ({
              path,
              title,
              sections: namedFigures(shown[index] ?? [], names),
            })),
            rows: visible.length,
            ...(masking && { masking }),
          };
        },
        requestId,
      ),
    /**
     * How long the reader's browser may show an answer again without asking,
     * and the version that ends it early. Reads no data: not audited.
     */
    getCache: async (principal: Principal) => ({
      version: await answerVersion(pool, principal, digest, days.today()),
      fresh_seconds: pages.shell.cache?.fresh_seconds ?? FRESH_SECONDS,
    }),
    /**
     * The menu, its filters and guides, without an app of the project: an
     * export, a print, a warm-up and an assistant have no use for one.
     * `home: true` is for a caller that draws the home's key numbers: it leaves
     * out the ones this reader may not see.
     */
    getShell: async (
      principal: Principal,
      requestId?: string,
      options: { home?: boolean } = {},
    ) => {
      const shell = await readShell(principal, requestId, options);
      return {
        ...shell,
        groups: shell.groups.map((group) => ({
          ...group,
          pages: group.pages.filter((entry) => "title" in entry),
        })),
      };
    },
    /** What the web app draws its frame from: the above, and the apps this person may open. */
    getWebShell: (principal: Principal, requestId?: string) =>
      readShell(principal, requestId, { home: true, apps: true }),
    getPage: (
      principal: Principal,
      path: string,
      requestId?: string,
      mode: "display" | "plan" = "display",
      /** The key an entity page is read for, in place of the one in its path, as an export names it. */
      key?: string,
    ) => {
      const found = candidates(path);
      return auditedRead(
        audit,
        "page",
        principal,
        found[0] === undefined
          ? invalidName(path)
          : `page:${found[0].page.path}`,
        async () => {
          // A reader's datasets, actions and record types are the same
          // questions whichever page is read. Asked with the page's own
          // decision, they reach Cerbos in its one check instead of a second
          // check after it. A page that is missing or refused answers as it
          // did, and leaves no rejection behind. A report preview and a page
          // export keep the page's answer first: the preview records the
          // catalog it was shown.
          const queriesAnyway =
            found.some(
              ({ page }) =>
                page.parameter !== null ||
                // Its answer names a dataset to ask for the values.
                Object.values(page.filter_options ?? {}).some(
                  (option) => "needed" in option,
                ),
            ) ||
            pages.actions.length > 0 ||
            pages.value_names !== undefined ||
            pages.record_types.some((type) => type.entity !== undefined);
          const entities = new Set([
            ...pages.actions.flatMap(entitiesOf),
            ...pages.record_types.flatMap((type) =>
              type.entity === undefined ? [] : [type.entity],
            ),
          ]);
          const pageIndependent = async () => {
            // Built before any question starts: an entry that cannot become
            // a resource refuses the lot, with nothing left running.
            const types = pages.record_types.map((type) =>
              recordTypeResource(type),
            );
            const run = runQuestions(
              authorizer,
              principal,
              pages.actions,
              pages.actions,
            );
            return Promise.allSettled([
              visibleDatasets(authorizer, catalog, principal),
              queriesAnyway
                ? visibleDatasets(authorizer, catalog, principal, "query")
                : undefined,
              run(),
              authorizeInChunks(authorizer, principal, "read", types),
              Promise.allSettled(
                [...entities].map(async (entity) => ({
                  entity,
                  datasets: await recordDatasets(pool, {
                    name: entity,
                    entity,
                  }),
                })),
              ).then(inOrder),
            ]);
          };
          const early =
            principal.observePreviewCatalog || principal.page_export
              ? undefined
              : pageIndependent();
          early?.catch(() => undefined);
          let chosen: Awaited<ReturnType<typeof resolvePage>>;
          try {
            chosen = await resolvePage(principal, path);
          } catch (error) {
            // A missing or refused page answers once what was asked with it
            // has settled, so no read outlives the answer.
            await early?.catch(() => undefined);
            throw error;
          }
          const { page } = chosen;
          const value =
            key !== undefined && page.parameter !== null ? key : chosen.value;
          // A print sees only the datasets its export pinned. The same person
          // without those pins is the reader whose screen it draws.
          const { page_export: pins, ...reader } = principal;
          // A script's block and a table of several datasets are cut by what
          // the reader may query, not only by what they may see described.
          const hasCustom = page.sections.some((section) =>
            section.blocks.some((block) =>
              Object.entries(block).some(
                ([name, inputs]) =>
                  name === "custom" ||
                  inputs.code !== undefined ||
                  name === "table",
              ),
            ),
          );
          // Once the page is chosen, none of these reads needs another's
          // answer: each is asked at once, so the page waits for the
          // slowest of them rather than for their sum.
          const [
            [
              described,
              queriedAnyway,
              actionDecisions,
              typeDecisions,
              memberships,
            ],
            family,
            list,
            queriedForPage,
            onScreen,
          ] = inOrder(
            await Promise.allSettled([
              (early ?? pageIndependent()).then((outcomes) =>
                inOrder(outcomes),
              ),
              familyOf(principal, page, value),
              // The way back is the screen's: a plan, a print and a preview have none.
              mode === "display" &&
              pins === undefined &&
              !principal.observePreviewCatalog
                ? listOf(principal, page)
                : undefined,
              hasCustom && !queriesAnyway
                ? visibleDatasets(authorizer, catalog, principal, "query")
                : undefined,
              pins === undefined
                ? undefined
                : Promise.all([
                    visibleDatasets(authorizer, catalog, reader),
                    visibleDatasets(authorizer, catalog, reader, "query"),
                  ]),
            ]),
          );
          const queried = queriedAnyway ?? queriedForPage;
          const datasets = new Set(described);
          const allowed = queried === undefined ? datasets : new Set(queried);
          const visibleEntities = queryableEntities(memberships, allowed);
          // A record source permits reading notes. Only a query grant may also
          // supply a grouping, a header, filter choices or stored value names.
          const queryable =
            pins === undefined
              ? allowed
              : new Set(
                  pins.query_datasets.filter((name) => allowed.has(name)),
                );
          // Whether the reader sees the entity the page is opened for, asked
          // beside the page's other reads. A print was asked for by a reader
          // whose own page answered it, and a plan runs no query of its own.
          const entityFound =
            mode === "display" && pins === undefined
              ? entityShown(principal, page, value, queryable, requestId)
              : Promise.resolve(true);
          entityFound.catch(() => undefined);
          // The hidden figures leave their blocks before the export's pins are
          // applied: the export pinned no dataset for them, and the pins drop a
          // whole block for one dataset they lack. So a print keeps the blocks,
          // and their places, its reader has on screen. The pins come last and
          // decide everything the answer holds.
          const [seen, askable] =
            onScreen === undefined
              ? [datasets, queryable]
              : [new Set(onScreen[0]), new Set(onScreen[1])];
          // A block's words are cut by what its reader sees. Where an export's
          // pins then cut a print further, it keeps the title of its screen.
          const [onScreenSections = []] = withoutApplies(
            [sectionsInView(page.sections, seen, askable)],
            ({ source }) => seen.has(source) && askable.has(source),
          );
          const {
            pages: [figures = []],
            masking,
          } = await readableFigures(
            {
              pool,
              authorizer,
              catalog,
              placements,
              mayOpen: mayOpen(principal),
            },
            principal,
            [onScreenSections],
          );
          const projected = visibleSections(
            figures,
            datasets,
            queryable,
            pins === undefined ? undefined : (block) => block,
          );
          const header = visibleHeader(
            page.header,
            datasets,
            queryable,
            projected,
          );
          const ownDates = allDates(projected, header, servedApps(pages));
          const visible = ownDates
            ? projected.map((section) => ({
                ...section,
                blocks: section.blocks.map((block): Block =>
                  block.custom
                    ? { ...block, custom: { ...block.custom, dates: "own" } }
                    : block,
                ),
              }))
            : projected;
          const filters = ownDates
            ? page.filters.filter(
                (name) =>
                  !pages.shell.filters.some(
                    (filter) =>
                      filter.name === name &&
                      (filter.kind === "period" || filter.kind === "compare"),
                  ),
              )
            : page.filters;
          const measured = withHeaderMetrics(visible, header);
          const needsAreas = visible.some((section) =>
            section.blocks.some((block) =>
              ["areas", "metrics", "metric_list"].some((name) => name in block),
            ),
          );

          // Planning reads the dates it needs separately. The browser's
          // page definition also describes its metrics and their freshness.
          const displayMetadata =
            mode === "display" &&
            !principal.page_export &&
            !principal.observePreviewCatalog &&
            !principal.impersonation;
          const nativeMetrics =
            displayMetadata && principal.kind !== "service_account"
              ? descriptorMetricNames(measured)
              : [];
          // Only the metrics of sections this principal may see: the
          // freshness of a hidden block's metric is never asked for.
          const freshnessMetrics = displayMetadata
            ? pageMetricNames(measured)
            : [];
          const shownNames: PageNames = {
            metrics: nativeMetrics,
            dimensions:
              displayMetadata && principal.kind !== "service_account"
                ? describedDimensionNames(visible)
                : [],
          };
          const viewer =
            principal.kind === "anonymous"
              ? "anonymous"
              : `person:${principal.id}`;
          // Independent catalog reads for the visible sections.
          // Words for a drawing are for a page that is shown, in every place
          // it is shown; a plan reads none.
          const wantsDrawn =
            mode === "display" ? drawnMetricWants(visible) : [];
          const [
            tree,
            descriptors,
            descriptions,
            freshness,
            labels,
            drawn,
            shown,
            live,
            dataDays,
          ] = inOrder(
            await Promise.allSettled([
              needsAreas ? catalogService.catalogTree(principal) : null,
              nativeMetrics.length === 0
                ? undefined
                : catalogService.pageMetricDescriptors(
                    principal,
                    nativeMetrics,
                    { row: tableMetricNames(measured) },
                  ),
              shownNames.metrics.length + shownNames.dimensions.length === 0
                ? undefined
                : catalogService.pageDescriptions(principal, shownNames),
              freshnessMetrics.length === 0
                ? undefined
                : catalogService.pageDataFreshness(principal, freshnessMetrics),
              figureNames([page.path], datasets),
              wantsDrawn.length === 0
                ? undefined
                : catalogService.drawnMetrics(principal, wantsDrawn).then(
                    (answer) => answer,
                    // Not decided: the page comes without its words, never
                    // with metrics nobody has ruled on.
                    (error: unknown) => {
                      logger?.warn("a drawing's metric words are not decided", {
                        page: page.path,
                        error:
                          error instanceof Error ? error.message : "failed",
                      });
                      return undefined;
                    },
                  ),
              entityFound,
              // A plan reads nothing of an app.
              mode === "display"
                ? liveColumns(
                    {
                      authorizer,
                      pool,
                      filters: pages.shell.filters,
                      mayOpen: mayOpen(principal),
                      logger,
                    },
                    principal,
                    servedApps(pages),
                    visible,
                  )
                : undefined,
              pins === undefined
                ? days.read({
                    datasets,
                    named: measured.flatMap(({ blocks }) =>
                      blocks.flatMap((block) =>
                        Object.entries(block).flatMap(([kind, inputs]) =>
                          metricsOfBlock(kind, inputs),
                        ),
                      ),
                    ),
                  })
                : (pins.days ?? { today: pins.reference_date }),
            ]),
          );
          // The answer a missing page gets, after the same reads.
          if (!shown) throw notFound("page_not_found");
          const offered = offeredActions(
            pages.actions,
            actionDecisions,
            visibleEntities,
          );
          const sections = namedFigures(
            mode === "display"
              ? await heldFill(
                  { pool, authorizer, logger },
                  principal,
                  offered,
                  await heldOpens(
                    { pool, authorizer, logger },
                    principal,
                    servedApps(pages),
                    visible,
                  ),
                )
              : visible,
            labels,
          );
          const keysHeld =
            mode === "display"
              ? await heldActions(
                  { pool, authorizer, logger },
                  principal,
                  offered,
                  visible,
                )
              : new Set<string>();
          const visibleMetrics = new Set(
            tree?.domains.flatMap((domain) =>
              domain.metrics.map(
                (metric) => `${metric.dataset}.${metric.name}`,
              ),
            ),
          );
          const entity = entityParameter(page, pages.record_types, queryable);
          const value_names = readableValueNames(pages, catalog, queryable);
          // Only what this person may run: a name alone says that it exists.
          const own =
            principal.page_export || principal.observePreviewCatalog
              ? []
              : (page.actions ?? []).filter((name) =>
                  offered.some(
                    (action) =>
                      action.name === name && action.starts_from === "nothing",
                  ),
                );
          const answer: PageAnswer = {
            ...live,
            days: dataDays,
            ...(Object.keys(value_names).length > 0 && { value_names }),
            ...(freshness !== undefined && { data_freshness: freshness }),
            ...(descriptors !== undefined && {
              metric_descriptors: {
                viewer,
                items: descriptors,
              },
            }),
            ...(descriptions !== undefined && {
              descriptions: { viewer, ...descriptions },
            }),
            ...(drawn !== undefined && {
              drawn_metrics: { viewer, items: drawn },
            }),
            ...(principal.page_export && {
              reference_date: principal.page_export.reference_date,
            }),
            actions: offered.map((action) => {
              const services = serviceLabels(pages.connections, action.target);
              return offeredAction.strip().parse({
                ...action,
                ...(keysHeld.has(action.name) && {
                  target: { ...action.target, key_held: true },
                }),
                ...(services && { services }),
              });
            }),
            ...(own.length > 0 && { page_actions: own }),
            record_types: pages.record_types
              .filter(
                (type, index) =>
                  typeDecisions[index] &&
                  (type.attach !== undefined ||
                    (type.entity !== undefined &&
                      visibleEntities.has(type.entity))),
              )
              .map(({ name, entity, key, fields, attach, labels }) => ({
                name,
                entity,
                key,
                fields,
                labels: labels ?? [],
                attach:
                  attach === undefined || attach.metrics === "any"
                    ? attach
                    : {
                        ...attach,
                        metrics: attach.metrics.filter(({ dataset }) =>
                          datasets.has(dataset),
                        ),
                      },
              })),
            ...(needsAreas
              ? {
                  areas: (pages.areas ?? []).flatMap((area) => {
                    if (area.metrics === undefined)
                      return tree?.domains.some(
                        (domain) =>
                          domain.name === area.name ||
                          domain.name?.startsWith(`${area.name}.`),
                      )
                        ? [area]
                        : [];
                    const metrics = area.metrics.filter((metric) =>
                      visibleMetrics.has(`${metric.dataset}.${metric.metric}`),
                    );
                    return metrics.length === 0 ? [] : [{ ...area, metrics }];
                  }),
                }
              : {}),
            path: page.path,
            title: page.title,
            family,
            ...(list !== undefined && { list }),
            ...(header !== undefined && { header }),
            subtitle: page.subtitle,
            ...visibleHint(page, datasets),
            // Who may open the page sees what it is for; a print and a
            // preview draw none.
            ...(page.about !== undefined &&
              !principal.page_export &&
              !principal.observePreviewCatalog && { about: page.about }),
            labels: page.labels ?? [],
            kind: page.kind,
            ...(page.layout !== undefined && { layout: page.layout }),
            ...(page.class !== undefined && { class: page.class }),
            layout_definition: page.layout_definition,
            ...(page.reading_minutes !== undefined && {
              reading_minutes: page.reading_minutes,
            }),
            filters,
            filter_definitions: filterDefinitions(
              { ...page, filters },
              queryable,
            ),
            exports: page.exports,
            csv: page.csv,
            // Paper and previews draw no block's questions, so they get none.
            sections: principal.page_export
              ? withoutAbout(sections).map((section) => ({
                  ...section,
                  blocks: section.blocks.map((block): typeof block => {
                    if (block.alerts)
                      return {
                        alerts: {
                          ...block.alerts,
                          rules: pageAlertNames(block).filter((name) =>
                            principal.page_export?.alert_rules.includes(name),
                          ),
                        },
                      };
                    if (block.trend)
                      return {
                        trend: {
                          ...block.trend,
                          annotation_metrics: Object.keys(
                            principal.page_export?.attachment_sources
                              ?.annotation ?? {},
                          ),
                        },
                      };
                    // A print gets no descriptors and opens no breakdown.
                    return readableOrders(block, undefined);
                  }),
                }))
              : (principal.observePreviewCatalog
                  ? withoutAbout(sections)
                  : sections
                ).map((section) => ({
                  ...section,
                  blocks: section.blocks.map((block) =>
                    readableOrders(block, descriptors),
                  ),
                })),
            ...(!principal.page_export &&
              !principal.observePreviewCatalog && {
                block_keys: projected.map(({ blocks }) =>
                  blocks.map(addressKey),
                ),
              }),
            parameter:
              entity === null || value === null ? null : { ...entity, value },
          };
          // Audit the page served: when two paths collide, it may not be the first candidate.
          return {
            answer,
            rows: 1,
            resourceId: `page:${page.path}`,
            ...(masking && { masking }),
          };
        },
        requestId,
      );
    },
  };
}

export function pageRecordScopes(
  block: CatalogPage["sections"][number]["blocks"][number],
) {
  const records = block.records;
  const scopes: { record_type: string; history?: boolean }[] =
    typeof records?.type === "string"
      ? [{ record_type: records.type, history: records.history === true }]
      : [];
  for (const column of block.table?.columns ?? [])
    if (typeof column === "object" && "record" in column)
      scopes.push({ record_type: column.record });
  return scopes;
}

export function pageAlertNames(
  block: CatalogPage["sections"][number]["blocks"][number],
) {
  const rules = block.alerts?.rules;
  return typeof rules === "string"
    ? [rules]
    : Array.isArray(rules)
      ? rules.filter((name): name is string => typeof name === "string")
      : [];
}

/**
 * A tile's breakdown without the order of its values, unless the reader got the
 * metric's descriptor. The order names values from git, which a row rule may
 * keep from this reader; the descriptors already leave out every dataset one
 * protects.
 */
function readableOrders(
  block: CatalogPage["sections"][number]["blocks"][number],
  descriptors: Readonly<Record<string, unknown>> | undefined,
) {
  const tiles = block.kpi_tiles;
  if (!tiles?.metrics?.some((metric) => metric.breakdown?.order.length))
    return block;
  return {
    ...block,
    kpi_tiles: {
      ...tiles,
      metrics: tiles.metrics.map((metric) =>
        metric.breakdown === undefined ||
        descriptors?.[`${metric.dataset}.${metric.metric}`] !== undefined
          ? metric
          : { ...metric, breakdown: { ...metric.breakdown, order: [] } },
      ),
    },
  };
}
