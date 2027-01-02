import { CHANNEL_TARGET } from "./channel-reader.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { waterfallOf } from "@metrics-book/charts/waterfall";
import { aqlLiteral } from "@metrics-book/charts/page-queries";
import type { AccessResource, Asking, Does } from "./authorize.js";
import { LABEL_NAME } from "./labels.js";
import { EVERYONE } from "./principal.js";
import { z } from "zod";
import { goalPlan } from "../services/goals-shapes.js";
import { DEFAULT_UI, type Ui, uiSchema } from "../services/ui.js";

const name = z.string().min(1);
/** A definition's labels: they organize and never decide access. */
const labels = z.array(z.string().regex(LABEL_NAME)).max(20);
const metric = z.strictObject({ metric: name, dataset: name });
/** What a column is to a drawing of its table; `mb check` holds the rest (one each, in pairs). */
const columnRole = z.enum([
  "metric",
  "own",
  "low",
  "high",
  "healthy_low",
  "healthy_high",
  "group",
  "count",
  "small",
  "small_reason",
]);
/** A column's printed heading: 1 to 60 characters, as `mb check` holds it. */
const heading = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => Array.from(value).length <= 60,
    "is longer than 60 characters",
  )
  .refine(
    (value) => !/[\p{Cc}\p{Cf}]/u.test(value),
    "holds a control or invisible character",
  );
/**
 * The text behind a title's (?), and the metrics it links as mb build resolved
 * them: a reader who may not see one of them gets no hint (`visibleHint`).
 */
const hint = {
  hint: name.optional(),
  hint_metrics: z.array(metric).optional(),
};
/**
 * What limits a figure, resolved from metric_values.yml by mb build: a
 * dimension, its name as a reader knows it, and the values it keeps.
 */
const where = z
  .array(
    z.strictObject({
      field: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u),
      label: name,
      values: z
        .array(
          z.union([
            name.refine(
              (value) => aqlLiteral(value) !== null,
              "holds a control character",
            ),
            z.number(),
            z.boolean(),
          ]),
        )
        .min(1)
        .max(20)
        .refine((values) => new Set(values).size === values.length),
    }),
  )
  .min(1)
  .max(3);
/**
 * The page a tile's number opens, as mb build resolved it: its title, and every
 * filter it lists with the values the tile's `where` promises it (none for the
 * others), plus the filter that takes an entity page's key. The api leaves
 * every block's link out for a reader who may not open the page
 * (`readableFigures`).
 */
const tileLink = z.strictObject({
  page: name.refine(
    (path) => validPagePath(path) && !path.includes("["),
    "is no page path without an entity parameter",
  ),
  title: name,
  filters: z.record(name, z.array(name).max(20)),
  entity: name.optional(),
});
/**
 * The entities a tile is about, resolved by mb build: one field with one value
 * per entity, the values it applies to, and the dataset the page's header reads
 * it on.
 */
const appliesWhen = z.strictObject({
  field: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u),
  values: z
    .array(z.union([name, z.number(), z.boolean()]))
    .min(1)
    .max(20),
  source: name,
});

/** A layout's, a row's or a column's name, as `mb check` holds it. */
const layoutName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u);
/** A layout's `top_band`: a height in rem, as layout.schema.json holds it. */
const topBand = z.string().regex(/^[0-9]{1,2}(\.[0-9]{1,2})?rem$/u);
/** `class:` as mb build lists it: names of the project's own, or the kit's. */
const classList = z.array(layoutName).max(3);
/** A block's width in its section's six columns. */
const blockWidth = z.enum(["full", "half", "third", "two_thirds"]);
/** How many KPI tiles stand in one row. */
const tiles = z.strictObject({ per_row: z.number().int().min(2).max(6) });

/** The blocks whose metrics may be limited by `where`. */
const LIMITED_BLOCKS: ReadonlySet<string> = new Set(["kpi_tiles", "trend"]);
/** The grains a period record attaches to, as Postgres checks them. */
export const RECORD_GRAINS = [
  "day",
  "week",
  "month",
  "quarter",
  "year",
] as const;
export const navigationTeams = z
  .array(z.string().regex(/^[a-z][a-z0-9_]*$/u))
  .min(1)
  .refine((teams) => new Set(teams).size === teams.length);
const exportsSchema = z.array(
  z.enum(["present", "markdown", "pdf", "pptx", "png"]),
);
const filter = z
  .strictObject({
    name,
    kind: z.enum(["period", "compare", "currency", "dimension"]),
    dimension: name.optional(),
    default: z.json().optional(),
    /** A reader picks one value of this dimension filter at a time. */
    pick: z.literal("one").optional(),
    /** False where the filter's list is never narrowed by the other chosen filters. */
    narrowed: z.boolean().optional(),
    /** The filter this one is under: it never narrows that one, nor anything above it. */
    under: name.optional(),
  })
  .refine(
    (entry) => entry.kind !== "dimension" || entry.dimension !== undefined,
  );
/** Minutes to read, computed by mb build (G2); never written by hand. */
export const readingMinutes = z.number().nonnegative().max(600);
/** A page path is plain segments: no control characters, backslash, empty, `.` or `..`. */
export const validPagePath = (path: string) =>
  !/[\\\p{Cc}]/u.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
/**
 * A section anchor as mb build compiles it: lower case letters and digits in
 * runs joined by single dashes, nothing else.
 */
const guideAnchor = z
  .string()
  .regex(/^[\p{Ll}\p{Lo}\p{N}]+(?:-[\p{Ll}\p{Lo}\p{N}]+)*$/u);
/** The core features a guide may hang on: the api shows it only while the feature is on. */
export const guideFeature = z.enum(["goals", "book"]);
/** An app's name, or a name inside its file, as `mb check` holds them. */
const appName = z.string().regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u);
/**
 * The folder of its group an entry stands in. Each entry carries it, and the
 * group's list stays flat: whoever walks a group's pages meets every one, and a
 * folder with nothing in it for a reader is nowhere in what they get.
 */
const menuFolder = z.strictObject({ name, icon: name.optional() });
export type MenuFolder = z.infer<typeof menuFolder>;
type InFolder = { folder?: MenuFolder | undefined };
type ProjectAppEntry = InFolder & { app: string; screen?: string | undefined };
type ServedEntry =
  | string
  | (InFolder & { app: "goals" })
  | (InFolder & {
      page: string;
      badge?: z.infer<typeof metric> | undefined;
      icon?: string | undefined;
    });
/** Whether a shell entry is one of the core's own, not an app of the project. */
export const isServed = (
  entry: ServedEntry | ProjectAppEntry,
): entry is ServedEntry =>
  typeof entry === "string" || !("app" in entry) || entry.app === "goals";
