import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { auditedRead } from "./audited-read.js";
import type { ReadPool } from "./catalog.js";
import type { Queryable } from "./freshness.js";
import { VISIBLE } from "./lineage.js";
import { pagesReadWhole } from "./page-view.js";
import {
  band,
  encodeCursor,
  type GapCursor,
  QUALITY_KINDS,
  QUALITY_WHO,
  type QualityKind,
} from "./quality-input.js";
import type { DatasetCatalog } from "./query.js";
import { readSnapshot } from "./read-snapshot.js";
import { notFound } from "./service-error.js";
import { visibleDatasets, visiblePages } from "./visibility.js";

export {
  band,
  type Band,
  decodeCursor,
  encodeCursor,
  type GapCursor,
  QUALITY_KINDS,
  QUALITY_WHO,
  type QualityKind,
  qualityResourceKey,
  validQualityKey,
} from "./quality-input.js";

/*
 * The quality score as the runner's quality job wrote it
 * (docs/specs/2026-11-30-quality-score.md, Q4 and Q5). The project and type
 * totals name no resource, so anyone who may read the catalog reads them.
 * Every row that names a resource (gaps, areas, one resource) is shown only
 * when the catalog shows its node to the caller, or, for a page, when Cerbos
 * lets the caller view the page and, for a sub page, its parent. A hidden
 * resource answers exactly like a missing one.
 */

/** Each type's fixed share of the project score, divided by the shares of the types a project has (Q4). */
export const QUALITY_SHARES: Record<QualityKind, number> = {
  metric: 0.4,
  model: 0.25,
  dataset: 0.2,
  source: 0.15,
  page: 0.15,
};
export const DEFAULT_GAP_LIMIT = 50;
export const MAX_GAP_LIMIT = 200;
/** The current week and the twelve before it. */
const WEEKS = 13;

const bandShape = z.enum(["good", "fair", "poor"]).nullable();
const historyPoint = z.strictObject({
  /** The Monday that starts the week, YYYY-MM-DD. */
  week: z.iso.date(),
  score: z.number(),
  documentation_score: z.number(),
  merged: z.boolean(),
});
const history = z.array(historyPoint);
const resourceShape = z.strictObject({
  kind: z.enum(QUALITY_KINDS),
  key: z.string(),
  label: z.string(),
  area: z.string().nullable(),
});
const typeShape = z.strictObject({
  score: z.number().nullable(),
  documentation_score: z.number().nullable(),
  count: z.number().int(),
  poor: z.number().int(),
  history,
});
export const qualityAnswer = z.strictObject({
  project: z.strictObject({
    score: z.number().nullable(),
    documentation_score: z.number().nullable(),
    band: bandShape,
    history,
  }),
  types: z.strictObject({
    metric: typeShape,
    model: typeShape,
    dataset: typeShape,
    source: typeShape,
    page: typeShape,
  }),
  areas: z.array(
    z.strictObject({
      area: z.string(),
      score: z.number().int(),
      count: z.number().int(),
      poor: z.number().int(),
    }),
  ),
  gaps: z.array(
    z.strictObject({
      resource: resourceShape,
      score: z.number().int(),
      gain: z.number(),
      checks: z.array(
        z.strictObject({
          dimension: z.string(),
          check: z.string(),
          missing_points: z.number(),
          who: z.enum(QUALITY_WHO),
          file: z.string().nullable(),
          detail: z.string().nullable(),
        }),
      ),
    }),
  ),
  computed_at: z.iso.datetime({ offset: true }).nullable(),
  next_cursor: z.string().nullable(),
});
export type QualityAnswer = z.infer<typeof qualityAnswer>;

export const qualityResourceAnswer = z.strictObject({
  resource: resourceShape,
  score: z.number().int(),
  documentation_score: z.number().int(),
  band: z.enum(["good", "fair", "poor"]),
  /** 1 plus the resources of its type the caller sees that score higher; ties share a rank. */
  rank: z.number().int(),
  /** How many resources of its type the caller sees. */
  of: z.number().int(),
  dimensions: z.array(
    z.strictObject({ name: z.string(), points: z.number(), max: z.number() }),
  ),
  checks: z.array(
    z.strictObject({
      dimension: z.string(),
      check: z.string(),
      points: z.number(),
      earned: z.number(),
      who: z.enum(QUALITY_WHO),
      file: z.string().nullable(),
      detail: z.string().nullable(),
      required: z.boolean(),
      origin: z.string().nullable(),
    }),
  ),
  history,
  /** What fixing every missing check adds to the project score. */
  gain: z.number(),
});
export type QualityResourceAnswer = z.infer<typeof qualityResourceAnswer>;

