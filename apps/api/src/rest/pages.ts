import type { ProjectStyles } from "../brand/load.js";
import { Hono, type MiddlewareHandler } from "hono";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import {
  layoutDefinition,
  navigationTeams,
  offeredAction,
  recordType,
} from "../access/page-catalog.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { Logger } from "../log.js";
import { catalogArea } from "../access/page-catalog.js";
import type { createPageService } from "../services/pages.js";
import {
  pagePlanAnswer,
  pageReadInput,
  type PageRead,
} from "../services/page-read.js";
import {
  openedAnswer,
  openedInput,
  type OpenedPages,
  PREFETCH_HEADER,
  prefetching,
} from "../services/page-prefetch.js";
import { holdAnonymousAdmission } from "../http/anonymous-limits.js";
import {
  streamedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import {
  pageDescriptions,
  drawnMetric,
  pageMetricDescriptor,
} from "../services/catalog-shapes.js";
import { ServiceError } from "../services/service-error.js";
import { dataDays } from "../services/clock-days.js";
import { pageDataFreshness } from "../services/page-freshness.js";
import { uiSchema } from "../services/ui.js";
import { valueNamesAnswer } from "../services/value-names.js";
import { currentTiming, seesTiming, timed, timedSync } from "../http/timing.js";
import {
  describe,
  emptyQuery,
  reportInput,
  type RestEnv,
  validate,
  callers,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers(
  "any",
  "get_shell",
  "get_cache",
  "read_page",
  "get_page",
  "open_prefetched_page",
);

const metric = z.object({ metric: z.string(), dataset: z.string() });
const exportsAnswer = z.array(
  z.enum(["present", "markdown", "pdf", "pptx", "png"]),
);
/** The folder of its group an entry stands in: the entries of one folder follow each other. */
const menuFolder = z
  .object({ name: z.string(), icon: z.string().optional() })
  .optional()
  .describe(
    "The folder of its group the menu shows the entry in. A frontend that draws no folders lists the entry as any other.",
  );
/** A page of the project, or the core's own Goals screen. */
const shellPage = z.object({
  app: z.literal("goals").optional(),
  path: z.string(),
  title: z.string(),
  kind: z.enum(["dashboard", "guide"]),
  /** The sub pages the person may view, in tab order. */
  subpages: z.array(
    z.object({ path: z.string(), title: z.string(), tab: z.string() }),
  ),
  /** Computed by mb build for a guide; left out when the catalog has none. */
  reading_minutes: z.number().optional(),
  badge: metric.nullable(),
  icon: z.string().nullable(),
  folder: menuFolder,
});
const appPath = z.string();
const appLink = z.object({ app: z.string(), opens: z.string() });
/** Who paused it, by display name alone, and since when. Never an address or the reason. */
const shellPaused = z.object({ by: z.string(), at: z.string() }).optional();
/** Where shell.yml places a screen of an app this person may open, at /apps/<app><path>. */
const shellAppScreen = z.object({
  /** An app's name in `apps`. */
  app: z.string(),
  /** Null for the first of the app's screens the person holds. */
  screen: z.string().nullable(),
  label: z.string(),
  icon: z.string().nullable(),
  path: appPath,
  /** Only while the app is paused: it gives nobody a token. */
  paused: shellPaused,
  folder: menuFolder,
});
/** An app with its own backend that this person may open, and what the shell lets it ask for. */
const shellProjectApp = z.object({
  name: z.string(),
  label: z.string(),
  /** Where the app runs in this deployment, the one origin its frame may have. */
  origin: z.string(),
  /** Changes with the app's file and with what this person holds in it: the frame is then loaded again. */
  version: z.string(),
  /** The screens whose permission the person holds. */
  screens: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      icon: z.string().nullable(),
      path: appPath,
    }),
  ),
  /** The permissions the person holds, by name. */
  permissions: z.array(z.string()),
  /** On an open demo: the reader is a visitor, who opens it as a guest. */
  guest: z.literal(true).optional(),
  /** Only while a person has paused it: it gives nobody a token. */
  paused: shellPaused,
  /** The reads of the app's file whose permission the person holds, by name. */
  reads: z.array(z.string()),
  /** Every permission of the app, by name, in words. */
  labels: z.record(z.string(), z.string()),
  /**
   * The actions the app's file lists that this person may run now, in the file's
   * order. `to` is the label of the app one is sent to.
   */
  actions: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      /** Present where it starts from no object, so it takes no key. */
      starts_from: z.literal("nothing").optional(),
      to: z.string().optional(),
      /**
       * Its dates and its numbers with a unit, so that the dialog which asks before
       * a press writes 245 DKK and 22 Jan 2027. Absent where it has neither.
       */
      fields: z
        .array(
          z.object({
            name: z.string(),
            type: z.enum(["number", "date"]),
            unit: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
  /** The record types and addresses the app's file lists, and those of its pages this person may open. */
  records: z.array(z.string()),
  pages: z.array(z.string()),
  /** Other apps' entries under `opens` that the app's file lists under `links`. */
  app_links: z.array(appLink).optional(),
  opens: z.record(
    z.string(),
    z.object({
      path: appPath,
      permission: z.string(),
      entity: z.string().optional(),
      unmask: z.array(z.string()).optional(),
    }),
  ),
});
/** A front screen of the project's own: a page, or a screen of an app at /apps/<app><path>. */
const frontScreen = z.union([
  z.object({ page: z.string() }),
  z.object({
    app: z.string(),
    screen: z.string(),
    path: appPath,
    label: z.string(),
  }),
]);
const shellPartsAnswer = z.object({
  nav: z
    .object({
      /** side or none, or the project's own script, shell/<name>.js. */
      template: z.union([
        z.enum(["side", "none"]),
        z.string().regex(/^shell\/[a-z][a-z0-9_]*\.js$/u),
      ]),
      /** Where the host stands an own script. Only with one, as are size and code. */
      place: z.enum(["side", "top"]).optional(),
      /** The width of a side script or the height of a top one, in px. */
      size: z.number().int().optional(),
      /** The script's text, to run in the frame GET /nav-frame answers, and its SHA-256. */
      code: z.object({ text: z.string(), sha256: z.string() }).optional(),
      /** Buttons and lists the navigation leaves out; mb help parts nav lists them. */
      hide: z.array(z.string()),
      /** The order of its lists. */
      order: z.array(z.string()),
    })
    .optional(),
  /** Only the screens this person may open: a section left out shows ours. */
  screens: z
    .object({
      home: frontScreen.optional(),
      catalog: frontScreen.optional(),
      goals: frontScreen.optional(),
      questions: frontScreen.optional(),
      reports: frontScreen.optional(),
    })
    .optional(),
});
const shellAnswer = z.object({
  days: dataDays,
  /** What a person reads for a stored value of a text dimension. Left out when nothing is named. */
  value_names: valueNamesAnswer.optional(),
  groups: z.array(
    z.object({
      name: z.string(),
      teams: navigationTeams.optional(),
      /** True on the one group that is the Metrics Book; its pages are the guides, the first the start guide. */
      book: z.literal(true).optional(),
      pages: z
        .array(z.union([shellPage, shellAppScreen]))
        .describe(
          "The pages, and only for a person's own browser session the screens of the project's apps they may open, which alone have a `screen`: app is a name in `apps`, and the screen is at /apps/<app><path>.",
        ),
    }),
  ),
  filters: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["period", "compare", "currency", "dimension"]),
      dimension: z.string().optional(),
      default: z.json().optional(),
      /** A reader picks one value of this dimension filter at a time. */
      pick: z.literal("one").optional(),
      /** False where the filter's list is never narrowed by the other chosen filters. */
      narrowed: z.boolean().optional(),
      /** The filter this one is under: it never narrows that one, nor anything above it. */
      under: z.string().optional(),
    }),
  ),
  /**
   * The headings admins gave these teams' homes, by team: those the reader is
   * in, or every one shown for an admin. A team without one goes by its name.
   */
  team_names: z.record(z.string(), z.string()).optional(),
  /**
   * The Guides tree: the sections in a fixed order (start, book, read, plan,
   * follow), each with the guides the reader may open, the project's own
   * first. A section with no guide is left out. The book section holds only
   * app guides; its overview, business guides and areas come from the book.
   */
  guides: z.array(
    z.object({
      key: z.enum(["start", "book", "read", "plan", "follow"]),
      title: z.string(),
      pages: z.array(
        z.object({
          path: z.string(),
          title: z.string(),
          subtitle: z.string(),
          /** The app routes the guide helps with, such as /goals; empty for a guide of no screen. */
          screens: z.array(z.string()),
          /** Computed by mb build; null when the catalog has none. */
          reading_minutes: z.number().nullable(),
          /** True for a guide the core ships, false for the project's own. */
          core: z.boolean(),
        }),
      ),
    }),
  ),
  /**
   * The Guides overview's common jobs, in the tree's order: each a short job
   * with one line, opening the guide that covers it at that section. Only
   * guides in the reader's tree give jobs, so a hidden or replaced core
   * guide gives none.
   */
  guide_jobs: z.array(
    z.object({
      title: z.string(),
      line: z.string(),
      /** The guide's page path, opened at `/pages/<path>`. */
      path: z.string(),
      /** The id of the guide's section that covers the job. */
      anchor: z.string(),
    }),
  ),
  /**
   * The key numbers the project leads its home with, in its order, each one
   * the reader may see. Left out when the project names none: the home then
   * shows the tier:north_star metrics.
   */
  home: z.object({ metrics: z.array(metric) }).optional(),
  /**
   * When the project names no key numbers: the tier:north_star metrics whose
   * number this reader may not see, which a home drops before it takes its
   * first eight. Left out when there is none.
   */
  home_hidden: z.array(metric).optional(),
  /**
   * Each team's own key numbers from shell.yml, for the teams of the groups
   * listed here, each number one the reader may see. They lead the home of
   * whoever picks the team, and with no team picked, of a member of the first
   * team listed, unless an admin curated the team's home. Left out when no
   * such team has a number to show.
   */
  home_teams: z
    .array(
      z.object({
        team: z.string(),
        metrics: z.array(metric).min(1),
        /** True when the reader is a person who holds the team's role. */
        member: z.boolean(),
      }),
    )
    .optional(),
  exports: exportsAnswer,
  csv: z.boolean(),
  /**
   * What the stack serves, as shell.yml declares it, the same for every
   * principal: the sections that are off, and for each link kind the https
   * template a link points to when our screen is off, or null for no link.
   */
  ui: uiSchema,
  /** Left out when the person can open none, and for every caller but a person's own browser session. */
  apps: z.array(shellProjectApp).optional(),
  /** shell.yml `parts`. Left out when the project chose nothing this person may have. */
  parts: shellPartsAnswer.optional(),
  /**
   * The project's stylesheet for its pages, the same for every principal: the
   * classes a page's answer names, each written `own-<class>` in the file. The
   * url changes with the file. Left out when the project has none.
   */
  styles: z.object({ url: z.string(), digest: z.string() }).optional(),
  /** The person has a list of sends: they may run an action that sends to a service, have sent something, or may read everyone's. */
  sends: z.literal(true).optional(),
  /** The project has an action that sends and the person may read everyone's sends. */
  sends_everyone: z.literal(true).optional(),
});
/** How long a browser tab may show an answer again, and what ends it. */
const cacheAnswer = z.object({
  /**
   * Changes when a publish, a catalog sync, a deploy or the reader's own
   * access changes: every answer the tab kept is then asked again.
   */
  version: z.string(),
  /** shell.yml `cache.fresh_seconds`: 0 asks every time. */
  fresh_seconds: z.number().int().min(0).max(3600),
});
const pageAnswer = z.object({
  days: dataDays,
  reference_date: z.iso.date().optional(),
  /**
   * The parts of apps the page's tables take live columns from, and its tiles
   * live figures (their `live` names each as app.part), for a person's own signed-in browser
   * session and an app they may open and hold the part's permission in. The
   * browser asks `url` with a token for that part alone (create_app_token).
   */
  live_parts: z
    .record(
      z.string(),
      z.object({
        app: z.string(),
        part: z.string(),
        label: z.string(),
        origin: z.string(),
        url: z.string(),
        contract: z.string(),
        /**
         * The dimension whose keys are sent: a table's `rows`, or the entity
         * of a tile's page. Absent for one figure, asked with the key "".
         */
        by: z.string().optional(),
        /** Only the columns a block of this page asks for. */
        columns: z.record(
          z.string(),
          z.object({
            type: z.enum([
              "text",
              "integer",
              "decimal",
              "bool",
              "date",
              "timestamp",
            ]),
            label: z.string(),
            unit: z.string().optional(),
          }),
        ),
      }),
    )
    .optional(),
  /**
   * The views the page's `app` blocks frame (a block's `view` names each as
   * app.view), for a person's own signed-in browser session and an app they
   * may open and hold the view's permission in. The frame is at origin + path,
   * with a token for that view alone (create_app_token, part = view).
   */
  live_views: z
    .record(
      z.string(),
      z.object({
        app: z.string(),
        view: z.string(),
        label: z.string(),
        origin: z.string(),
        path: z.string(),
        contract: z.string(),
        /** The dimension whose open entity replaces {key} in path. */
        entity: z.string().optional(),
        /** `period` and dimension filters of the page, sent in the address. */
        takes: z.array(z.string()).optional(),
        permission: z.string(),
        permission_label: z.string(),
        /** The app's listed pages this person may open. */
        links: z.array(z.string()).optional(),
        /** Other apps' entries the view's page may open (D12). */
        app_links: z.array(appLink).optional(),
      }),
    )
    .optional(),
  /**
   * The apps with a live column, figure or view on the page that this reader is
   * not given: a column or figure whose `from` is not in live_parts is not drawn, and a view
   * that is not in live_views is left out.
   */
  live_left_out: z
    .array(z.object({ app: z.string(), label: z.string() }))
    .optional(),
  /**
   * The `app.part` and `app.view` left out because what names them is tagged
   * and may not leave for the app, for this reader.
   */
  live_tagged: z.array(z.string()).optional(),
  /**
   * The `app.part` and `app.view` left out because the api could not check what
   * names them. Reading the page again asks again.
   */
  live_unchecked: z.array(z.string()).optional(),
  /** When the inputs of the page's metrics the viewer may see last loaded, or had no new rows when asked (`checked_at`); `behind` after 36 hours without either. */
  data_freshness: pageDataFreshness.optional(),
  metric_descriptors: z
    .object({
      viewer: z.string(),
      items: z.record(z.string(), pageMetricDescriptor),
    })
    .optional(),
  /**
   * What the metrics (`dataset.metric`) and dimensions (`model.field`) the
   * page shows by name mean, a sentence each, as the catalog shows them to
   * this viewer. One the viewer may not see, or that has no description, is
   * left out.
   */
  descriptions: pageDescriptions.extend({ viewer: z.string() }).optional(),
  /**
   * What the page's drawings are told of the metrics they name, `dataset.metric`
   * to its name, short name, first sentence, format and the tags that say what
   * kind of number it is. One the viewer may not see, or that a policy tag
   * withholds, is left out. Present for every viewer and place a page is read
   * for, an export and a stored preview included.
   */
  drawn_metrics: z
    .object({
      viewer: z.string(),
      items: z.record(z.string(), drawnMetric),
    })
    .optional(),
  actions: z.array(offeredAction).optional(),
  /**
   * The names in `actions` that the page's file lists as its own, in its order:
   * those the person may run, each starting from nothing. Left out when there are
   * none, and in a print and a preview.
   */
  page_actions: z.array(z.string()).optional(),
  record_types: z
    .array(
      z.object(recordType.shape).pick({
        name: true,
        entity: true,
        key: true,
        fields: true,
        attach: true,
        labels: true,
      }),
    )
    .optional(),
  path: z.string(),
  title: z.string(),
  /**
   * The page's family, the same on every page of it: the parent's title, then
   * the parent's tab and the tabs of the sub pages the person may view. Null
   * when the person sees no sub page in it. An entity page's tabs are read for
   * the same entity, so each tab path carries the open page's value, such as
   * `partners/P-1/usage`.
   */
  family: z
    .object({
      title: z.string(),
      tabs: z.array(z.object({ path: z.string(), tab: z.string() })),
    })
    .nullable(),
  subtitle: z.string(),
  /** What the page's (?) says, as Markdown with links to metrics; left out when it links a metric you may not see. */
  hint: z.string().optional(),
  /** What the report is for, one row per question: each answer under its section of the page documentation template. */
  about: z
    .array(
      z.array(
        z.object({
          section: z.string(),
          name: z.string(),
          origin: z.enum(["core", "project"]),
          text: z.string(),
        }),
      ),
    )
    .optional(),
  /** The page's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  kind: z.enum(["dashboard", "guide"]),
  /**
   * The page's layout by name: `fill` (the page's one block fills the window,
   * and its `height` counts only in an export) or a file of the project's
   * `layouts/`. Left out for `standard`.
   */
  layout: z.string().optional(),
  /** The page's own `class`, from its file, for the project's stylesheet. */
  class: z.array(z.string()).optional(),
  /**
   * The page's layout resolved into its desktop, tablet and phone widths:
   * the rows above the body, where the body scrolls, what stands below it
   * and each part's options. The web app draws the arrangement of the
   * window's width; an export, Present and a preview take the desktop's.
   * Some keys do nothing yet: body.top_band.
   */
  layout_definition: layoutDefinition,
  /** Computed by mb build for a guide. */
  reading_minutes: z.number().optional(),
  /**
   * The page's filters and the shell's calendar definitions, in shell order.
   * Only names in `filters` accept reader input. A hidden period or comparison
   * supplies its default when there is no visible one. `show: always` keeps a
   * dimension on the bar with no value. `needed` is one the page reads nothing
   * without: pass one value, or one or more for `several`; query its
   * `dimension` on `choices.dataset` for the values.
   */
  filter_definitions: z
    .array(
      shellAnswer.shape.filters.element.extend({
        show: z.literal("always").optional(),
        needed: z.enum(["one", "several"]).optional(),
        choices: z.object({ dataset: z.string() }).optional(),
      }),
    )
    .optional(),
  areas: z.array(catalogArea).optional(),
  /** As the shell's: names for this page's values. */
  value_names: valueNamesAnswer.optional(),
  /**
   * What an entity page is read for. `value` is the open entity's key, or
   * `[name]` at the page's own path, such as `products/[product]`, where none
   * is chosen. `choices` says where the keys are listed: query `dimension`,
   * and `label` beside it for each one's display name, on `dataset`. It is
   * left out when no dataset that holds them is yours to query.
   */
  parameter: z
    .object({
      name: z.string(),
      dimension: z.string(),
      value: z.string(),
      choices: z
        .object({ dataset: z.string(), label: z.string().nullable() })
        .optional(),
    })
    .nullable(),
  /**
   * What an entity page says of the open entity on one line under its name.
   * `status` and each `dimension` are read on `dataset` for the entity's key
   * with no period; a `metric` is read for the page's period and filters.
   * `image` is a dimension on `dataset` too, whose value is a small picture as
   * `data:image/webp;base64,...`: read it on its own, after the numbers.
   * Left out when the page declares none.
   */
  header: z
    .object({
      dataset: z.string(),
      status: z.string().optional(),
      image: z.string().optional(),
      facts: z.array(
        z.union([
          z.object({ dimension: z.string(), label: z.string().optional() }),
          metric.extend({
            label: z.string().optional(),
            follows_period: z.boolean().optional(),
          }),
        ]),
      ),
      /** The fields the tiles apply by (`applies_when`), read with the rest. */
      applies: z.array(z.string()).optional(),
    })
    .optional(),
  /** The page that lists this entity page's entities, where the reader may open it. */
  list: z.object({ path: z.string(), title: z.string() }).optional(),
  filters: z.array(z.string()),
  exports: exportsAnswer,
  csv: z.boolean(),
  sections: z.array(
    z.object({
      title: z.string().optional(),
      /** What the section's (?) says. A block's own is `hint` among its inputs. */
      hint: z.string().optional(),
      class: z.array(z.string()).optional(),
      /** The column of the layout the section stands in; left out, the first. */
      in: z.string().optional(),
      /** How many KPI tiles stand in one row here, in place of the layout's. */
      tiles: z.object({ per_row: z.number() }).optional(),
      blocks: z.array(z.record(z.string(), z.json())),
    }),
  ),
  block_keys: z
    .array(z.array(z.string()))
    .optional()
    .describe(
      "Each block's key, by section and block as `sections` lists them, as a search hit and an address carry it (`#block=<section>.<block>-<key>`). Made of the block as this reader is sent it. Absent in prints and previews.",
    ),
});