/** The front screen of a section a project replaced: a page, or an app's screen. */
const frontScreen = z.union([
  z.strictObject({ page: name }),
  z.strictObject({ app: appName, screen: appName }),
]);
/** A navigation script of the project's own, as mb build read it from shell/. */
const navScript = z.strictObject({
  text: z
    .string()
    .refine((text) => Buffer.byteLength(text) <= 262_144, "at most 256 KiB"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const navLists = { hide: z.array(name), order: z.array(name) };
/** shell.yml `parts`, checked by mb build; left out when the project chose nothing. */
export const shellParts = z.strictObject({
  nav: z
    .union([
      z.strictObject({
        template: z.enum(["side", "none"]),
        ...navLists,
      }),
      z.strictObject({
        template: z.string().regex(/^shell\/[a-z][a-z0-9_]*\.js$/u),
        place: z.enum(["side", "top"]),
        size: z.number().int().min(40).max(480),
        ...navLists,
        code: navScript,
      }),
    ])
    .optional(),
  screens: z
    .strictObject({
      home: frontScreen.optional(),
      catalog: frontScreen.optional(),
      goals: frontScreen.optional(),
      questions: frontScreen.optional(),
      reports: frontScreen.optional(),
    })
    .optional(),
});
const shell = z.strictObject({
  parts: shellParts.optional(),
  groups: z
    .array(
      z.strictObject({
        name,
        teams: navigationTeams.optional(),
        /** The Metrics Book: at most one group, whose pages are the guides. */
        book: z.boolean().optional(),
        pages: z.array(
          z.union([
            name,
            z.strictObject({
              app: z.literal("goals"),
              folder: menuFolder.optional(),
            }),
            z.strictObject({
              page: name,
              badge: metric.optional(),
              icon: name.optional(),
              folder: menuFolder.optional(),
            }),
            z.strictObject({
              app: appName.refine((app) => app !== "goals"),
              screen: appName.optional(),
              folder: menuFolder.optional(),
            }),
          ]),
        ),
      }),
    )
    .refine(
      (groups) => groups.filter((group) => group.book === true).length <= 1,
      "At most one shell group is the Metrics Book",
    ),
  filters: z.array(filter),
  /**
   * The Guides tree mb build resolved (hide, replaces and sections applied):
   * each section's pages in order. A catalog built before it has none.
   */
  guides: z
    .array(
      z.strictObject({
        key: z.enum(["start", "book", "read", "plan", "follow"]),
        title: name,
        pages: z.array(
          z.strictObject({
            path: name.refine(validPagePath),
            /** True for a guide the core ships, false for the project's own. */
            core: z.boolean(),
            feature: guideFeature.nullable(),
            /** A core guide's common jobs, each pointing at one of its sections. */
            jobs: z
              .array(
                z.strictObject({
                  title: name,
                  line: name,
                  anchor: guideAnchor,
                }),
              )
              .optional(),
          }),
        ),
      }),
    )
    .optional(),
  /**
   * The home's key numbers in their order, and each team's own; mb check
   * allows at most 8 a list and only teams a group names.
   */
  home: z
    .strictObject({
      metrics: z.array(metric).max(8).optional(),
      teams: z
        .array(
          z.strictObject({
            team: name,
            metrics: z.array(metric).min(1).max(8),
          }),
        )
        .optional(),
    })
    .optional(),
  exports: exportsSchema,
  csv: z.boolean(),
  /** What the stack serves; mb build always writes it, a catalog built before the block has none. */
  ui: uiSchema.optional(),
  /** shell.yml `cache`; a catalog built before it has none, read as 300. */
  cache: z
    .strictObject({ fresh_seconds: z.number().int().min(0).max(3600) })
    .optional(),
});
/** What a tile unfolds into, resolved from metric_values.yml by mb build. */
const breakdown = z.strictObject({ by: name, order: z.array(name) });
/** The places a map shows in street detail, sized and named as `mb check` holds them. */
const places = z
  .array(
    z.strictObject({
      name: name
        .refine((value) => Array.from(value).length <= 60)
        .refine((value) => !/\p{Cc}/u.test(value)),
      bounds: z
        .strictObject({
          west: z.number().min(-180).max(180),
          south: z.number().min(-85).max(85),
          east: z.number().min(-180).max(180),
          north: z.number().min(-85).max(85),
        })
        .refine(
          (value) => value.west < value.east && value.south < value.north,
        ),
    }),
  )
  .min(1)
  .max(30)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.name)).size === entries.length,
  );
/** A custom block's settings: pairs, so no key of theirs reads as one of the catalog's. */
const setting = z.union([z.string(), z.number(), z.boolean()]);
const settings = z
  .array(
    z.strictObject({
      name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
      value: z.union([setting, z.array(setting)]),
    }),
  )
  .max(16);
/**
 * The `about:` rows of a page or a block as mb build writes them: each answer
 * with its section's id, name and origin.
 */
const aboutEntry = z.strictObject({
  section: name,
  name,
  origin: z.enum(["core", "project"]),
  text: name,
});
const aboutRows = z.array(z.array(aboutEntry).min(1)).min(1);
/** A block's rows, where a question may name the press it needs. */
const blockAboutRows = z
  .array(
    z
      .array(
        aboutEntry.extend({
          opens: z.strictObject({ split: name }).optional(),
        }),
      )
      .min(1),
  )
  .min(1);
