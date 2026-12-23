import { namedReferences } from "@metrics-book/charts";
import { catalogUi, type PageCatalog } from "../access/page-catalog.js";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  demoResultTooLarge,
  ANONYMOUS_ANSWER_BYTES,
} from "../http/anonymous-refusals.js";
import { areaShown, inArea } from "./area-rule.js";
import { auditedRead } from "./audited-read.js";
import { type MetricValue, NO_VALUE, readBookValues } from "./book-values.js";
import type { CatalogService } from "./catalog.js";
import type { CatalogTree, CatalogTreeWithDates } from "./catalog-tree.js";
import {
  explainPeriod,
  type ExplainPeriod,
  guideExplainRanges,
} from "./metric-explain.js";
import {
  renderAreaMarkdown,
  renderBookMarkdown,
  renderGuidesMarkdown,
} from "./page-markdown.js";
import { served } from "./links.js";
import type { createPageService } from "./pages.js";
import type { QueryService } from "./query.js";
import { notFound, ServiceError } from "./service-error.js";
import type { TeamCuration } from "./team-curation.js";

type TreeMetric = CatalogTree["domains"][number]["metrics"][number];
type Ref = { dataset: string; metric: string };
export const DIRECTIONS = [
  "higher_is_better",
  "lower_is_better",
  "in_band",
  "neutral",
] as const;
/** How a value reads: its AML number format and its `direction:` tag. */
export type MetricReading = {
  format: string | null;
  direction: (typeof DIRECTIONS)[number] | null;
};
/** A value with what a screen needs to show it and colour its change. */
export type ShownValue = MetricValue & MetricReading;
/** A metric as the book lists it, with its values over the answer's period (G4). */
export type BookMetric = Ref & { label: string | null } & ShownValue;
export type BookGuide = {
  path: string;
  title: string;
  subtitle: string;
  reading_minutes: number | null;
  /** The metric of the guide's first equation block, or null when it has none or the caller may not see it (G1). */
  headline: (Ref & { label: string | null } & ShownValue) | null;
};
export type BookArea = {
  name: string;
  label: string;
  line: string | null;
  question: string;
  order: number | null;
  /** The area file's metrics, else its critical ones, as far as the caller may see them. */
  headline: BookMetric[];
  metric_count: number;
  reading_minutes: number | null;
};
export type BookAnswer = {
  /** The book group's guides in shell order; the first is the start guide. */
  guides: BookGuide[];
  areas: BookArea[];
  /** The asked team's curated areas, only for a member of that role. */
  team: { role: string; heading: string | null; areas: string[] } | null;
  /** The guides' period (G4): the values' dates. */
  period: ExplainPeriod;
  /** True when more datasets than the cap held listed metrics: the rest read null. */
  values_truncated: boolean;
  /** False when the caller asked for no values: every value is null and no metric was read. */
  values_read: boolean;
};
export const TIER_HEADINGS = [
  ["north_star", "What it aims at"],
  ["driver", "What moves it"],
  ["guardrail", "What must not break"],
  ["diagnostic", "What explains it"],
] as const;
const IMPORTANCE = ["critical", "high", "medium", "low"];
export type AreaMetric = BookMetric & {
  summary: string | null;
  importance: string | null;
};
export type AreaAnswer = BookArea & {
  owner: string | null;
  /** The area's plan_ metrics the caller may see, for the count line's Budget link (G3). */
  plan_metrics: BookMetric[];
  /** The tree row whose result is the area's headline metric. */
  sum: {
    metric: BookMetric;
    terms: (
      { visible: true; label: string; sign: 1 | -1 } | { visible: false }
    )[];
  } | null;
  tiers: { tier: string; heading: string; metrics: AreaMetric[] }[];
  /** The guides' period (G4): the values' dates. */
  period: ExplainPeriod;
  /** True when more datasets than the cap held listed metrics: the rest read null. */
  values_truncated: boolean;
};

const tag = (metric: TreeMetric, family: string) =>
  metric.tags
    ?.find((entry) => entry.startsWith(`${family}:`))
    ?.slice(family.length + 1) ?? null;
/** Off the cards: building blocks and plan metrics (G3). */
const onCards = (metric: TreeMetric) =>
  !metric.tags?.includes("role:building_block") &&
  !metric.name.startsWith("plan_");