export type QualityInput = {
  who?: (typeof QUALITY_WHO)[number];
  type?: QualityKind;
  area?: string;
  limit?: number;
  cursor?: GapCursor;
};

/** The catalog node a quality row names: its kind and its id prefix. */
const NODE = `case q.resource_kind when 'metric' then 'metric' when 'dataset' then 'dataset' when 'model' then 'dbt_model' when 'source' then 'raw_table' end`;
/** A type's share over all five, so a gain is what the project score moves when a project has every type. */
const SHARE = `case q.resource_kind when 'metric' then 0.4 when 'model' then 0.25 when 'dataset' then 0.2 when 'source' then 0.15 when 'page' then 0.15 end / 1.15`;
/**
 * The quality rows whose catalog node the caller sees: VISIBLE with $1 the
 * datasets the caller may describe, and, as the catalog lists models and raw
 * tables, not one AML hides.
 */
const VISIBLE_SCORES = `select q.* from quality_score q
      join catalog_node on catalog_node.id = ${NODE} || ':' || q.resource_key and catalog_node.kind = ${NODE}
     where ${VISIBLE}
       and not (kind in ('dbt_model', 'raw_table') and attrs @> '{"hidden": true}'::jsonb)`;
/** The quality job's check of a page's blocks (metrics_book.block_about). */
const BLOCK_CHECK = `'[{"check": "block_about"}]'::jsonb`;
/**
 * VISIBLE_SCORES and the pages the caller may view: the parameters named by
 * whole and cut hold their paths. A page is no catalog node, so Cerbos alone
 * decides. A page whose blocks the caller does not all get (cut) has no score
 * for them where it counts its blocks: the count, the places it names and a
 * score nothing shown explains would each tell of a block they may not see.
 */
const visibleScores = (whole: string, cut: string, condition: string) =>
  `${VISIBLE_SCORES}
       ${condition}
     union all
     select q.* from quality_score q
     where q.resource_kind = 'page'
       and (q.resource_key = any(${whole}::text[])
            or (q.resource_key = any(${cut}::text[]) and not q.checks @> ${BLOCK_CHECK}))
       ${condition}`;