/** A block's own name and questions, the same on every kind of data block. */
const words = {
  title: name.optional(),
  about: blockAboutRows.optional(),
} as const;
/** A table's column or a tile's figure an app answers live: `from` is app.part. */
const liveColumn = z.strictObject({
  from: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u),
  column: z.string().regex(/^[a-z][a-z0-9_]*$/u),
});
/** A view of an app as a block: `view` is app.view; mb build fills the height. */
const appBlock = z.object({
  view: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u),
  height: z.number().int().min(120).max(800),
});
const inputs = z
  .object({
    ...hint,
    class: classList.optional(),
    /** An `app` block's view. */
    view: appBlock.shape.view.optional(),
    ...words,
    settings: settings.optional(),
    exports: exportsSchema.optional(),
    code: z
      .strictObject({
        text: z.string(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .optional(),
    datasets: z.array(name).optional(),
    places: places.optional(),
    metric: metric.optional(),
    metrics: z
      .array(
        metric.extend({
          breakdown: breakdown.optional(),
          label: heading.optional(),
          where: where.optional(),
          link: tileLink.optional(),
          applies_when: appliesWhen.optional(),
        }),
      )
      .optional(),
    /** The entry of an app's `opens` a table row opens by its key (D8). */
    open: z.strictObject({ app: name, name }).optional(),
    /** A table's `fill`: by action, the column each field starts from (D5). */
    fill: z.record(name, z.record(name, name)).optional(),
    /**
     * What a table's links said its rows are, where one was left out for this
     * reader (`keepLinks`). No page file writes it.
     */
    keyed: z.enum(["rows", "model"]).optional(),
    /** The dimensions a table's buttons split it by; its own rows are the first. */
    splits: z
      .array(
        z.strictObject({
          rows: name,
          button: heading.optional(),
          label: name.optional(),
          link: z.string().optional(),
          filter: name.optional(),
          dataset: name.optional(),
          dates: z.enum(["all", "rows"]).optional(),
          breakdown: z
            .strictObject({ by: name, kind: z.enum(["one", "several"]) })
            .optional(),
        }),
      )
      .min(2)
      .optional(),
    /**
     * A table's live columns, which mb build takes out of `columns`, and a
     * `kpi_tiles` block's live figures, out of `metrics` (D17).
     */
    live: z.array(liveColumn).min(1).optional(),
    /** A table's columns, or a pivot's one column dimension. */
    columns: z
      .union([
        z.array(
          z.union([
            name,
            metric.extend({
              bar: z.boolean().optional(),
              follows_period: z.literal(true).optional(),
              label: heading.optional(),
              where: where.optional(),
              hide_when_all_zero: z.boolean().optional(),
              role: columnRole.optional(),
              change: z.enum(["percent", "number"]).optional(),
              change_min: z.number().positive().optional(),
            }),
            z.strictObject({
              dimension: name,
              label: heading.optional(),
              role: columnRole.optional(),
              /** The entity page its value opens, by `key` or itself. */
              link: name.optional(),
              key: name.optional(),
            }),
            z.strictObject({ record: name, show: z.enum(["latest", "count"]) }),
          ]),
        ),
        name,
      ])
      .optional(),
  })
  .catchall(z.json());
// A waterfall reconciles all of its terms. Reject a malformed filter before
// the block is sent to any reader, including the export renderer.
const waterfall = z
  .strictObject({
    ...hint,
    ...words,
    width: blockWidth.optional(),
    class: classList.optional(),
    exports: exportsSchema.optional(),
    count: metric,
    start: metric.optional(),
    steps: z
      .array(
        z
          .strictObject({
            terms: z
              .array(metric.extend({ where: where.optional() }))
              .min(1)
              .max(4),
            label: heading.optional(),
            sign: z.union([z.literal(1), z.literal(-1)]).optional(),
            better: z.enum(["up", "down", "neither"]).optional(),
          })
          .refine(
            (step) =>
              step.label !== undefined ||
              (step.terms.length === 1 && step.terms[0]?.where === undefined),
            "A sum or filtered step needs a label.",
          ),
      )
      .min(1)
      .max(8),
    label: heading.optional(),
    rest: heading.optional(),
    scale: z.enum(["zero", "zoomed"]).optional(),
    empty_start: z.literal("zero").optional(),
    compare: z.boolean().optional(),
    completed_days: z.boolean().optional(),
  })
  .refine(
    (inputs) => waterfallOf(inputs) !== null,
    "Invalid waterfall inputs.",
  );
/** The most metrics a drawn table lists (the page schema holds the same). */
const TABLE_METRICS_MOST = 30;
const block = z
  .record(name, inputs)
  .refine((value) => Object.keys(value).length === 1)
  .superRefine((value, context) => {
    // A limited figure says so: it has a label of its own, and only a block
    // that reads the filter takes one, or it would pass for the whole metric.
    for (const [kind, { metrics, columns }] of Object.entries(value))
      for (const [list, entries, reads] of [
        ["metrics", metrics ?? [], LIMITED_BLOCKS.has(kind)],
        ["columns", Array.isArray(columns) ? columns : [], kind === "table"],
      ] as const)
        for (const [index, entry] of entries.entries()) {
          if (typeof entry === "string" || !("where" in entry)) continue;
          if (!reads || entry.label === undefined)
            context.addIssue({
              code: "custom",
              path: [kind, list, index, reads ? "label" : "where"],
              message: reads
                ? "A figure with a where needs a label."
                : "Only kpi_tiles, trend and table limit a metric with where.",
            });
        }
    if (value.waterfall) {
      const parsed = waterfall.safeParse(value.waterfall);
      if (!parsed.success)
        for (const issue of parsed.error.issues)
          context.addIssue({
            code: "custom",
            path: ["waterfall", ...issue.path],
            message: issue.message,
          });
    }
    if (value.app && !appBlock.safeParse(value.app).success)
      context.addIssue({
        code: "custom",
        path: ["app"],
        message: "An app block names a view as app.view and its height.",
      });
    const table = value.table;
    if (!table) return;
    // A drawn table lists at most 30 metrics, each of any dataset, as mb check
    // holds it, and names its own dataset: what it lists is told of by name
    // and meaning only, so the rows are never joined to it. The api leaves out
    // a listed metric whose dataset the reader may not open (tableInView).
    const listed = table.metrics ?? [];
    if (listed.length > TABLE_METRICS_MOST)
      context.addIssue({
        code: "custom",
        path: ["table", "metrics"],
        message: `A table lists at most ${String(TABLE_METRICS_MOST)} metrics.`,
      });
    if (listed.length > 0 && table.dataset === undefined)
      context.addIssue({
        code: "custom",
        path: ["table", "metrics", 0, "dataset"],
        message: "A table that lists metrics names its own dataset.",
      });
    // mb build names the dataset that decides the rows. Without it, columns of
    // several datasets have no main one to join on; and a joined row holds one
    // value per metric name.
    const metrics = new Map<string, string>();
    const columns = Array.isArray(table.columns) ? table.columns : [];
    for (const [index, column] of columns.entries()) {
      if (typeof column === "string" || !("metric" in column)) continue;
      const known = metrics.get(column.metric);
      if (known !== undefined && known !== column.dataset)
        context.addIssue({
          code: "custom",
          path: ["table", "columns", index, "dataset"],
          message: "A table reads a metric name from one dataset.",
        });
      metrics.set(column.metric, column.dataset);
    }
    if (table.dataset === undefined && new Set(metrics.values()).size > 1)
      context.addIssue({
        code: "custom",
        path: ["table", "dataset"],
        message:
          "A table whose metric columns come from several datasets names the one that decides its rows; rebuild the catalog with mb build.",
      });
  });
const audience = z.union([z.literal("everyone"), z.array(name).min(1)]);
/** A dimension as a query writes it. */
const fieldName = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
const layoutPart = z.enum([
  "title",
  "tabs",
  "filters",
  "views",
  "freshness",
  "actions",
  "actions.save",
  "actions.usage",
  "actions.alert",
  "actions.export",
  "actions.space",
  "questions",
]);
const layoutRow = z.strictObject({
  row: layoutName,
  sticky: z.boolean(),
  scroll: z.enum(["wrap", "sideways"]),
  class: classList,
  start: z.array(layoutPart).max(12),
  middle: z.array(layoutPart).max(12),
  end: z.array(layoutPart).max(12),
});
const layoutColumn = z.strictObject({
  name: layoutName,
  span: z.number().int().min(1).max(6),
  sticky: z.boolean(),
  class: classList,
});
/** A part's `class`, which every part takes. */
const partClass = { class: classList };
const layoutWidth = z.strictObject({
  top: z.array(layoutRow).max(6),
  body: z.strictObject({
    scroll: z.enum(["page", "block"]),
    /** The most the rows over the block may take; null on a page that scrolls. */
    top_band: topBand.nullable(),
    columns: z.array(layoutColumn).max(3),
    stack: z.array(layoutName).max(3),
    tiles,
  }),
  below: z.array(z.literal("questions")).max(8),
  top_bar: z.array(z.literal("actions.save")).max(1),
  settings: z.strictObject({
    title: z.strictObject({
      size: z.enum(["title", "heading"]),
      subtitle: z.enum(["hint", "line"]),
      crumb: z.enum(["above", "inline"]),
      facts: z.enum(["line", "inline"]),
      ...partClass,
    }),
    tabs: z.strictObject(partClass),
    filters: z.strictObject({
      period_first: z.boolean(),
      name_when_stuck: z.boolean(),
      ...partClass,
    }),
    views: z.strictObject(partClass),
    freshness: z.strictObject({
      size: z.enum(["chip", "icon"]),
      ...partClass,
    }),
    actions: z.strictObject({
      labels: z.enum(["words", "icons", "auto"]),
      counts: z.enum(["shown", "hidden"]),
      ...partClass,
    }),
    questions: z.strictObject(partClass),
    sections: z.strictObject(partClass),
  }),
});
/**
 * A page's layout resolved by mb build from the core's and the project's layout files
 * (packages/layouts/README.md): every width complete, every option filled.
 */
export const layoutDefinition = z.strictObject({
  name: layoutName,
  widths: z.strictObject({
    desktop: layoutWidth,
    tablet: layoutWidth,
    phone: layoutWidth,
  }),
});
export type LayoutDefinition = z.infer<typeof layoutDefinition>;

const page = z
  .strictObject({
    path: name.refine(validPagePath),
    title: name,
    /** The parent page's path when this is a sub page. */
    parent: name.refine(validPagePath).nullable(),
    /** The sub pages' full paths, in tab order. */
    subpages: z.array(name.refine(validPagePath)),
    /** The page's tab label in its family. */
    tab: name,
    subtitle: z.string(),
    ...hint,
    kind: z.enum(["dashboard", "guide"]),
    /** The page's layout by name; left out for `standard`. */
    layout: layoutName.optional(),
    class: classList.optional(),
    /** The page's layout at desktop, tablet and phone widths, resolved by mb build. */
    layout_definition: layoutDefinition,
    /** The page's own actions, by name: `mb check` lists none that needs a row. */
    actions: z.array(name).optional(),
    parameter: name.nullable(),
    dimension: name.nullable(),
    entity_datasets: z.array(name).optional(),
    /**
     * What names an entity page's entities, read by mb build from the block that
     * already labels them, that block's dataset, and every dataset that holds
     * the label. Left out when no block labels them.
     */
    entity_label: z
      .strictObject({
        dimension: name,
        dataset: name.nullable(),
        datasets: z.array(name),
      })
      .optional(),
    /**
     * What an entity page says of the open entity under its name, a tab's read
     * from the page it belongs to: the dataset mb build found to hold every
     * dimension, the status drawn as a chip, and the facts beside it.
     */
    header: z
      .strictObject({
        dataset: name,
        status: fieldName.optional(),
        image: fieldName.optional(),
        facts: z
          .array(
            z.union([
              z.strictObject({ dimension: fieldName, label: name }),
              metric.extend({
                label: name.optional(),
                follows_period: z.boolean().optional(),
              }),
            ]),
          )
          .max(6),
      })
      .optional(),
    filters: z.array(name),
    /**
     * What the page says of a filter beyond listing it: kept on the bar, or
     * needed before the page reads anything, with the datasets that hold its
     * values. Left out when every filter is a plain name.
     */
    filter_options: z
      .record(
        name,
        z.union([
          z.strictObject({ show: z.literal("always") }),
          z.strictObject({
            needed: z.enum(["one", "several"]),
            datasets: z.array(name),
          }),
        ]),
      )
      .optional(),
    exports: exportsSchema,
    csv: z.boolean(),
    audience,
    /** Keeps the page, and on an entity page its entities' names, out of search. */
    search: z.literal(false).optional(),
    labels: labels.optional(),
    reading_minutes: readingMinutes.optional(),
    /**
     * What the page is for, one entry per question row: the template section's
     * key and name, whether the core or the project named it, and the answer.
     * Left out when the page answers nothing.
     */
    about: aboutRows.optional(),
    /** The app routes a guide helps with, such as /goals; only a guide in the Guides tree has them. */
    screens: z.array(name).optional(),
    sections: z.array(
      z.strictObject({
        title: name.optional(),
        ...hint,
        class: classList.optional(),
        /** The column of the page's layout it stands in; left out, the first. */
        in: layoutName.optional(),
        tiles: tiles.optional(),
        blocks: z.array(block),
      }),
    ),
  })
  .refine((value) => (value.parameter === null) === (value.dimension === null))
  .refine(
    (value) => value.header === undefined || value.parameter !== null,
    "Only an entity page has a header",
  );
const field = z
  .strictObject({
    name,
    type: z.enum(["text", "number", "date", "bool", "choice", "person"]),
    required: z.boolean().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    scale: z.number().int().min(0).max(9).optional(),
    options: z.array(name).optional(),
  })
  .meta({ id: "PageField" });
/** `look` reads and `ask` changes something, once a person approved it. */
const assistantLevel = z.enum(["look", "ask"]);
export const action = z.strictObject({
  name,
  label: name,
  /** Fixed words shown above the button; they change no decision. */
  summary: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^{}\u0000-\u001f\u007f\u2028\u2029]+$/u)
    .optional(),
  /** Fixed words that head the result of a press that did everything. */
  done: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^{}\u0000-\u001f\u007f\u2028\u2029]+$/u)
    .optional(),
  entity: name,
  fields: z.array(field),
  target: z.union([
    z.strictObject({
      records: name,
      explanation: z.literal("annotation").optional(),
    }),
    z.strictObject({ connection: name, operation: name }),
  ]),
  roles: z.array(name).min(1),
  confirm: z.boolean().optional(),
  labels: labels.optional(),
});
export const recordType = z
  .strictObject({
    name,
    entity: name.optional(),
    key: name.optional(),
    attach: z
      .union([
        z.strictObject({
          metrics: z.union([z.literal("any"), z.array(metric)]),
          date: z.enum(["point", "range"]),
          narrow_by: z.array(name),
        }),
        z.strictObject({
          metrics: z.union([z.literal("any"), z.array(metric)]),
          date: z.literal("period"),
          grains: z.array(z.enum(RECORD_GRAINS)).min(1).optional(),
        }),
      ])
      .optional(),
    split_by: z
      .record(
        name,
        z
          .array(z.string().regex(/^[a-z][a-z0-9_]*$/u))
          .min(1)
          .refine((keys) => new Set(keys).size === keys.length),
      )
      .optional(),
    fields: z.array(field),
    edit: z.enum(["own", "role", "none", "owner"]),
    /** The metric tag keys whose values name the teams that write an owner-edited type. */
    owners_from: z.array(name).min(1).optional(),
    roles: z.array(name).optional(),
    publish: z.boolean().optional(),
    labels: labels.optional(),
  })
  .refine((value) =>
    value.attach === undefined
      ? value.entity !== undefined && value.key !== undefined
      : value.entity === undefined && value.key === undefined,
  )
  .refine(
    (value) => value.split_by === undefined || value.attach?.date === "period",
  )
  // An owner-edited type names where its owners come from, and only it does.
  .refine(
    (value) => (value.edit === "owner") === (value.owners_from !== undefined),
  );