export function createBookService(deps: {
  pages: PageCatalog;
  /** The book reads the shell's groups; the Guides overview reads its Guides tree. */
  pageService: {
    getShell: (
      principal: Principal,
      requestId?: string,
    ) => Promise<
      Pick<
        Awaited<ReturnType<ReturnType<typeof createPageService>["getShell"]>>,
        "groups" | "guides" | "guide_jobs"
      >
    >;
  };
  catalog: Pick<CatalogService, "catalogTree" | "getMetric">;
  /** Every value is one query service read: Cerbos decides it, audit_event records it. */
  queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "measureGroups"
  >;
  teamCuration?: Pick<TeamCuration, "read">;
  audit: AuditLog;
  /** Logs the code of a failed value read, never a value. */
  logger?: Logger;
  now?: () => Date;
  /** The days every number ends on. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
}) {
  const byPath = new Map(deps.pages.pages.map((page) => [page.path, page]));
  // One period for every number of an answer, so they can be compared: to the
  // last complete day of the metric whose sources are furthest behind.
  const ranges = (refs: readonly Ref[]) =>
    guideExplainRanges(deps.days ?? clockDays(deps.now), refs);
  /** The tree, with each metric's values date when the answer reads values; read once per answer. */
  const treeOf = (
    principal: Principal,
    values = true,
  ): Promise<CatalogTreeWithDates> =>
    deps.catalog.catalogTree(principal, { value_dates: values });
  /**
   * The listed metrics' values, grouped into one read per dataset and range.
   * Without values it reads nothing: no query, so no anfra read and no
   * data-read audit event, and every value is null.
   */
  async function valuesOf(
    principal: Principal,
    tree: CatalogTreeWithDates,
    refs: readonly Ref[],
    requestId: string | undefined,
    values = true,
  ) {
    const period = await ranges(refs);
    const read = values
      ? await readBookValues(
          deps.queries,
          principal,
          refs,
          tree.value_dates ?? {},
          period,
          requestId,
          deps.logger,
        )
      : { values: new Map<string, MetricValue>(), truncated: false };
    return {
      period: explainPeriod(period),
      values_truncated: read.truncated,
      valued: <T extends Ref>(ref: T): T & ShownValue => ({
        ...ref,
        ...(read.values.get(`${ref.dataset}.${ref.metric}`) ?? NO_VALUE),
        ...readingOf(tree, ref),
      }),
    };
  }

  /** The format and direction of a metric the caller's tree lists, else nulls. */
  function readingOf(tree: CatalogTree, ref: Ref): MetricReading {
    const found = tree.domains
      .flatMap((domain) => domain.metrics)
      .find(
        (metric) =>
          metric.dataset === ref.dataset && metric.name === ref.metric,
      );
    const tagged = found?.tags
      ?.find((tag) => tag.startsWith("direction:"))
      ?.slice("direction:".length);
    return {
      format: found?.format ?? null,
      direction: DIRECTIONS.find((each) => each === tagged) ?? null,
    };
  }

  /** Every area with a metric the caller may see, in the files' order. */
  function visibleAreas(tree: CatalogTree) {
    const metrics = tree.domains.flatMap((domain) =>
      domain.metrics.map((metric) => ({ domain: domain.name, metric })),
    );
    return (deps.pages.areas ?? [])
      .flatMap((area) => {
        const own = metrics
          .filter((entry) => inArea(entry.domain, area.name))
          .map((entry) => entry.metric);
        const find = (ref: { dataset: string; metric: string }) =>
          metrics.find(
            (entry) =>
              entry.metric.dataset === ref.dataset &&
              entry.metric.name === ref.metric,
          )?.metric;
        const declared = area.metrics?.flatMap((ref) => {
          const found = find(ref);
          return found ? [found] : [];
        });
        if (!areaShown(area, declared?.length ?? 0, own.length)) return [];
        const headline =
          declared ??
          own.filter(
            (metric) =>
              onCards(metric) && tag(metric, "importance") === "critical",
          );
        return [
          {
            area: {
              name: area.name,
              label: area.label,
              line: area.line ?? null,
              question: area.question,
              order: area.order ?? null,
              headline: headline.map(
                (metric): Ref & { label: string | null } => ({
                  dataset: metric.dataset,
                  metric: metric.name,
                  label: metric.label,
                }),
              ),
              metric_count: own.length,
              reading_minutes: area.reading_minutes ?? null,
            },
            metrics: own,
          },
        ];
      })
      .sort(
        (left, right) =>
          (left.area.order ?? Number.MAX_SAFE_INTEGER) -
            (right.area.order ?? Number.MAX_SAFE_INTEGER) ||
          left.area.name.localeCompare(right.area.name),
      );
  }

  async function teamOf(
    principal: Principal,
    role: string,
    areas: readonly string[],
    requestId: string | undefined,
  ): Promise<BookAnswer["team"]> {
    if (
      principal.kind !== "person" ||
      !principal.roles.includes(role) ||
      deps.teamCuration === undefined
    )
      return null;
    const read = await deps.teamCuration
      .read(principal, requestId ?? crypto.randomUUID(), role, {})
      .catch((error: unknown) => {
        // A team whose home lists nothing answers like an empty home.
        if (
          error instanceof ServiceError &&
          error.code === "curation.target_unavailable"
        )
          return null;
        throw error;
      });
    const home = read?.sections.find((section) => section.role === role);
    return {
      role,
      heading: home?.heading ?? null,
      areas: (home?.items ?? []).flatMap((item) =>
        "kind" in item &&
        item.kind === "area" &&
        areas.includes(item.target_name)
          ? [item.target_name]
          : [],
      ),
    };
  }

  async function book(
    principal: Principal,
    input: { team?: string; values?: boolean },
    requestId?: string,
  ): Promise<BookAnswer> {
    const withValues = input.values !== false;
    const shell = await deps.pageService.getShell(principal, requestId);
    const group = shell.groups.find(
      (entry) => "book" in entry && entry.book === true,
    );
    const tree = await treeOf(principal, withValues);
    const visible = new Map(
      tree.domains.flatMap((domain) =>
        domain.metrics.map(
          (metric) =>
            [`${metric.dataset}.${metric.name}`, metric.label] as const,
        ),
      ),
    );
    const guides = (group?.pages ?? []).flatMap((entry) => {
      const page = byPath.get(entry.path);
      if (page === undefined) return [];
      const equation = page.sections
        .flatMap((section) => section.blocks)
        .find((block) => "equation" in block)?.equation?.metric;
      return [
        {
          path: page.path,
          title: page.title,
          subtitle: page.subtitle,
          reading_minutes: page.reading_minutes ?? null,
          headline:
            equation !== undefined &&
            visible.has(`${equation.dataset}.${equation.metric}`)
              ? {
                  dataset: equation.dataset,
                  metric: equation.metric,
                  label:
                    visible.get(`${equation.dataset}.${equation.metric}`) ??
                    null,
                }
              : null,
        },
      ];
    });
    const listed = visibleAreas(tree).map((entry) => entry.area);
    const team =
      input.team === undefined
        ? null
        : await teamOf(
            principal,
            input.team,
            listed.map((area) => area.name),
            requestId,
          );
    // Only the metrics the answer shows: the guides' headlines, then each
    // area's, so past the cap the last areas read null first.
    const { valued, ...values } = await valuesOf(
      principal,
      tree,
      [
        ...guides.flatMap((guide) =>
          guide.headline === null ? [] : [guide.headline],
        ),
        ...listed.flatMap((area) => area.headline),
      ],
      requestId,
      withValues,
    );
    return {
      values_read: withValues,
      guides: guides.map((guide) => ({
        ...guide,
        headline: guide.headline === null ? null : valued(guide.headline),
      })),
      areas: listed.map((area) => ({
        ...area,
        headline: area.headline.map(valued),
      })),
      team,
      ...values,
    };
  }

  async function area(
    principal: Principal,
    name: string,
    requestId: string | undefined,
  ): Promise<AreaAnswer> {
    const tree = await treeOf(principal);
    const found = visibleAreas(tree).find((entry) => entry.area.name === name);
    if (found === undefined) throw notFound("page_not_found");
    const cards = found.metrics.filter(onCards);
    const first = found.area.headline[0];
    const headline =
      first === undefined
        ? null
        : await deps.catalog.getMetric(principal, {
            name: `${first.dataset}.${first.metric}`,
          });
    const position = headline?.where_it_sits;
    const labelOf = (metric: string) =>
      found.metrics.find((entry) => entry.name === metric)?.label ?? metric;
    const headlineNode = found.metrics.find(
      (metric) =>
        metric.dataset === first?.dataset && metric.name === first.metric,
    );
    const owners = cards.flatMap((metric) => {
      const owner = tag(metric, "owner");
      return owner === null ? [] : [owner];
    });
    const plan = found.metrics
      .filter((metric) => metric.name.startsWith("plan_"))
      .map((metric) => ({
        dataset: metric.dataset,
        metric: metric.name,
        label: metric.label,
      }));
    // A summary is one line people read: its links read as names.
    const summaryNames = new Map(
      tree.domains
        .flatMap((domain) => domain.metrics)
        .flatMap((metric) =>
          metric.label === null
            ? []
            : ([
                [`${metric.dataset}.${metric.name}`, metric.label],
                [metric.name, metric.label],
              ] as const),
        ),
    );
    const tiers = TIER_HEADINGS.map(([tier, heading]) => ({
      tier,
      heading,
      metrics: cards
        .filter((metric) => metric.tier === tier)
        .map((metric) => ({
          dataset: metric.dataset,
          metric: metric.name,
          label: metric.label,
          summary:
            metric.summary == null
              ? null
              : namedReferences(metric.summary, (key) => summaryNames.get(key)),
          importance: tag(metric, "importance"),
        }))
        .sort((left, right) => rank(left.importance) - rank(right.importance)),
    })).filter((entry) => entry.metrics.length > 0);
    // The metrics the page shows, plan metrics last, so past the cap they
    // read null first.
    const { valued, ...values } = await valuesOf(
      principal,
      tree,
      [
        ...found.area.headline,
        ...tiers.flatMap((entry) => entry.metrics),
        ...plan,
      ],
      requestId,
    );
    return {
      ...found.area,
      headline: found.area.headline.map(valued),
      owner:
        (headlineNode === undefined ? null : tag(headlineNode, "owner")) ??
        owners[0] ??
        null,
      plan_metrics: plan.map(valued),
      sum:
        first === undefined || position === undefined || position === null
          ? null
          : {
              metric: valued(first),
              terms: position.incomplete
                ? [{ visible: false }]
                : position.children.map((child) => ({
                    visible: true as const,
                    label: labelOf(child.metric),
                    sign: child.sign,
                  })),
            },
      tiers: tiers.map((entry) => ({
        ...entry,
        metrics: entry.metrics.map(valued),
      })),
      ...values,
    };
  }
  const rank = (importance: string | null) => {
    const at = importance === null ? -1 : IMPORTANCE.indexOf(importance);
    return at < 0 ? IMPORTANCE.length : at;
  };

  /**
   * A path get_page answers from the book service: "book", "book/areas/<area>",
   * or "guides", the Guides overview (spec 2026-12-02, R5).
   */
  const AREA = /^book\/areas\/([a-z][a-z0-9_]*)$/u;
  const isBookPath = (path: string) =>
    path === "book" || path === "guides" || AREA.test(path);

  return {
    isBookPath,
    read: (
      principal: Principal,
      input: { team?: string; values?: boolean },
      requestId?: string,
    ) =>
      auditedRead(
        deps.audit,
        "page",
        principal,
        "book",
        async () => {
          const answer = await book(principal, input, requestId);
          return {
            answer,
            rows: answer.guides.length + answer.areas.length,
          };
        },
        requestId,
      ),
    /** GET /book/areas/{area}: one area page, audited like the book; a hidden area answers like a missing one. */
    readArea: (principal: Principal, name: string, requestId?: string) =>
      auditedRead(
        deps.audit,
        "page",
        principal,
        `book:areas/${name}`,
        async () => {
          const answer = await area(principal, name, requestId);
          return { answer, rows: 1 };
        },
        requestId,
      ),
    /**
     * get_page's Markdown of the book's overview, one area page, or the Guides
     * overview: the shell's `guides` tree with the same page decisions, so a
     * guide the caller may not open is not listed.
     */
    markdown: (principal: Principal, path: string, requestId?: string) => {
      const match = AREA.exec(path);
      const guides = path === "guides";
      return auditedRead(
        deps.audit,
        "page",
        principal,
        match ? `book:areas/${match[1] ?? ""}` : guides ? "guides" : "book",
        async () => {
          const shell = guides
            ? await deps.pageService.getShell(principal, requestId)
            : undefined;
          const markdown = shell
            ? renderGuidesMarkdown(
                shell.guides,
                shell.guide_jobs,
                served(catalogUi(deps.pages), "pages"),
              )
            : match?.[1] !== undefined
              ? renderAreaMarkdown(await area(principal, match[1], requestId))
              : renderBookMarkdown(await book(principal, {}, requestId));
          if (principal.kind === "anonymous") {
            const length = Buffer.byteLength(markdown);
            if (length > ANONYMOUS_ANSWER_BYTES)
              throw demoResultTooLarge(length);
          }
          return {
            // The book has no link kind: ours while the section is served.
            answer: {
              markdown,
              // Guides is served under the pages section (spa.ts).
              link: served(catalogUi(deps.pages), guides ? "pages" : "book")
                ? `/${path}`
                : null,
            },
            rows: 1,
          };
        },
        requestId,
      );
    },
  };
}
export type BookService = ReturnType<typeof createBookService>;
