import {
  columnsOf,
  figureAql,
  figureOf,
  mapHeatOf,
  mapMixOf,
  mapViews,
  tableLabel,
  tableSortName,
  tilesBreakDown,
} from "@metrics-book/charts/page-queries";
import { statementLines } from "@metrics-book/charts/profit-and-loss";

type Inputs = Readonly<Record<string, unknown>>;

/** A guide's figures: they show the guide's own period, not the page's. */
export const GUIDE_FIGURES: readonly string[] = [
  "equation",
  "bridge",
  "drivers",
  "metric_card",
  "areas",
  "metrics",
  "metric_list",
];
/** A guide's own words and word tables. */
export const GUIDE_WORDS: readonly string[] = ["prose", "glossary", "naming"];

/** A guide's lists of metrics: a way into the catalog, not a figure. */
const GUIDE_LISTS: readonly string[] = ["areas", "metrics", "metric_list"];
/** The figures the api explains: always the guide's period, also on a page with filters. */
export const EXPLAINED = ["bridge", "drivers"] as const;

/**
 * Whether a block of this kind can be a picture of its own. A guide's words
 * and lists cannot: they read as part of the text around them.
 */
export const drawnAlone = (kind: string) =>
  // A view of an app is in no picture: its frame is the app's own.
  kind !== "app" && !GUIDE_LISTS.includes(kind) && !GUIDE_WORDS.includes(kind);

/**
 * Whether a block of this kind reads the guide's period, the last 90 days
 * against the same days a year before, instead of the page's. `filtered` says
 * whether the page has a filter bar (`figureRanges`).
 */
export const readsGuidePeriod = (kind: string, filtered: boolean) =>
  EXPLAINED.some((name) => name === kind) ||
  (!filtered && GUIDE_FIGURES.includes(kind));

const everyFigure = (
  blocks: readonly Inputs[],
  holds: (kind: string) => boolean,
) => {
  const kinds = blocks
    .flatMap((block) => Object.keys(block))
    .filter((kind) => !GUIDE_WORDS.includes(kind));
  return kinds.length > 0 && kinds.every(holds);
};

/** Whether every figure of these blocks reads the guide's period, and there is one. */
export const onlyGuidePeriod = (blocks: readonly Inputs[], filtered: boolean) =>
  everyFigure(blocks, (kind) => readsGuidePeriod(kind, filtered));

/**
 * Whether these blocks are explained figures alone. Those read the whole
 * metric: no page filter and no entity narrows them, so nothing may name one
 * above their numbers.
 */
export const onlyExplained = (blocks: readonly Inputs[]) =>
  everyFigure(blocks, (kind) => EXPLAINED.some((name) => name === kind));

/**
 * A block's picture, as the web asks for it and the api takes it: drawn at the
 * width of the block on its reader's screen, from a phone's block to a wide
 * screen's, laid out for the reader's window, with a margin on every side
 * (`--mb-space-6` in print.css). The runner and the database check the same
 * bounds again (report_previews.py, `page_export_width`).
 */
export const PICTURE_WIDTHS = { least: 160, most: 2000 } as const;
export const PICTURE_WINDOWS = { least: 320, most: 4000 } as const;
export const PICTURE_MARGIN = 24;

/**
 * What a reader may choose: one of the values the block's own definition
 * offers, several of them, or, where only the data knows them, any text of
 * this form.
 */
type Offer = {
  values: readonly string[] | RegExp;
  several?: true;
  /** What to send, where `values` is a form. */
  words?: string;
};

/** Text only the reader or the data knows: short, and free of control characters. */
const TEXT = /^\P{Cc}{1,200}$/u;

/** A figure of a block that offers several, by its name and what limits it. */
export const figureId = (ref: { dataset: string; metric: string }) =>
  `${ref.dataset}.${figureAql(ref)}`;

const metricsOf = (inputs: Inputs): string[] =>
  (Array.isArray(inputs.metrics) ? (inputs.metrics as unknown[]) : []).flatMap(
    (value) => {
      const figure = figureOf(value);
      const { dataset } = (value ?? {}) as Inputs;
      return figure === null || typeof dataset !== "string"
        ? []
        : [figureId({ dataset, ...figure })];
    },
  );

const on = (offered: boolean): Offer => ({ values: offered ? ["1"] : [] });
const metric = (inputs: Inputs): Offer => ({ values: metricsOf(inputs) });