const secretName = z.string().regex(/^CONNECTION__[A-Z0-9_]+$/);
// How each secret is sent. Names only: the api holds no value and builds no
// request. `mb check` says which combinations are sound.
const tokenHeader = {
  header: name.optional(),
  prefix: z.string().optional(),
};
const tokenAsk = {
  url: z.url({ protocol: /^https$/ }),
  scope: name.optional(),
  audience: name.optional(),
  extra: z.record(z.string(), name).optional(),
  token: name.optional(),
};
const tokenClient = {
  ...tokenAsk,
  ...tokenHeader,
  client_id: secretName,
  send: z.enum(["body", "basic"]).optional(),
};
const fromKey = z.union([name, z.strictObject({ field: name })]);
const connectionAuth = z.strictObject({
  headers: z
    .array(
      z.strictObject({
        name,
        secret: secretName,
        prefix: z.string().optional(),
      }),
    )
    .optional(),
  basic: z
    .strictObject({ username: secretName, password: secretName.optional() })
    .optional(),
  url: secretName.optional(),
  sign: z
    .strictObject({
      scheme: z.enum(["standard_webhooks", "hmac_sha256"]),
      secret: secretName,
      header: name.optional(),
      prefix: z.string().optional(),
      encoding: z.enum(["hex", "base64"]).optional(),
    })
    .optional(),
  query: z.strictObject({ name, secret: secretName }).optional(),
  client_credentials: z
    .strictObject({ ...tokenClient, client_secret: secretName })
    .optional(),
  jwt: z
    .strictObject({
      ...tokenHeader,
      algorithm: z.enum(["RS256", "ES256"]),
      key: secretName,
      key_field: name.optional(),
      key_id: fromKey.optional(),
      issuer: fromKey.optional(),
      subject: fromKey.optional(),
      claims: z
        .record(
          z.string(),
          z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
        )
        .optional(),
      lifetime: z.int().optional(),
      exchange: z
        .strictObject({
          ...tokenAsk,
          grant: z.enum(["jwt_bearer", "bearer"]).optional(),
        })
        .optional(),
    })
    .optional(),
  refresh_token: z
    .strictObject({
      ...tokenClient,
      client_secret: secretName.optional(),
      refresh_token: secretName,
      // A service that gives a new token at each use cannot be used yet.
      changes: z.literal(false),
    })
    .optional(),
});
const connection = z.strictObject({
  name,
  /** The service's name as a person reads it. */
  label: name.optional(),
  kind: z.literal("http"),
  origin: z.url({ protocol: /^https$/ }),
  secret_names: z.array(secretName).min(1),
  auth: connectionAuth.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  allow: z
    .array(
      z.strictObject({
        operation: name,
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
        // A POST that only reads, or a GET that changes something. Its digest does
        // not cover it: the sender asks the deployed file.
        reads: z.boolean().optional(),
        // Where a refusal stands in a 2xx answer. The sender alone reads it, from
        // the deployed file. As connection.schema.json bounds it.
        refused_at: z
          .array(
            z
              .string()
              .max(200)
              .regex(/^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)*$/),
          )
          .min(1)
          .max(5)
          .optional(),
        // Absent where the secret URL is the path.
        path: name.optional(),
        // Written by mb build where `auth` or `headers` is declared.
        digest: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      }),
    )
    .min(1),
});
/**
 * What is wrong with an alert condition's range, in a sentence that names the
 * fix, or undefined when its range is sound. `above` and `below` exclude their
 * value; `at_most` and `at_least` include theirs, so two bands meet with no gap
 * and no overlap. The values are JSON numbers, and two of them compare as the
 * decimal texts they are stored as.
 */
export function alertRangeProblem(when: unknown): string | undefined {
  if (typeof when !== "object" || when === null) return undefined;
  const has = (key: string) => key in when;
  const at = (key: string): unknown =>
    Object.entries(when).find(([k]) => k === key)?.[1];
  if (has("above") && has("below"))
    return "Use above with at_most for a range, never above and below together.";
  if (has("at_most") && !has("above"))
    return "at_most needs above; the range is above N and at_most M.";
  if (has("at_least") && !has("below"))
    return "at_least needs below; the range is below N and at_least M.";
  const top = at("at_most");
  const above = at("above");
  if (typeof top === "number" && typeof above === "number" && top <= above)
    return "at_most must be greater than above.";
  const bottom = at("at_least");
  const below = at("below");
  if (
    typeof bottom === "number" &&
    typeof below === "number" &&
    bottom >= below
  )
    return "at_least must be less than below.";
  return undefined;
}
export const alertConditionError = (issue: { input?: unknown }) =>
  alertRangeProblem(issue.input) ??
  "Use change with against, above with at_most, below with at_least, or outside: expected.";
