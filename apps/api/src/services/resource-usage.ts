import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { pageResourcesOf, type PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { VISIBLE } from "./lineage.js";
import { type DatasetCatalog, notFound, unavailable } from "./query.js";
import {
  visibleReportIds,
  type ReportLookup,
  type ReportVisibility,
} from "./reports.js";
import { authorizeEach, visibleDatasets } from "./visibility.js";

export const USAGE_KINDS = [
  "metric",
  "dataset",
  "model",
  "source",
  "page",
  "report",
] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];
export const USAGE_DOORS = ["web", "mcp", "api", "report", "sync"] as const;
/** A team with fewer readers than this shows as "Other", so no count points at one person. */
export const MIN_TEAM_READERS = 3;
export const HOW_COUNTED =
  "Counted from the audit log's allowed reads, rolled up hourly; distinct people and agents over the last 30 days, never named. A page opened in the app counts once a visit; up to version 0.5.11 a visit counted about twice and the server's own warm-up reads counted as an agent's, and those counts are kept.";

const doors = z.object({
  web: z.number(),
  mcp: z.number(),
  api: z.number(),
  report: z.number(),
  sync: z.number(),
});
export const resourceUsage = z
  .object({
    people_30d: z.number(),
    agents_30d: z.number(),
    reads_30d: z.number(),
    rank: z.number(),
    of: z.number(),
    weeks: z.array(z.number()),
    doors,
    teams: z.array(
      z.object({ team: z.string(), label: z.string(), people: z.number() }),
    ),
    last_read_day: z.string().nullable(),
    unused_days: z
      .number()
      .nullable()
      .describe(
        "Days since the last read, when there was one in the kept history and none in the last 30 days; null otherwise. A resource never read in the kept history is not read since history_since.",
      ),
    history_since: z
      .string()
      .nullable()
      .describe(
        "The earliest UTC day the counts cover: the first day with any read, or the last rollup's day while none has a read; null before the first rollup.",
      ),
    computed_through: z
      .string()
      .nullable()
      .describe("When the hourly rollup last ran; null before the first run."),
    how_counted: z.string(),
  })
  .meta({ id: "ResourceUsage" });

/**
 * How much history the counts hold: when the rollup last ran, and the earliest
 * day they cover. Neither claims more than exists.
 */
export async function usageHistory(
  pool: Pick<Pool, "query">,
): Promise<{ computed_through: string | null; history_since: string | null }> {
  const { rows } = await pool.query<{
    rolled_at: Date | null;
    first_day: string | null;
  }>(
    `select (select rolled_at from usage_rollup_state) as rolled_at,
            (select min(day)::text from usage_day) as first_day`,
  );
  const rolled = rows[0]?.rolled_at ?? null;
  const first = rows[0]?.first_day ?? null;
  const rolledDay = rolled === null ? null : rolled.toISOString().slice(0, 10);
  return {
    computed_through: rolled === null ? null : rolled.toISOString(),
    history_since:
      first !== null && (rolledDay === null || first < rolledDay)
        ? first
        : rolledDay,
  };
}
export const resourceUsageList = z
  .object({
    items: z.array(
      z.object({
        key: z.string(),
        reads_30d: z.number(),
        people_30d: z.number(),
        agents_30d: z.number(),
        unused_90d: z
          .boolean()
          .describe(
            "True when the resource was not read in the last 90 days. False while the kept history is shorter than 90 days: the counts cannot say it was unused for longer than they cover.",
          ),
      }),
    ),
  })
  .meta({ id: "ResourceUsageList" });
export const usageKindParam = z.enum(USAGE_KINDS);

export type TeamCount = { team: string | null; people: number };
/**
 * Teams with fewer than MIN_TEAM_READERS readers, and people without a team,
 * fold into "other"; "other" is listed only when it holds that many, otherwise
 * it is dropped, so no listed count can be one or two named people.
 */
export function foldTeams(
  rows: TeamCount[],
  labels: Map<string, string>,
): { team: string; label: string; people: number }[] {
  const shown: { team: string; label: string; people: number }[] = [];
  let other = 0;
  for (const row of rows) {
    if (row.team !== null && row.people >= MIN_TEAM_READERS)
      shown.push({
        team: row.team,
        label: labels.get(row.team) ?? row.team,
        people: row.people,
      });
    else other += row.people;
  }
  shown.sort((a, b) => b.people - a.people || a.team.localeCompare(b.team));
  if (other >= MIN_TEAM_READERS)
    shown.push({ team: "other", label: "Other", people: other });
  return shown;
}

export type UsageVisibilityDeps = {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  reports: ReportLookup | ReportVisibility;
  pages: Pick<PageCatalog, "pages" | "shell">;
};
export interface UsageVisibility {
  /** The keys of one kind the principal may see, as the usage tables name them. */
  keys(principal: Principal, kind: UsageKind): Promise<string[]>;
  /** Display names from the catalog (a page's title, a node's label); a key without one is its own label. */
  labels(principal: Principal, kind: UsageKind): Promise<Map<string, string>>;
}
const NODE_KIND = { metric: "metric", model: "dbt_model", source: "source" };