/**
 * What a reader may choose on one block beside the page's filters, and what
 * the block offers: the metric it shows, how it is drawn, how its rows stand.
 * A picture of the block names each choice as a filter,
 * `<block>.<section>.<index>.<choice>`, so it draws what its reader sees. The
 * web's `useBlockView` takes only a choice listed here.
 */
const VIEWS = {
  trend: {
    metric,
    view: () => ({ values: ["chart", "table"] }),
  },
  pivot: { metric },
  map: {
    metric: (inputs) => ({
      values: [
        ...metricsOf(inputs),
        ...(typeof inputs.category === "string" ? ["category"] : []),
        // What each place has more of, where the map compares its parts.
        ...(mapMixOf(inputs) === null ? [] : ["mix"]),
      ],
    }),
    view: (inputs) => ({ values: mapViews(inputs) }),
    types: (inputs) => ({
      values: typeof inputs.category === "string" ? TEXT : [],
      several: true,
      words: "types of place, each at most 200 characters",
    }),
    heatless: (inputs) => on(mapHeatOf(inputs) !== null),
  },
  table: {
    sort: (inputs) => ({
      values: [
        ...new Set([
          ...columnsOf(inputs).map((column) => tableSortName(column)),
          ...[tableLabel(inputs) ?? []].flat(),
        ]),
      ],
    }),
    direction: () => ({ values: ["asc", "desc"] }),
    page: () => ({
      values: /^(?:0|[1-9][0-9]{0,5})$/u,
      words: "a page number, from 0",
    }),
    segment: (inputs) => ({
      // A reader's own rows ("Mine") are found by who reads, and the renderer
      // is nobody.
      values: Object.entries((inputs.segments ?? {}) as Inputs).flatMap(
        ([dimension, values]) =>
          Array.isArray(values)
            ? values.map((value) => `${dimension}:${String(value)}`)
            : [],
      ),
    }),
    search: (inputs) => ({
      values: inputs.search === true ? TEXT : [],
      words: "at most 200 characters",
    }),
  },
  kpi_tiles: { unfolded: (inputs) => on(tilesBreakDown(inputs)) },
  profit_and_loss: {
    folded: (inputs) => ({
      values: statementLines(inputs)
        .filter((line) => line.children.length > 0)
        .map((line) => String(line.index)),
      several: true,
    }),
  },
  waterfall: { scale: () => ({ values: ["zoomed", "zero"] }) },
} satisfies Record<string, Record<string, (inputs: Inputs) => Offer>>;

export type ViewedBlock = keyof typeof VIEWS;
export type BlockView<Kind extends ViewedBlock> = keyof (typeof VIEWS)[Kind] &
  string;

/** The filter that names a choice on the block at `place`, such as "trend.0.1.metric". */
export const blockViewKey = <Kind extends ViewedBlock>(
  kind: Kind,
  place: string,
  view: BlockView<Kind>,
) => `${kind}.${place}.${view}`;

/** The filter that keeps the place a page's map shows: it moves the map and no number. */
export const MAP_PLACE = "map_place";

const KEY = /^([a-z_]+)\.(\d+\.\d+)\.([a-z_]+)$/u;
const OPEN_ROWS = /^table\.\d+\.\d+\.(?:open|openall|closed)$/u;

/**
 * The block a key's choice is on; undefined for any other filter. The rows a
 * table has open are named alike and are no part of this: every file takes them.
 */
export function blockViewOf(
  key: string,
): { kind: string; place: string; view: string } | undefined {
  const [, kind, place, view] = KEY.exec(key) ?? [];
  return kind === undefined ||
    place === undefined ||
    view === undefined ||
    OPEN_ROWS.test(key)
    ? undefined
    : { kind, place, view };
}

/** What the block offers for a choice; undefined for a choice it does not have. */
export function blockViewOffer(
  block: Inputs | undefined,
  { kind, view }: { kind: string; view: string },
): Offer | undefined {
  const inputs = block?.[kind];
  const views: Readonly<Record<string, (inputs: Inputs) => Offer>> | undefined =
    Object.hasOwn(VIEWS, kind) ? VIEWS[kind as ViewedBlock] : undefined;
  if (typeof inputs !== "object" || inputs === null) return undefined;
  return views !== undefined && Object.hasOwn(views, view)
    ? views[view]?.(inputs as Inputs)
    : undefined;
}

/** Whether a block offers every value a choice names. */
export const offersView = (
  { values, several }: Offer,
  chosen: readonly string[],
): boolean =>
  (several === true || chosen.length === 1) &&
  chosen.every((each) =>
    values instanceof RegExp ? values.test(each) : values.includes(each),
  );