/** A personal alert has no expected range, so its refusal does not offer one. */
export const personalAlertConditionError = (issue: { input?: unknown }) =>
  alertRangeProblem(issue.input) ??
  "Use change with against, above with at_most, or below with at_least.";
const rangeSound = (when: object) => alertRangeProblem(when) === undefined;
export const alertCondition = z.union(
  [
    z.strictObject({
      change: z.string().regex(/^[+\-±][0-9]+(?:\.[0-9]+)?%$/),
      against: z.enum(["prior_period", "prior_year"]),
    }),
    z
      .strictObject({ above: z.number(), at_most: z.number().optional() })
      .refine(rangeSound, "at_most must be greater than above."),
    z
      .strictObject({ below: z.number(), at_least: z.number().optional() })
      .refine(rangeSound, "at_least must be less than below."),
    z.strictObject({ outside: z.literal("expected") }),
  ],
  { error: alertConditionError },
);
/**
 * At most so many emails and so many Slack messages of one alert to one person
 * or channel, a calendar day, week or month. The inbox keeps every value.
 */
export const alertMaxMessages = z.strictObject(
  {
    count: z.number().int().min(1).max(100),
    per: z.enum(["day", "week", "month"]),
  },
  {
    error: "Use count from 1 to 100 and per day, week or month, or null.",
  },
);
export type AlertMaxMessages = z.infer<typeof alertMaxMessages>;
const decimalBound = z
  .string()
  .max(128)
  .regex(/^-?[0-9]+(?:\.[0-9]+)?$/u);
export const expectedRange = z.strictObject({
  min: decimalBound,
  max: decimalBound,
});
export type ExpectedRange = z.infer<typeof expectedRange>;

export const sharedAlertName = name.refine(
  (value) => !/^(?:personal|team)_[0-9a-f]{32}$/u.test(value),
  "Use a different name. This format is reserved for personal and team alerts.",
);
export const namedAlertRecipient = z
  .string()
  .regex(/^person:[A-Za-z0-9_-]{1,200}$/u);
const alertRecipient = z.union([
  z.string().regex(/^[a-z][a-z0-9_]*$/u),
  namedAlertRecipient,
  z.string().regex(CHANNEL_TARGET),
]);
const alertRule = z.strictObject({
  name: sharedAlertName,
  metric,
  when: alertCondition,
  expected: expectedRange.optional(),
  by: z.array(name).optional(),
  /** With by: leave out a group whose by values are all empty. */
  skip_empty: z.boolean().optional(),
  grain: z.enum(["day", "week", "month"]),
  severity: z.enum(["info", "warning", "critical"]),
  notify: z.array(alertRecipient).min(1),
  max_messages: alertMaxMessages.nullable().optional(),
  follow_up: z
    .strictObject({ records: name, assign: z.literal("owner") })
    .optional(),
  labels: labels.optional(),
});
export const catalogArea = z.object({
  name,
  label: name,
  question: name,
  line: z.string().optional(),
  order: z.number().int().optional(),
  metrics: z.array(metric).optional(),
  reading_minutes: readingMinutes.optional(),
});
/** A dimension whose values metric_values.yml names, orders or gives a tone, or a text primary key, with the datasets that hold it. */
const namedField = z.strictObject({
  field: name,
  datasets: z.array(name),
  key: z.literal(true).optional(),
  names: z.record(z.string(), z.string()).optional(),
  also_called: z.record(z.string(), z.array(z.string())).optional(),
  order: z.array(z.string()).optional(),
  tones: z.record(z.string(), z.enum(["bad", "watch", "fine"])).optional(),
  descriptions: z.record(z.string(), z.string()).optional(),
});
/** A path on an app's own origin; `mb check` holds its exact characters. */
const appPath = z.string().regex(/^\/(?!\/)[^\\\s]*$/u);
const appColumnType = z.enum([
  "text",
  "integer",
  "decimal",
  "bool",
  "date",
  "timestamp",
]);
const unmask = z.array(appName).min(1).optional();
/**
 * An app with its own backend, as mb build compiled apps/<name>.yml. Every
 * permission carries its role list, so an empty one is held by nobody.
 */
export const projectApp = z
  .strictObject({
    name: appName,
    label: name,
    description: name.optional(),
    owner: name,
    contract: z.string().regex(/^(?:trial-)?[1-9][0-9]*$/u),
    origin: z.url({ protocol: /^https$/ }),
    service_account: name.optional(),
    permissions: z.record(
      appName,
      z.strictObject({
        label: name,
        roles: z.array(name),
        writes: z.boolean().optional(),
        sensitive: z.boolean().optional(),
        /** An open demo's visitors may hold it too, as guests (services/apps.ts). */
        guests: z.boolean().optional(),
        /** Its own policy, asked `submit` on top of the roles (services/apps.ts). */
        policy: z
          .string()
          .regex(/^[a-z][a-z0-9_]{0,62}$/u)
          .refine((value) => value !== "default")
          .optional(),
      }),
    ),
    attributes: z.array(name).optional(),
    screens: z.record(
      appName,
      z.strictObject({
        label: name,
        path: appPath,
        icon: name.optional(),
        permission: appName,
      }),
    ),
    opens: z
      .record(
        appName,
        z.strictObject({
          path: appPath,
          permission: appName,
          entity: name.optional(),
          unmask,
        }),
      )
      .optional(),
    operations: z
      .record(
        appName,
        z.strictObject({
          path: appPath,
          object: appName,
          permission: appName,
          /** What a row's key is, for a table that offers its action from a row. */
          entity: name.optional(),
          unmask,
        }),
      )
      .optional(),
    actions: z.array(name).optional(),
    records: z.array(name).optional(),
    links: z
      .array(z.union([name, z.strictObject({ app: name, opens: name })]))
      .optional(),
    reads: z
      .record(
        appName,
        z.strictObject({
          permission: appName,
          /** Words for the person whose assistant uses it, and for the assistant. */
          label: name.optional(),
          description: name.optional(),
          assistants: assistantLevel.optional(),
          rows: name.optional(),
          metrics: z
            .array(z.strictObject({ metric: name, dataset: name }))
            .min(1),
          filters: z.array(name).optional(),
          unmask,
        }),
      )
      .optional(),
    provides: z
      .record(
        appName,
        z.strictObject({
          path: appPath,
          by: name.optional(),
          permission: appName,
          columns: z.record(
            appName,
            z.strictObject({
              type: appColumnType,
              label: name,
              unit: name.optional(),
            }),
          ),
          unmask,
        }),
      )
      .optional(),
    views: z
      .record(
        appName,
        z.strictObject({
          path: appPath,
          entity: name.optional(),
          permission: appName,
          takes: z.array(name).optional(),
          unmask,
        }),
      )
      .optional(),
    feeds: z
      .record(
        appName,
        z.strictObject({
          path: appPath,
          key: appName,
          full: z.enum(["daily", "weekly", "monthly"]).optional(),
          columns: z.record(
            appName,
            z.strictObject({
              type: appColumnType,
              description: name,
              unit: name.optional(),
              options: z.array(name).min(1).optional(),
              policy_tags: z.array(appName).optional(),
            }),
          ),
        }),
      )
      .optional(),
    work: z
      .record(appName, z.strictObject({ label: name, screen: appName }))
      .optional(),
  })
  .refine(
    (app) =>
      [
        app.screens,
        app.opens,
        app.operations,
        app.reads,
        app.provides,
        app.views,
      ].every((entries) =>
        Object.values<{ permission: string }>(entries ?? {}).every(
          ({ permission }) => Object.hasOwn(app.permissions, permission),
        ),
      ),
    "An entry names a permission the app does not have",
  );