export function createUsageVisibility(
  deps: UsageVisibilityDeps,
): UsageVisibility {
  const { pool, authorizer, catalog, reports, pages } = deps;
  const resourcesOf = pageResourcesOf(pages);
  return {
    async labels(principal, kind) {
      const found = new Map<string, string>();
      if (kind === "page") {
        for (const page of pages.pages) found.set(page.path, page.title);
        return found;
      }
      if (kind === "report") return found;
      const allowed = await visibleDatasets(authorizer, catalog, principal);
      try {
        const { rows } = await pool.query<{ key: string; label: string }>(
          `select substr(id, strpos(id, ':') + 1) as key, label from catalog_node
            where ${VISIBLE} and kind = $2 and id not like 'template:%' and label is not null`,
          [allowed, kind === "dataset" ? "dataset" : NODE_KIND[kind]],
        );
        for (const row of rows) found.set(row.key, row.label);
        return found;
      } catch (cause) {
        throw unavailable(cause);
      }
    },
    async keys(principal, kind) {
      if (kind === "dataset")
        return visibleDatasets(authorizer, catalog, principal);
      if (kind === "report") {
        const ids =
          "visibleReportIds" in reports
            ? await reports.visibleReportIds(principal)
            : await visibleReportIds(authorizer, reports, principal);
        return ids.map((id) => id.slice("report:".length));
      }
      if (kind === "page") {
        try {
          const listed = pages.pages.filter((page) => page.parameter === null);
          const decisions = await authorizeEach(
            authorizer,
            principal,
            "view",
            listed.map(resourcesOf),
          );
          return listed
            .filter((_, index) => decisions[index] === true)
            .map((page) => page.path);
        } catch (cause) {
          throw unavailable(cause);
        }
      }
      const allowed = await visibleDatasets(authorizer, catalog, principal);
      try {
        const { rows } = await pool.query<{ key: string }>(
          `select substr(id, strpos(id, ':') + 1) as key from catalog_node
            where ${VISIBLE} and kind = $2 and id not like 'template:%'
            order by 1`,
          [allowed, NODE_KIND[kind]],
        );
        return rows.map((row) => row.key);
      } catch (cause) {
        throw unavailable(cause);
      }
    },
  };
}

export type ResourceUsage = z.infer<typeof resourceUsage>;
export type ResourceUsageList = z.infer<typeof resourceUsageList>;
export interface ResourceUsageService {
  one(
    principal: Principal,
    requestId: string,
    kind: UsageKind,
    key: string,
  ): Promise<ResourceUsage>;
  list(
    principal: Principal,
    requestId: string,
    kind: UsageKind,
  ): Promise<ResourceUsageList>;
}

const DAY = 86_400_000;
export const utcDay = (text: string) => Date.parse(`${text}T00:00:00Z`);
export const dayText = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The Monday of the week holding this UTC day. */
export const mondayOf = (ms: number) =>
  ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY;