export const QUALITY_STATEMENTS = {
  // $1 allowed datasets, $2 metric keys. A metric's tests fail when the quality
  // job's tests_pass check earned less than all of it with tests run: the job
  // writes "no tests ran" when none did (jobs/quality_score.py, _tests).
  failingTests: `select q.resource_key from (${VISIBLE_SCORES} and q.resource_kind = 'metric' and q.resource_key = any($2::text[])) q
     where exists (select from jsonb_array_elements(q.checks) c
                    where c->>'check' = 'tests_pass' and (c->>'earned')::numeric < 1
                      and c->>'detail' is distinct from 'no tests ran')
     order by q.resource_key collate "C"`,
  // $1 allowed datasets, $2 who, $3 type, $4 area, $5..$7 the cursor, $8 limit,
  // $9 the pages the caller may view whole, $10 those they get less of.
  // A type's weights are summed over all its resources: the gain is what a fix
  // adds to the project score, which counts every resource. The gain is
  // rounded to 12 places so the cursor's text, which the input accepts to 40,
  // and the sort and comparison it feeds agree on one value.
  gaps: `with totals as (
      select resource_kind, sum(weight) as total from quality_score group by resource_kind
    ), visible as (${visibleScores(
      "$9",
      "$10",
      `and ($3::text is null or q.resource_kind = $3)
       and ($4::text is null or q.area = $4)`,
    )}
    ), missing as (
      select q.resource_kind, q.resource_key, c.dimension, c."check", c.who, c.file, c.detail,
             c.points * (1 - c.earned) as missing
        from visible q,
             jsonb_to_recordset(q.checks) as c(dimension text, "check" text, points numeric, earned numeric, who text, file text, detail text)
       where c.earned < 1 and c.points > 0 and ($2::text is null or c.who = $2)
    ), gaps as (
      select q.resource_kind, q.resource_key, q.label, q.area, q.score,
             round(sum(m.missing) * q.weight / t.total * ${SHARE}, 12) as gain,
             jsonb_agg(jsonb_build_object('dimension', m.dimension, 'check', m."check",
                 'missing_points', round(m.missing, 2), 'who', m.who, 'file', m.file, 'detail', m.detail)
               order by m.missing desc, m.dimension collate "C", m."check" collate "C") as checks
        from visible q
        join missing m using (resource_kind, resource_key)
        join totals t using (resource_kind)
       group by q.resource_kind, q.resource_key, q.label, q.area, q.score, q.weight, t.total
    )
    select resource_kind, resource_key, label, area, score, gain::text as exact_gain,
           round(gain, 2)::float8 as gain, checks
      from gaps
     where $5::numeric is null or gain < $5::numeric
        or (gain = $5::numeric and (resource_kind collate "C" > $6::text
            or (resource_kind = $6::text and resource_key collate "C" > $7::text)))
     order by gain desc, resource_kind collate "C", resource_key collate "C"
     limit $8`,
  // $1 allowed datasets. Metrics only, lowest first; a metric with no area is in none.
  areas: `select area, round(sum(q.score * q.weight) / sum(q.weight))::int as score,
           count(*)::int as count, count(*) filter (where q.score < 50)::int as poor
      from (${VISIBLE_SCORES} and q.resource_kind = 'metric' and q.area is not null) q
     group by area
     order by score, area collate "C"`,
  // The project's days from the window's start, and the one day before it
  // that says whether the first week moved.
  projectDays: `with bounds as (
      select (date_trunc('week', current_date) - interval '${String(WEEKS - 1)} weeks')::date as start
    ), days as (
      select p.* from quality_project_day p, bounds where p.day >= bounds.start
      union all
      (select p.* from quality_project_day p, bounds where p.day < bounds.start order by p.day desc limit 1)
    )
    select day::text, date_trunc('week', day)::date::text as week, score, documentation_score,
           type_scores, build_sha, (select start from bounds)::text as start
      from days
     order by day`,
  computedAt: `select max(computed_at) as computed_at from quality_score`,
  // $1 allowed datasets, $2 kind, $3 key, $4 the pages the caller may view
  // whole, $5 those they get less of. Rank and of count only the
  // resources of the kind the caller sees, so they reveal no hidden score.
  // The gain divides by the type's total weight, as the project score does.
  resource: `with totals as (
      select resource_kind, sum(weight) as total from quality_score group by resource_kind
    ), seen as (${visibleScores("$4", "$5", "and q.resource_kind = $2")})
    select q.resource_kind, q.resource_key, q.label, q.area, q.score, q.documentation_score,
           q.dimensions, q.checks, (select count(*)::int from seen) as of,
           (select count(*)::int + 1 from seen o where o.score > q.score) as rank,
           round(coalesce((select sum((c->>'points')::numeric * (1 - (c->>'earned')::numeric))
                             from jsonb_array_elements(q.checks) c), 0)
                 * q.weight / t.total * ${SHARE}, 2)::float8 as gain
      from seen q
      join totals t using (resource_kind)
     where q.resource_key = $3`,
  // $1 kind, $2 key: one resource's days, with the project's build that day.
  resourceDays: `with bounds as (
      select (date_trunc('week', current_date) - interval '${String(WEEKS - 1)} weeks')::date as start
    ), days as (
      select d.day, d.score, d.documentation_score from quality_score_day d, bounds
       where d.resource_kind = $1 and d.resource_key = $2 and d.day >= bounds.start
      union all
      (select d.day, d.score, d.documentation_score from quality_score_day d, bounds
        where d.resource_kind = $1 and d.resource_key = $2 and d.day < bounds.start
        order by d.day desc limit 1)
    )
    select days.day::text, date_trunc('week', days.day)::date::text as week, days.score,
           days.documentation_score, p.build_sha, (select start from bounds)::text as start
      from days left join quality_project_day p on p.day = days.day
     order by days.day`,
};

type DayPoint = {
  day: string;
  week: string;
  score: number;
  documentation_score: number;
  build_sha: string | null;
};
export type HistoryPoint = z.infer<typeof historyPoint>;

/**
 * One point per week from the week's last day, from start on. A week is
 * merged when a build changed during it (a day's build differs from the day
 * before it) and its score moved by at least 1 from the week before.
 */