const snakeName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/u);
const resultName = z.strictObject({ name: snakeName });
const resultTable = resultName.extend({
  type: z.literal("table"),
  columns: z
    .array(
      z.strictObject({
        name: snakeName,
        type: appColumnType,
        policy_tags: z.array(snakeName).min(1).optional(),
      }),
    )
    .min(1),
});
/** Who a running total is of, and how far back it reaches: at most 31 days. */
const totalSpan = {
  per: z.enum(["person", "everyone"]),
  within: z
    .string()
    .regex(
      /^(?:(?:[1-9][0-9]?|[1-6][0-9]{2}|7[0-3][0-9]|74[0-4])h|(?:[1-9]|[12][0-9]|3[01])d)$/u,
    ),
};
/** A record, an operation of a connection, or a handler on up to four of them. */
const ownTargets = [
  ...action.shape.target.options,
  z.strictObject({ connection: name, handler: snakeName }),
  z.strictObject({
    connections: z.array(name).min(1).max(4),
    handler: snakeName,
  }),
] as const;
/** A column of the row an action starts from, as model.dimension. */
const rowColumn = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$/u);
/** What a reader is told of an app's operation. */
const offeredAppTarget = z.object({
  app: name,
  operation: name,
  /** What the app calls the thing its key names, such as purchase_order. */
  object: name,
  /** The permission that says who may run it. */
  permission: name,
});
/**
 * An action as mb build writes it. An absent key means what an action did before
 * it had a kind: it updates the row it starts from, calls the operation in
 * `target`, checks no field against the person and gives nothing back.
 */
export const declaredAction = action.extend({
  /**
   * The roles that may run it. The word alone, never in a list, is every
   * signed-in person and no service account (`closedTo` in authorize.ts), so a
   * role somebody named `everyone` is another thing.
   */
  roles: z.union([z.literal(EVERYONE), z.array(name)]),
  /** Absent for a create or a read about something the warehouse does not hold. */
  entity: name.optional(),
  /**
   * What names the row for a person, read by mb build from what labels these rows
   * already (project/entity_names.py): the dimension, and every dataset that holds it.
   */
  entity_label: z
    .strictObject({ dimension: rowColumn, datasets: z.array(name) })
    .optional(),
  fields: z.array(
    field.extend({
      /** A `row` is the key of a model's row, picked from those the person may see. */
      type: z.enum([
        "text",
        "number",
        "date",
        "bool",
        "choice",
        "list",
        "person",
        "row",
      ]),
      /** On a row field: the key dimension, the one that names a row, and where both stand. */
      of: rowColumn.optional(),
      label: rowColumn.optional(),
      datasets: z.array(name).optional(),
      /** On a choice: the read action whose table gives the choices, and its columns. */
      options_from: z
        .strictObject({
          action: name,
          value: snakeName,
          label: snakeName,
          /** The table of the read's result, and whether the read starts from a row. */
          table: snakeName,
          row: z.boolean(),
        })
        .optional(),
      /** The assigned value that must hold what is typed. */
      within: snakeName.optional(),
      /**
       * What a number counts: a word or a currency, or the column under
       * `decide_on.row` that says it for each row.
       */
      unit: z.union([name, z.strictObject({ column: snakeName })]).optional(),
    }),
  ),
  does: z.enum(["create", "read", "delete"]).optional(),
  starts_from: z.literal("nothing").optional(),
  /** Every operation it may call, as connection.operation. */
  uses: z.array(name).min(1).optional(),
  /** Its own policy, `access/policies/actions/<name>.yaml`, asked `submit`. */
  policy: snakeName.refine((value) => value !== "default").optional(),
  /** What that policy decides on: typed fields, and columns of the row. */
  decide_on: z
    .strictObject({
      fields: z.array(name).optional(),
      row: z.array(rowColumn).optional(),
      totals: z.array(snakeName).optional(),
    })
    .optional(),
  /**
   * Columns of the row that the api reads for the handler, as the person sees them.
   * They leave the stack, so whoever presses is shown them and confirms them.
   */
  from_row: z.array(rowColumn).min(1).max(20).optional(),
  /** The policy tags a column under `from_row`, a picked key and a read's choice may leave with, for who may see them. */
  unmask,
  /**
   * What the run of a handler is on, in the words a person reads. The handler gives a
   * step's place in this list, and a send keeps the words it was queued with.
   */
  steps: z
    .array(z.string().regex(/^[^{}\u0000-\u001f\u007f\u2028\u2029]{1,60}$/u))
    .min(1)
    .max(20)
    .optional(),
  /** Running totals, by the name its policy reads each under. */
  totals: z
    .record(
      snakeName,
      z.union([
        z.strictObject({ sum: name, ...totalSpan }),
        z.strictObject({ count: z.literal(true), ...totalSpan }),
      ]),
    )
    .optional(),
  /** Why no row rule and no `within` narrows it. */
  unscoped: name.optional(),
  /** One table, or the values and tables a handler gives back. */
  result: z
    .array(
      z.discriminatedUnion("type", [
        resultTable,
        resultName.extend({
          type: z.literal("text"),
          max: z.number().int().min(1),
        }),
        resultName.extend({ type: z.enum(["number", "bool", "date", "url"]) }),
      ]),
    )
    .min(1)
    .optional(),
  target: z.union([
    ...ownTargets,
    /**
     * An operation of an app. The action's own `roles` is empty: Cerbos is asked
     * about the permission, with what the app's file says of it (action-runs.ts).
     */
    z.strictObject({
      ...offeredAppTarget.shape,
      /** The app's label, for a sentence about a send. */
      label: name,
      roles: z.array(name),
      sensitive: z.boolean(),
      /** The permission's own policy, asked on top of its roles. */
      policy: z.string().optional(),
      /** The tags the entity's key and a picked one may leave with, as the app's file lists them. */
      unmask,
      /** What a queued send is bound to: any change of it in git sends nothing. */
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
    }),
  ]),
  /** What a run of the handler may take, written out by the build. */
  limits: z
    .strictObject({
      timeout_seconds: z.number().int(),
      calls: z.number().int(),
      call_seconds: z.number().int(),
      request_bytes: z.number().int(),
    })
    .optional(),
  /** How its handler may be run again later: read by the sender, not here. */
  waits: z
    .strictObject({
      pause_seconds: z.number().int().min(5).max(3599),
      wakes: z.number().int().min(1).max(60),
      total_seconds: z.number().int().min(6).max(3600),
    })
    .optional(),
  /** What a queued run of the handler is bound to, in place of the operation's. */
  handler_digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  /** What a person's assistant may do with it; absent is nothing. */
  assistants: assistantLevel.optional(),
});

/**
 * The action as a screen is given it: what it is, what to ask for and what it
 * gives back, without what only the sender and the build read.
 */
export const offeredAction = declaredAction
  .pick({
    name: true,
    label: true,
    summary: true,
    done: true,
    entity: true,
    fields: true,
    target: true,
    roles: true,
    confirm: true,
    labels: true,
    does: true,
    starts_from: true,
    from_row: true,
    result: true,
  })
  .extend({
    /** The `label` of each connection or app it goes to that has one, by its name. */
    services: z.record(z.string(), z.string()).optional(),
    // Without who holds the permission and what only the sender reads.
    target: z.union([
      ...ownTargets,
      offeredAppTarget.extend({
        /** The rows' key may not leave for the app, for this person: no button. */
        key_held: z.literal(true).optional(),
      }),
    ]),
  });