const NDJSON = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export function pageRoutes(
  authenticate: Authenticate,
  resource: Resource,
  pages: ReturnType<typeof createPageService>,
  read: PageRead | undefined,
  logger: Logger,
  opened?: OpenedPages,
  styles: ProjectStyles | null = null,
) {
  const routes = new Hono<RestEnv>();
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/shell",
    credential,
    describe("get_shell", "Get the navigation of the web app", shellAnswer),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json({
          ...(await pages.getWebShell(c.get("principal"), c.get("requestId"))),
          ...(styles !== null && { styles }),
        }),
      ),
  );
  routes.get(
    "/cache",
    credential,
    describe(
      "get_cache",
      {
        summary: "Get the cache version and freshness window",
        description:
          "The version changes when a publish, a catalog sync, a deploy or the reader's own access changes.",
      },
      cacheAnswer,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => c.json(await pages.getCache(c.get("principal")))),
  );
  routes.get(
    "/pages/:path{.+?}",
    credential,
    describe("get_page", "Get a page", pageAnswer),
    validate("param", reportInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const { path } = c.req.valid("param");
        return c.json(
          await pages.getPage(
            prefetching(
              c.get("principal"),
              c.req.header(PREFETCH_HEADER),
              path,
            ),
            path,
            c.get("requestId"),
          ),
          200,
          { "cache-control": "no-store" },
        );
      }),
  );
  if (opened !== undefined)
    routes.post(
      "/pages/:path{.+}/opened",
      credential,
      describe(
        "open_prefetched_page",
        {
          summary: "Record that a page read ahead was opened",
          description:
            "A browser that read a page ahead of a click, naming the read in X-Page-Prefetch, sends this once the person opens the page, so usage counts the read and its waiting queries go as the page's own would. It is taken once, from the same person, page and filters, within a minute. Anything else is ignored and answers opened: false.",
        },
        openedAnswer,
      ),
      validate("param", reportInput),
      validate("query", emptyQuery),
      validate("json", openedInput),
      (c) =>
        answer(c, async () =>
          c.json(
            await opened.record(
              c.get("principal"),
              c.req.valid("param").path,
              c.get("requestId"),
              c.req.valid("json"),
            ),
          ),
        ),
    );
  // The path is greedy: Hono's trie router, which the api runs, takes one
  // match of the pattern, and a lazy one stops at a segment that only starts
  // with "read", so guides/reading-a-metric-name found no route.
  if (read !== undefined)
    routes.post(
      "/pages/:path{.+}/read",
      credential,
      describe(
        "read_page",
        "Read the data of a page",
        pagePlanAnswer,
        200,
        [502],
      ),
      describeRoute({
        operationId: "read_page",
        responses: {
          204: {
            description:
              "A read ahead of a click (X-Page-Prefetch) that the person's read allowance has no room for. Nothing was read; open the page as usual.",
          },
          200: {
            description:
              'With "plan": true, returns the planned queries without running them. Otherwise streams NDJSON. A signed-in interactive read that defers KPI comparisons can begin with {deferred} containing their query inputs. Each completed part sends {block, part, answer} or {block, part, error}; a part whose metric is withheld from the reader, a policy tag masked for them denying every aggregate of it, carries withheld: true, and no query asks for that metric. For a signed-in reader, an alerts block sends {block, part: "alerts", alerts}, the rules as GET /api/v1/alerts answers them, or its refusal. With "inline_complete": true, a complete interactive browser result can have null result_id and next_cursor. For a signed-in browser read with "inline_complete": true, an answer within 4 MiB of rows arrives whole, unless its part needs a stored result (a drawn pivot): result.records holds every row, past page_size too, and next_cursor is null; its result_id names the stored result its CSV link reads, which can still be publishing (csv_status "pending"). A larger answer, or one the api has no room to hold, arrives as its first page with a cursor. A planned table answer can include table_layout with its dataset, key and field aliases, and withheld: the metric columns left out of its queries for this reader, each with its refusal. An answer with joined: true was put together from several queries, because one query would answer its measures wrong: it has a null result_id and no CSV link. The final line is {done: true, queries, days, timings}, where days are those the periods end on, as in the answer of the page itself, with unapplied when a figure does not follow the page: each {block, dataset, metric, field, kind, filter} names a metric that a filter with a value or the open entity (kind "filter"), the period ("period") or what the block groups by ("rows", which has no filter: every row repeats one total) does not reach. A metric withheld from the reader is not named. For a field the reader sees masked, field and filter are left out. A figure the api cannot decide is left out; mb check decides those. For a signed-in caller it also carries timing: total_ms, warehouse_ms, overhead_ms, stages and critical_path. An anonymous read stops with an error line once its next line would pass the anonymous answer bytes.',
            content: {
              "application/json": { schema: resolver(pagePlanAnswer) },
              "application/x-ndjson": { schema: resolver(z.string()) },
            },
          },
        },
      }),
      validate("param", reportInput),
      validate("query", emptyQuery),
      validate("json", pageReadInput),
      (c) => {
        // The plan and every refusal keep the default send rule; only the
        // streamed answer applies its own, to the client's reading alone.
        let streaming = false;
        return withQueryResponse(
          c.env,
          c.req.raw.signal,
          (responseSignal) =>
            answer(c, async () => {
              const input = c.req.valid("json");
              const requestId = c.get("requestId");
              const { path } = c.req.valid("param");
              const principal = prefetching(
                c.get("principal"),
                c.req.header(PREFETCH_HEADER),
                path,
                input,
              );
              const started = await timed("page_plan", () =>
                read.start(principal, path, input, requestId),
              ).catch((error: unknown) => {
                // Nobody asked for a read ahead of a click, so none is told
                // it was refused: the page's own read follows if they click.
                if (
                  principal.prefetch !== undefined &&
                  error instanceof ServiceError &&
                  error.status === 429
                )
                  return undefined;
                throw error;
              });
              if (started === undefined) return c.body(null, 204);
              if (input.plan)
                return c.json(started.plan, 200, {
                  "cache-control": "no-store",
                });
              // Every caller's lines stream as their queries land, top of the
              // page first. An anonymous visitor's admission and query lanes
              // stay held until the stream ends: after the done line, on a
              // client abort or on a failure. Nothing below can fail first.
              const stream = streamedQueryResponse(
                NDJSON,
                responseSignal ?? c.req.raw.signal,
              );
              const release = holdAnonymousAdmission();
              const timing = seesTiming(principal)
                ? currentTiming()
                : undefined;
              started
                .run((each) => {
                  // The last line tells a signed-in reader where the
                  // read's time went (docs/decisions/request_timing.md).
                  const line =
                    "done" in each && timing !== undefined
                      ? { ...each, timing: timing.summary() }
                      : each;
                  const text = timedSync(
                    "serialize",
                    () => `${JSON.stringify(line)}\n`,
                  );
                  return timed("stream", () => stream.write(text));
                }, stream.signal)
                .then(
                  () => {
                    stream.close();
                  },
                  (error: unknown) => {
                    try {
                      logStreamFailure(logger, requestId, stream.signal, error);
                    } finally {
                      stream.abort(error);
                    }
                  },
                )
                .finally(release)
                .catch(() => undefined);
              streaming = true;
              return stream.response;
            }),
          { shouldLimitSend: () => !streaming },
        );
      },
    );
  return routes;
}

/**
 * Logs a read that failed after its stream started, where no error answer
 * can follow. A client that left or read too slowly is routine; anything
 * else is an error. Only the error's kind, code and stack frames are logged:
 * never its message, which could quote a value, and never a line.
 */
function logStreamFailure(
  logger: Logger,
  requestId: string,
  signal: AbortSignal,
  error: unknown,
) {
  const left = signal.aborted;
  const fields = {
    request_id: requestId,
    error: error instanceof Error ? error.name : typeof error,
    ...(error instanceof ServiceError && { code: error.code }),
    ...(!left &&
      error instanceof Error &&
      error.stack !== undefined && {
        stack: stackFrames(error.stack, String(error)),
      }),
  };
  if (left) logger.info("page read stopped by its client", fields);
  else logger.error("page read failed mid stream", fields);
}

/**
 * The frames of a stack without its header, which repeats the error's name
 * and message: the message could quote a value, even on a line that looks
 * like a frame. A stack that does not start with its header gives nothing.
 */
function stackFrames(stack: string, header: string) {
  if (!stack.startsWith(header)) return "";
  return stack
    .slice(header.length)
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .join("\n");
}