export function createResourceUsage(deps: {
  pool: Pick<Pool, "query">;
  visibility: UsageVisibility;
  audit: AuditLog;
  /** The teams the project declares (declaredTeams); a reader of another role has none. */
  teams: readonly string[];
}): ResourceUsageService {
  const { pool, visibility, audit, teams: declared } = deps;

  async function record(
    principal: Principal,
    requestId: string,
    id: string,
    decision: "allow" | "deny",
    status: string,
    rows?: number,
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        action: "describe",
        resource: { kind: "usage", id },
        decision,
        status,
        ...(rows !== undefined && { rows }),
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  async function today(): Promise<string> {
    const { rows } = await pool.query<{ today: string }>(
      "select (now() at time zone 'UTC')::date::text as today",
    );
    return rows[0]?.today ?? dayText(Date.now());
  }

  return {
    async one(principal, requestId, kind, key) {
      const id = `${kind}:${key}`;
      const visible = await visibility.keys(principal, kind);
      if (!visible.includes(key)) {
        await record(principal, requestId, id, "deny", "node_not_found");
        throw notFound("node_not_found");
      }
      let answer: ResourceUsage;
      try {
        const now = await today();
        const monday = mondayOf(utcDay(now));
        const firstWeek = monday - 12 * 7 * DAY;
        const [counts, teamRows, days, ranked, through] = await Promise.all([
          pool.query<{ people: string; agents: string }>(
            `select count(distinct principal_id) filter (where principal_kind = 'person') as people,
                    count(distinct principal_id) filter (where principal_kind = 'agent') as agents
               from usage_read
              where resource_kind = $1 and resource_key = $2
                and day > $3::date - 30`,
            [kind, key, now],
          ),
          pool.query<{ team: string | null; people: string }>(
            // Folded before the count, so one person read under two roles that
            // are no team counts once.
            `select case when team = any($4::text[]) then team end as team,
                count(distinct principal_id) as people
               from usage_read
              where resource_kind = $1 and resource_key = $2
                and principal_kind = 'person' and day > $3::date - 30
              group by 1`,
            [kind, key, now, declared],
          ),
          pool.query<{ day: string; door: string; reads: number }>(
            `select day::text, door, reads from usage_day
              where resource_kind = $1 and resource_key = $2
              order by day`,
            [kind, key],
          ),
          pool.query<{ resource_key: string; reads: string }>(
            `select resource_key, sum(reads) as reads from usage_day
              where resource_kind = $1 and resource_key = any($2::text[])
                and day > $3::date - 30
              group by resource_key`,
            [kind, visible, now],
          ),
          usageHistory(pool),
        ]);
        const teams = teamRows.rows.flatMap((row) =>
          row.team ? [row.team] : [],
        );
        const labelRows =
          teams.length === 0
            ? []
            : (
                await pool.query<{ role: string; heading: string | null }>(
                  "select role, heading from team_home where role = any($1::text[])",
                  [teams],
                )
              ).rows;
        const weeks = Array<number>(13).fill(0);
        const byDoor = { web: 0, mcp: 0, api: 0, report: 0, sync: 0 };
        let reads30 = 0;
        let last: string | null = null;
        const since30 = utcDay(now) - 29 * DAY;
        for (const row of days.rows) {
          const at = utcDay(row.day);
          last = row.day;
          if (at >= firstWeek && at <= monday + 6 * DAY) {
            const week = Math.floor((at - firstWeek) / (7 * DAY));
            weeks[week] = (weeks[week] ?? 0) + row.reads;
          }
          if (at >= since30) {
            reads30 += row.reads;
            if (row.door in byDoor)
              byDoor[row.door as keyof typeof byDoor] += row.reads;
          }
        }
        const rank =
          1 +
          ranked.rows.filter(
            (row) => row.resource_key !== key && Number(row.reads) > reads30,
          ).length;
        answer = {
          people_30d: Number(counts.rows[0]?.people ?? 0),
          agents_30d: Number(counts.rows[0]?.agents ?? 0),
          reads_30d: reads30,
          rank,
          of: visible.length,
          weeks,
          doors: byDoor,
          teams: foldTeams(
            teamRows.rows.map((row) => ({
              team: row.team,
              people: Number(row.people),
            })),
            new Map(
              labelRows.flatMap((row) =>
                row.heading === null ? [] : [[row.role, row.heading] as const],
              ),
            ),
          ),
          last_read_day: last,
          // Never more days than the history holds: with no read in it, the
          // chip reads "Not read since history_since" instead.
          unused_days:
            reads30 > 0 || last === null
              ? null
              : Math.floor((utcDay(now) - utcDay(last)) / DAY),
          history_since: through.history_since,
          computed_through: through.computed_through,
          how_counted: HOW_COUNTED,
        };
      } catch (cause) {
        await record(principal, requestId, id, "deny", "unavailable");
        throw unavailable(cause);
      }
      await record(principal, requestId, id, "allow", "ok", 1);
      return answer;
    },

    async list(principal, requestId, kind) {
      const keys = await visibility.keys(principal, kind);
      let answer: ResourceUsageList;
      try {
        const now = await today();
        const history = (await usageHistory(pool)).history_since;
        // Never claim 90 unused days from less history than that.
        const fullHistory =
          history !== null && history <= dayText(utcDay(now) - 89 * DAY);
        const [reads, people] = await Promise.all([
          pool.query<{ resource_key: string; reads: string; used: boolean }>(
            `select resource_key,
                    coalesce(sum(reads) filter (where day > $3::date - 30), 0) as reads,
                    bool_or(day > $3::date - 90) as used
               from usage_day
              where resource_kind = $1 and resource_key = any($2::text[])
              group by resource_key`,
            [kind, keys, now],
          ),
          pool.query<{ resource_key: string; people: string; agents: string }>(
            `select resource_key,
                    count(distinct principal_id) filter (where principal_kind = 'person') as people,
                    count(distinct principal_id) filter (where principal_kind = 'agent') as agents
               from usage_read
              where resource_kind = $1 and resource_key = any($2::text[])
                and day > $3::date - 30
              group by resource_key`,
            [kind, keys, now],
          ),
        ]);
        const readOf = new Map(
          reads.rows.map((row) => [row.resource_key, row]),
        );
        const peopleOf = new Map(
          people.rows.map((row) => [row.resource_key, row]),
        );
        answer = {
          items: keys.map((key) => ({
            key,
            reads_30d: Number(readOf.get(key)?.reads ?? 0),
            people_30d: Number(peopleOf.get(key)?.people ?? 0),
            agents_30d: Number(peopleOf.get(key)?.agents ?? 0),
            unused_90d: fullHistory && readOf.get(key)?.used !== true,
          })),
        };
      } catch (cause) {
        await record(principal, requestId, kind, "deny", "unavailable");
        throw unavailable(cause);
      }
      await record(
        principal,
        requestId,
        kind,
        "allow",
        "ok",
        answer.items.length,
      );
      return answer;
    },
  };
}