const catalog = z
  .strictObject({
    shell,
    value_names: z.array(namedField).optional(),
    /** The columns chosen for a model's rows, by the model (metric_values.yml). */
    rows: z.record(name, z.array(name).min(1)).optional(),
    /** The same for one metric's own lists, by the metric as dataset.metric. */
    metric_rows: z
      .record(name, z.record(name, z.array(name).min(1)))
      .optional(),
    pages: z.array(page),
    /** Compiled references for inferred figure labels, keyed by page path. */
    figure_name_metrics: z.record(name, z.array(name)).optional(),
    actions: z.array(
      // Refused, so the api does not start: one left out would go unnoticed.
      declaredAction
        .refine(
          ({ entity, does, target }) =>
            entity !== undefined ||
            does === "create" ||
            does === "read" ||
            "app" in target,
          "An action names its entity, unless it creates or reads or is an app's",
        )
        // Else a second word would say who may run it, or nobody's would.
        .refine(
          ({ roles, target }) => (roles.length === 0) === "app" in target,
          "An action names its roles, unless a permission of an app says who",
        )
        .refine(
          (each) =>
            !("app" in each.target) ||
            (each.does === undefined &&
              each.starts_from === undefined &&
              each.uses === undefined &&
              each.result === undefined &&
              each.limits === undefined &&
              each.handler_digest === undefined &&
              each.waits === undefined &&
              (each.decide_on?.row ?? []).length === 0),
          "An action on an app's operation has a key, its entity and fields, and nothing else",
        )
        .refine(
          ({ roles, policy, target }) =>
            roles !== EVERYONE ||
            (policy !== undefined && !("records" in target)),
          "roles: everyone is for an action on a connection with a policy of its own",
        )
        .refine(
          ({ decide_on, policy }) =>
            decide_on === undefined || policy !== undefined,
          "An action has decide_on only for a policy of its own",
        )
        .refine(({ decide_on, fields }) => {
          const declared = new Set(fields.map((each) => each.name));
          return (decide_on?.fields ?? []).every((each) => declared.has(each));
        }, "decide_on names the action's own fields")
        // Neither half alone: a total nobody asks about limits nothing.
        .refine(({ decide_on, totals }) => {
          const declared = Object.keys(totals ?? {}).sort();
          const asked = [...(decide_on?.totals ?? [])].sort();
          return (
            (totals === undefined || declared.length > 0) &&
            declared.length === asked.length &&
            declared.every((each, index) => each === asked[index])
          );
        }, "decide_on names each of the action's totals, and no other")
        .refine(
          ({ fields, totals }) =>
            Object.values(totals ?? {}).every((total) => {
              if (!("sum" in total)) return true;
              const summed = fields.find((each) => each.name === total.sum);
              return (
                summed?.type === "number" &&
                summed.required === true &&
                summed.min !== undefined &&
                summed.min >= 0
              );
            }),
          "A total sums a number field that is required and has min: 0 or more",
        )
        .refine(({ decide_on, entity, starts_from }) => {
          const row = decide_on?.row ?? [];
          const model = entity?.split(".")[0];
          return (
            row.length === 0 ||
            (starts_from !== "nothing" &&
              row.every((each) => each.split(".")[0] === model) &&
              new Set(row.map((each) => each.split(".")[1])).size ===
                row.length)
          );
        }, "decide_on names columns of the row the action starts from, each once")
        // Only a handler is given them, and only of the row the press names.
        .refine(({ from_row, unmask, target, entity, starts_from, fields }) => {
          if (from_row === undefined)
            return (
              unmask === undefined ||
              (("connection" in target || "connections" in target) &&
                fields.some(
                  ({ of, options_from: from }) =>
                    of !== undefined || from !== undefined,
                ))
            );
          const model = entity?.split(".")[0];
          return (
            "handler" in target &&
            starts_from !== "nothing" &&
            from_row.every((each) => each.split(".")[0] === model) &&
            new Set(from_row).size === from_row.length
          );
        }, "from_row names columns of the row an action with a handler starts from, each once, and unmask stands beside it, a row field or choices from a read")
        .refine(
          ({ steps, target }) =>
            steps === undefined ||
            ("handler" in target && new Set(steps).size === steps.length),
          "steps names what a handler is on, each once",
        )
        .refine(
          ({ waits, target }) =>
            waits === undefined ||
            ("handler" in target && waits.pause_seconds < waits.total_seconds),
          "waits is what a handler may ask for, and one pause fits its time",
        )
        .refine(({ decide_on, fields }) => {
          const columns = (decide_on?.row ?? []).map(
            (each) => each.split(".")[1],
          );
          return fields.every(
            ({ unit }) =>
              typeof unit !== "object" || columns.includes(unit.column),
          );
        }, "A unit from the row names a column under decide_on.row"),
    ),
    record_types: z.array(recordType),
    connections: z.array(connection),
    alert_rules: z.array(alertRule),
    areas: z.array(catalogArea).optional(),
    goals: z.array(goalPlan).optional(),
    /** The project's apps with their own backend; absent when it has none. */
    apps: z.array(projectApp).optional(),
  })
  .refine(
    (value) =>
      [
        value.pages.map((entry) => entry.path),
        ...[
          value.actions,
          value.record_types,
          value.connections,
          value.alert_rules,
          value.areas ?? [],
          value.apps ?? [],
        ].map((entries) => entries.map((entry) => entry.name)),
      ].every((names) => new Set(names).size === names.length),
    "A definition is listed twice",
  )
  .superRefine((value, context) => {
    for (const message of familyProblems(value.pages, value.shell))
      context.addIssue({ code: "custom", path: ["pages"], message });
    const apps = new Map((value.apps ?? []).map((app) => [app.name, app]));
    // What the handler gives back is told to the app's page, which is another origin.
    for (const { name: named, actions = [] } of value.apps ?? [])
      for (const each of value.actions)
        if (each.unmask !== undefined && actions.includes(each.name))
          context.addIssue({
            code: "custom",
            path: ["apps"],
            message: `app ${named} lists the action ${each.name}, which unmasks a column of its row or a picked key`,
          });
    for (const { name: named, target, entity } of value.actions) {
      if (!("app" in target)) continue;
      // The permission is the app's word. What the action carries of it is a copy.
      const app = apps.get(target.app);
      const operation = app?.operations?.[target.operation];
      const permission = app?.permissions[target.permission];
      if (
        operation?.permission !== target.permission ||
        operation.object !== target.object ||
        operation.entity !== entity ||
        operation.unmask?.join("\0") !== target.unmask?.join("\0") ||
        app?.label !== target.label ||
        permission?.writes !== true ||
        (permission.sensitive === true) !== target.sensitive ||
        permission.policy !== target.policy ||
        permission.roles.join("\0") !== target.roles.join("\0")
      )
        context.addIssue({
          code: "custom",
          path: ["actions"],
          message: `action ${named} names an operation or a permission that its app's file does not have so`,
        });
    }
    for (const { name: group, pages } of value.shell.groups)
      for (const entry of pages) {
        if (isServed(entry)) continue;
        const app = apps.get(entry.app);
        if (
          app === undefined ||
          (entry.screen !== undefined &&
            !Object.hasOwn(app.screens, entry.screen))
        )
          context.addIssue({
            code: "custom",
            path: ["shell"],
            message: `shell group ${group} lists an app or a screen that is not declared`,
          });
      }
  })
  // An app of the project is kept under `apps` and left out of the shell, so
  // no menu, search or export reads one as a page. Where shell.yml places it
  // is kept beside, for the one answer that names it (services/pages.ts).
  .transform((value) => ({
    ...value,
    ...(value.shell.groups.some(({ pages }) => !pages.every(isServed)) && {
      placed_apps: value.shell.groups.map(({ pages }) => pages),
    }),
    shell: {
      ...value.shell,
      groups: value.shell.groups.map((group) => ({
        ...group,
        pages: group.pages.filter(isServed),
      })),
    },
  }));

/**
 * A family is one level deep: each listed sub page exists, names this page as
 * its parent and has no sub pages, and each page with a parent is listed by
 * it. A sub page takes its parent's entity parameter and dimension, or none
 * when the parent has none: one parameter per family. No shell group lists a
 * sub page: it shows under its parent.
 */
export function familyProblems(
  pages: readonly Pick<
    z.infer<typeof page>,
    "path" | "parent" | "subpages" | "parameter" | "dimension"
  >[],
  navigation: Pick<z.infer<typeof shell>, "groups">,
): string[] {
  const byPath = new Map(pages.map((entry) => [entry.path, entry]));
  const problems: string[] = [];
  for (const group of navigation.groups)
    for (const entry of group.pages) {
      if (typeof entry !== "string" && "app" in entry) continue;
      const path = typeof entry === "string" ? entry : entry.page;
      if (byPath.get(path)?.parent != null)
        problems.push(`shell group ${group.name} lists sub page ${path}`);
    }
  for (const entry of pages) {
    if (new Set(entry.subpages).size !== entry.subpages.length)
      problems.push(`${entry.path} lists a sub page twice`);
    for (const path of entry.subpages) {
      const sub = byPath.get(path);
      if (sub === undefined)
        problems.push(`${entry.path} lists ${path}, which is not a page`);
      else if (sub.parent !== entry.path)
        problems.push(`${path} does not name ${entry.path} as its parent`);
    }
    if (
      entry.parameter === null &&
      entry.path.split("/").some((segment) => /^\[[^[\]]+\]$/.test(segment))
    )
      problems.push(
        `${entry.path} is in an entity folder without its entity page`,
      );
    if (entry.parent === null) continue;
    const parent = byPath.get(entry.parent);
    if (!parent?.subpages.includes(entry.path))
      problems.push(`${entry.path} is not listed by its parent`);
    if (entry.subpages.length > 0)
      problems.push(`${entry.path} is a sub page with sub pages`);
    if (
      parent !== undefined &&
      (entry.parameter !== parent.parameter ||
        entry.dimension !== parent.dimension)
    )
      problems.push(
        `${entry.path} is a sub page with a parameter other than its parent's`,
      );
  }
  return problems;
}