export function weekly(
  days: readonly DayPoint[],
  start: string,
): HistoryPoint[] {
  const weeks: { last: DayPoint; changed: boolean }[] = [];
  let previous: DayPoint | undefined;
  for (const day of days) {
    const changed =
      previous !== undefined &&
      previous.build_sha !== null &&
      day.build_sha !== null &&
      previous.build_sha !== day.build_sha;
    const current = weeks.at(-1);
    if (current?.last.week === day.week) {
      current.last = day;
      current.changed ||= changed;
    } else weeks.push({ last: day, changed });
    previous = day;
  }
  return weeks.flatMap(({ last, changed }, index) => {
    if (last.week < start) return [];
    const before = weeks[index - 1]?.last;
    return [
      {
        week: last.week,
        score: last.score,
        documentation_score: last.documentation_score,
        merged:
          changed &&
          before !== undefined &&
          Math.abs(last.score - before.score) >= 1,
      },
    ];
  });
}

const typeScore = z.object({
  score: z.number(),
  documentation_score: z.number(),
  count: z.number(),
  poor: z.number(),
});
type ProjectDay = DayPoint & { type_scores: unknown; start: string };

export type QualityDeps = {
  /** The deadlined pool, connected as api_rw. */
  pool: ReadPool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  pages: Pick<PageCatalog, "pages" | "shell">;
  audit: AuditLog;
};

export type QualityService = ReturnType<typeof createQualityService>;

export function createQualityService(deps: QualityDeps) {
  /** One request's reads against one snapshot, so a job writing between them cannot mix two runs. */
  const snapshot = <T>(work: (db: Queryable) => Promise<T>) =>
    readSnapshot(deps.pool, work);

  const allowed = (principal: Principal) =>
    visibleDatasets(deps.authorizer, deps.catalog, principal);

  const pageTitles = new Map(
    deps.pages.pages.map(({ path, title }) => [path, title]),
  );
  /**
   * A page's title comes from the catalog its access is decided on. The stored
   * one is the last quality job's, so it can be an older, more private title.
   */
  const labelOf = (row: {
    resource_kind: QualityKind;
    resource_key: string;
    label: string;
  }): string =>
    row.resource_kind === "page"
      ? (pageTitles.get(row.resource_key) ?? row.resource_key)
      : row.label;
  /** The paths of the pages the caller may open, those they get whole apart. */
  const allowedPages = async (
    principal: Principal,
  ): Promise<{ whole: string[]; cut: string[] }> => {
    const open = await visiblePages(deps.authorizer, deps.pages, principal);
    const whole = await pagesReadWhole(deps, principal, open);
    const paths = open.map(({ path }) => path);
    return {
      whole: paths.filter((path) => whole.has(path)),
      cut: paths.filter((path) => !whole.has(path)),
    };
  };

  return {
    /** The project, type and area scores with their history, and the gaps ranked by what fixing them adds. */
    overview(
      principal: Principal,
      input: QualityInput = {},
      requestId?: string,
    ): Promise<QualityAnswer> {
      return auditedRead(
        deps.audit,
        "quality",
        principal,
        "quality",
        async () => {
          const [datasets, pages] = await Promise.all([
            allowed(principal),
            allowedPages(principal),
          ]);
          const limit = Math.min(
            input.limit ?? DEFAULT_GAP_LIMIT,
            MAX_GAP_LIMIT,
          );
          const answer = await snapshot(async (db) => {
            const days = (
              await db.query<ProjectDay>(QUALITY_STATEMENTS.projectDays)
            ).rows;
            const gapRows = (
              await db.query<{
                resource_kind: QualityKind;
                resource_key: string;
                label: string;
                area: string | null;
                score: number;
                exact_gain: string;
                gain: number;
                checks: QualityAnswer["gaps"][number]["checks"];
              }>(QUALITY_STATEMENTS.gaps, [
                datasets,
                input.who ?? null,
                input.type ?? null,
                input.area ?? null,
                input.cursor?.gain ?? null,
                input.cursor?.kind ?? null,
                input.cursor?.key ?? null,
                limit + 1,
                pages.whole,
                pages.cut,
              ])
            ).rows;
            const areas = (
              await db.query<QualityAnswer["areas"][number]>(
                QUALITY_STATEMENTS.areas,
                [datasets],
              )
            ).rows;
            const computed = (
              await db.query<{ computed_at: Date | null }>(
                QUALITY_STATEMENTS.computedAt,
              )
            ).rows[0]?.computed_at;
            return { days, gapRows, areas, computed: computed ?? null };
          });
          const start = answer.days[0]?.start ?? "";
          const latest = answer.days.at(-1);
          const current =
            latest !== undefined && latest.day >= start ? latest : undefined;
          const typeOf = (day: ProjectDay, kind: QualityKind) => {
            const parsed = typeScore.safeParse(
              (day.type_scores as Record<string, unknown> | null)?.[kind],
            );
            return parsed.success ? parsed.data : undefined;
          };
          const types = Object.fromEntries(
            QUALITY_KINDS.map((kind) => {
              const now = current && typeOf(current, kind);
              return [
                kind,
                {
                  score: now?.score ?? null,
                  documentation_score: now?.documentation_score ?? null,
                  count: now?.count ?? 0,
                  poor: now?.poor ?? 0,
                  history: weekly(
                    answer.days.flatMap((day) => {
                      const scored = typeOf(day, kind);
                      return scored === undefined
                        ? []
                        : [
                            {
                              ...day,
                              score: scored.score,
                              documentation_score: scored.documentation_score,
                            },
                          ];
                    }),
                    start,
                  ),
                },
              ];
            }),
          ) as QualityAnswer["types"];
          const page = answer.gapRows.slice(0, limit);
          const last = page.at(-1);
          const result: QualityAnswer = {
            project: {
              score: current?.score ?? null,
              documentation_score: current?.documentation_score ?? null,
              band: band(current?.score ?? null),
              history: weekly(answer.days, start),
            },
            types,
            areas: answer.areas,
            gaps: page.map((row) => ({
              resource: {
                kind: row.resource_kind,
                key: row.resource_key,
                label: labelOf(row),
                area: row.area,
              },
              score: row.score,
              gain: row.gain,
              checks: row.checks,
            })),
            computed_at: answer.computed?.toISOString() ?? null,
            next_cursor:
              answer.gapRows.length > limit && last !== undefined
                ? encodeCursor({
                    gain: last.exact_gain,
                    kind: last.resource_kind,
                    key: last.resource_key,
                  })
                : null,
          };
          return { answer: result, rows: result.gaps.length };
        },
        requestId,
      );
    },

    /**
     * Which of the named metrics have tests failing on the models they read,
     * as the quality job last measured them; a metric the caller may not see
     * is never named.
     */
    failingTests(
      principal: Principal,
      metrics: readonly string[],
      requestId?: string,
    ): Promise<string[]> {
      return auditedRead(
        deps.audit,
        "quality",
        principal,
        "failing_tests",
        async () => {
          const datasets = await allowed(principal);
          const { rows } = await snapshot((db) =>
            db.query<{ resource_key: string }>(
              QUALITY_STATEMENTS.failingTests,
              [datasets, metrics.slice(0, 1000)],
            ),
          );
          const answer = rows.map((row) => row.resource_key);
          return { answer, rows: answer.length };
        },
        requestId,
      );
    },
    /** One resource's score, checks and history, or not found when the catalog does not show it. */
    resource(
      principal: Principal,
      input: { kind: QualityKind; key: string },
      requestId?: string,
    ): Promise<QualityResourceAnswer> {
      return auditedRead(
        deps.audit,
        "quality",
        principal,
        `quality:${input.kind}:${input.key}`,
        async () => {
          const [datasets, pages] = await Promise.all([
            allowed(principal),
            input.kind === "page"
              ? allowedPages(principal)
              : { whole: [], cut: [] },
          ]);
          const found = await snapshot(async (db) => {
            const row = (
              await db.query<{
                resource_kind: QualityKind;
                resource_key: string;
                label: string;
                area: string | null;
                score: number;
                documentation_score: number;
                dimensions: QualityResourceAnswer["dimensions"];
                checks: QualityResourceAnswer["checks"];
                of: number;
                rank: number;
                gain: number;
              }>(QUALITY_STATEMENTS.resource, [
                datasets,
                input.kind,
                input.key,
                pages.whole,
                pages.cut,
              ])
            ).rows[0];
            if (row === undefined) return undefined;
            const days = (
              await db.query<DayPoint & { start: string }>(
                QUALITY_STATEMENTS.resourceDays,
                [input.kind, input.key],
              )
            ).rows;
            return { row, days };
          });
          if (found === undefined) throw notFound("node_not_found");
          const { row, days } = found;
          const answer: QualityResourceAnswer = {
            resource: {
              kind: row.resource_kind,
              key: row.resource_key,
              label: labelOf(row),
              area: row.area,
            },
            score: row.score,
            documentation_score: row.documentation_score,
            band: band(row.score),
            rank: row.rank,
            of: row.of,
            dimensions: row.dimensions,
            checks: row.checks,
            history: weekly(days, days[0]?.start ?? ""),
            gain: row.gain,
          };
          return { answer, rows: 1 };
        },
        requestId,
      );
    },
  };
}