export type PageCatalog = z.infer<typeof catalog>;
export type ProjectApp = z.infer<typeof projectApp>;

/** Another app's entry under `opens`, as an app's `links` lists it (D12). */
export type AppLink = { app: string; opens: string };

/** An app's `links`: pages of the project by path, and other apps' entries. */
export const linksOf = ({ links = [] }: Pick<ProjectApp, "links">) => ({
  pages: links.filter((each) => typeof each === "string"),
  apps: links.filter((each) => typeof each !== "string"),
});

/**
 * What the project's web app serves, read from the catalog: the one place an
 * app with no catalog, or a catalog built before the `ui` block existed,
 * falls back to serving everything. Every service and route takes the answer
 * as a required `ui`.
 */
export function catalogUi(catalog: Pick<PageCatalog, "shell"> | undefined): Ui {
  return catalog?.shell.ui ?? DEFAULT_UI;
}
/**
 * The teams the project declares: the role names on `teams:` of the groups in
 * shell.yml, in the order their first group stands there. Every other role
 * gives access and is never a team. Services take this list as a required
 * `teams`, so the screens, the CLI and the checks mean the same teams.
 */
export const declaredTeams = (catalog: {
  shell: { groups: readonly { teams?: readonly string[] | undefined }[] };
}): readonly string[] => [
  ...new Set(catalog.shell.groups.flatMap(({ teams }) => teams ?? [])),
];
/** What a refusal of a role that is no team suggests. */
export const teamSuggestion = (
  teams: readonly string[],
  none = "Declare the project's teams first, as teams: [name] on a group in shell.yml.",
) =>
  teams.length === 0
    ? none
    : `Use one of the project's teams: ${teams.join(", ")}. Declare another as teams: [name] on a group in shell.yml.`;
export type CatalogPage = z.infer<typeof page>;
export type CatalogBlock = z.infer<typeof block>;
export type CatalogAction = z.infer<typeof declaredAction>;
export type CatalogRecordType = z.infer<typeof recordType>;
export type CatalogAlertRule = z.infer<typeof alertRule>;

/** mb build owns this snapshot. Invalid or missing definitions stop startup. */
export function loadPageCatalog(projectRoot: string): PageCatalog {
  const path = join(projectRoot, "catalog/pages.json");
  try {
    const document: unknown = JSON.parse(readFileSync(path, "utf8"));
    return catalog.parse(document);
  } catch (cause) {
    throw new Error(
      `${path} is missing or malformed: rebuild the api image with mb build`,
      { cause },
    );
  }
}

/**
 * What the menu and every page are made of, as one digest: it changes with any
 * page file or `shell.yml` change, and with an app of the project or its
 * origin here, and names nothing in them.
 */
export const catalogDigest = (
  catalog: Pick<PageCatalog, "shell" | "pages" | "apps" | "placed_apps">,
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        catalog.shell,
        catalog.pages,
        ...(catalog.apps === undefined
          ? []
          : [catalog.apps, catalog.placed_apps ?? null]),
      ]),
    )
    .digest("hex");

/**
 * What the navigation names that the catalog holds no page for: a shell
 * entry, a listed sub page, a guide. `mb check` refuses each of them in a
 * project, so one here means the menu and the pages come from different
 * builds. The shell route leaves them out; the api logs them once at start.
 */
export function unresolvedMenuEntries(
  catalog: Pick<PageCatalog, "shell" | "pages">,
): { path: string; where: string }[] {
  const held = new Set(catalog.pages.map((each) => each.path));
  const missing: { path: string; where: string }[] = [];
  const check = (path: string, where: string) => {
    if (!held.has(path)) missing.push({ path, where });
  };
  for (const group of catalog.shell.groups)
    for (const entry of group.pages) {
      if (typeof entry !== "string" && "app" in entry) continue;
      check(
        typeof entry === "string" ? entry : entry.page,
        `shell group ${group.name}`,
      );
    }
  for (const section of catalog.shell.guides ?? [])
    for (const entry of section.pages)
      check(entry.path, `guides section ${section.key}`);
  for (const page of catalog.pages)
    for (const sub of page.subpages) check(sub, `sub pages of ${page.path}`);
  return missing;
}

/**
 * Cerbos decides each page it is asked about, on its path, shell group and
 * audience. A sub page is not in the shell, so it takes its parent's group.
 */
export function pageResourceOf(
  catalog: Pick<PageCatalog, "shell">,
): (page: Pick<CatalogPage, "path" | "parent" | "audience">) => AccessResource {
  const groupOf = new Map<string, string>();
  for (const group of catalog.shell.groups)
    for (const entry of group.pages) {
      if (typeof entry !== "string" && "app" in entry) continue;
      const path = typeof entry === "string" ? entry : entry.page;
      if (!groupOf.has(path)) groupOf.set(path, group.name);
    }
  return (page) => ({
    kind: "page",
    id: `page:${page.path}`,
    attr: {
      path: page.path,
      group: groupOf.get(page.parent ?? page.path) ?? "",
      audience: page.audience === "everyone" ? "everyone" : [...page.audience],
    },
  });
}

/**
 * Every resource Cerbos must allow before a page is seen or exported: the
 * page's own and, for a sub page, its parent's. Decide them all with the same
 * action and require every one (`authorizeEach`).
 */
export function pageResourcesOf(
  catalog: Pick<PageCatalog, "shell" | "pages">,
): (page: CatalogPage) => [AccessResource, ...AccessResource[]] {
  const resourceOf = pageResourceOf(catalog);
  const byPath = new Map(catalog.pages.map((entry) => [entry.path, entry]));
  return (page) => {
    if (page.parent === null) return [resourceOf(page)];
    const parent = byPath.get(page.parent);
    // The loaded catalog refuses a sub page without its parent (familyProblems).
    if (parent === undefined)
      throw new Error(`${page.path} names a parent that is not a page`);
    return [resourceOf(page), resourceOf(parent)];
  };
}

export const actionResource = (action: CatalogAction): AccessResource => ({
  kind: "action",
  id: action.name,
  attr: {
    name: action.name,
    roles: action.roles === EVERYONE ? EVERYONE : [...action.roles],
    target_kind:
      "app" in action.target
        ? "app"
        : "records" in action.target
          ? "records"
          : "connection",
  },
  asking: askingOf(action),
});

/**
 * What a question put because of this action carries for the ceiling on assistants.
 * A write to a record says what it does only with the request itself, so `does` is
 * the request's where there is one.
 */
export const askingOf = (action: CatalogAction, does?: Does): Asking => ({
  action: {
    name: action.name,
    app: "app" in action.target ? action.target.app : "",
  },
  does:
    does ??
    action.does ??
    ("records" in action.target ? "" : ("update" as const)),
  level: action.assistants,
});

/**
 * The roles that open an action: those it names, or those that hold the permission of
 * an app's operation. `everyone` is none: it says who may ask its policy.
 */
export const rolesNamed = ({
  roles,
  target,
}: Pick<CatalogAction, "roles" | "target">): readonly string[] =>
  "app" in target ? target.roles : roles === EVERYONE ? [] : roles;

export const recordTypeResource = (
  type:
    | (Pick<CatalogRecordType, "name"> &
        Partial<Pick<CatalogRecordType, "entity" | "edit">>)
    | undefined,
  writers: readonly string[] = [],
  owner?: RecordOwnerInputs,
): AccessResource => ({
  kind: "record_type",
  id: type?.name ?? "(unknown)",
  attr: {
    entity: type?.entity ?? null,
    edit: type?.edit ?? null,
    writers: [...writers].sort(),
    ...(owner && {
      owners_from: [...owner.owners_from],
      metric: owner.metric,
      metric_tags: [...owner.metric_tags],
    }),
  },
});

/**
 * What Cerbos decides a write to an owner-edited record type on: the tag keys
 * the type names, the record's metric and that metric's catalog tags.
 */
export type RecordOwnerInputs = {
  owners_from: readonly string[];
  metric: string;
  metric_tags: readonly string[];
};
