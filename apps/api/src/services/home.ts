import { linkTarget } from "./links.js";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { CatalogService } from "./catalog.js";
import {
  constraintOf,
  createGate,
  invalidBody,
  ownSignIn,
  targetKey,
  type TargetResolver,
} from "./pins.js";
import type { QualityService } from "./quality.js";
import { unavailable } from "./query.js";
import { recentItem, type Recents } from "./recents.js";
import type { TeamNumbers } from "./team-numbers.js";

/**
 * The personal parts of GET /api/v1/me/home
 * (docs/specs/2026-11-30-catalog-filters-and-home.md, H1, H3 and H4), beside
 * the team's curated sections the curation service answers:
 * - attention: the kinds Needs attention holds, the person's choice;
 * - recent: what they last opened, null during an impersonation;
 * - health: the metrics they own whose inputs are behind or whose tests
 *   fail, null during an impersonation, as page freshness is.
 * home_preference's constraint decides which attention kinds are valid.
 */
export const ATTENTION_KINDS = [
  "alerts",
  "data_health",
  "no_description",
  "budget_missing",
] as const;
export const DEFAULT_ATTENTION: AttentionKind[] = ["alerts", "data_health"];
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
/** The owned metrics the health read considers: every one a person may plausibly own. */
export const HEALTH_METRICS = 1000;
/** The catalog's freshness read takes this many metrics at a time. */
const BEHIND_BATCH = 64;

export const homePreferencesInput = z.strictObject({
  attention: z.array(z.string().max(64)).max(16),
});
export const homePreferences = z
  .object({ attention: z.array(z.enum(ATTENTION_KINDS)) })
  .meta({ id: "HomePreferences" });
export const healthItem = z
  .object({
    metric: z.string(),
    label: z.string(),
    href: z.string().nullable(),
    link_target: linkTarget.nullable(),
    behind: z.boolean(),
    tests_failing: z.boolean(),
  })
  .meta({ id: "HomeHealthItem" });
export const personalHome = z.object({
  attention: z.array(z.enum(ATTENTION_KINDS)),
  recent: z.object({ items: z.array(recentItem) }).nullable(),
  health: z
    .object({ count: z.number().int(), items: z.array(healthItem) })
    .nullable(),
});
export type PersonalHome = z.infer<typeof personalHome>;

const ORDER = new Map(ATTENTION_KINDS.map((kind, index) => [kind, index]));
/** The kinds in the API's fixed order, each once; the database refuses the rest. */
const ordered = (kinds: readonly string[]) =>
  [...new Set(kinds)].sort(
    (left, right) =>
      (ORDER.get(left as AttentionKind) ?? ATTENTION_KINDS.length) -
        (ORDER.get(right as AttentionKind) ?? ATTENTION_KINDS.length) ||
      left.localeCompare(right),
  );

export function createHome(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  recents: Recents;
  resolve: TargetResolver;
  catalog: Pick<CatalogService, "metricsBehind">;
  quality: Pick<QualityService, "failingTests">;
  numbers?: Pick<TeamNumbers, "ofSections">;
}) {
  const { pool, recents, resolve, catalog, quality } = deps;
  const { decide, transaction } = createGate(deps);
  const fail = (cause: unknown) => {
    throw unavailable(cause);
  };

  async function attention(principal: Principal): Promise<AttentionKind[]> {
    if (principal.kind !== "person" || principal.page_export)
      return DEFAULT_ATTENTION;
    const { rows } = await pool
      .query<{
        attention: AttentionKind[];
      }>("select attention from home_preference where user_id=$1", [
        principal.id,
      ])
      .catch(fail);
    return rows[0]?.attention ?? DEFAULT_ATTENTION;
  }

  /** The owned metrics with something wrong, through the catalog's visibility. */
  async function health(principal: Principal, requestId: string) {
    if (!ownSignIn(principal)) return null;
    const { rows } = await pool
      .query<{ metric_key: string }>(
        // Owner rows of metrics no longer in the catalog take no place.
        `select o.metric_key from metric_owner o
           join "user" u on public.access_fold(u.email) = o.email
           join catalog_node n on n.id = 'metric:' || o.metric_key and n.kind = 'metric'
          where u.id = $1
          order by o.metric_key collate "C"
          limit ${String(HEALTH_METRICS)}`,
        [principal.id],
      )
      .catch(fail);
    const owned = rows.map((row) => row.metric_key);
    if (owned.length === 0) return { count: 0, items: [] };
    const batches: string[][] = [];
    for (let start = 0; start < owned.length; start += BEHIND_BATCH)
      batches.push(owned.slice(start, start + BEHIND_BATCH));
    const [behindBatches, failing] = await Promise.all([
      Promise.all(
        batches.map((batch) => catalog.metricsBehind(principal, batch)),
      ),
      quality.failingTests(principal, owned, requestId),
    ]);
    const behind = behindBatches.flat();
    const wrong = owned.filter(
      (name) => behind.includes(name) || failing.includes(name),
    );
    if (wrong.length === 0) return { count: 0, items: [] };
    // A metric the person may no longer see is left out, as on every list.
    const found = await resolve(
      principal,
      wrong.map((target) => ({ kind: "metric" as const, target })),
      requestId,
    );
    const items = wrong.flatMap((metric) => {
      const resolved = found.get(targetKey("metric", metric));
      return resolved?.state === "ok"
        ? [
            healthItem.parse({
              metric,
              label: resolved.label,
              href: resolved.href,
              link_target: resolved.link_target,
              behind: behind.includes(metric),
              tests_failing: failing.includes(metric),
            }),
          ]
        : [];
    });
    return { count: items.length, items };
  }

  return {
    /** Each team's section with the key numbers it leads the home with. */
    ...(deps.numbers && { lead: deps.numbers.ofSections }),
    /** The personal sections of the person's home. */
    async read(principal: Principal, requestId: string): Promise<PersonalHome> {
      const [kinds, recent, healthy] = await Promise.all([
        attention(principal),
        recents.list(principal, requestId),
        health(principal, requestId),
      ]);
      return personalHome.parse({
        attention: kinds,
        recent: recent === null ? null : { items: recent },
        health: healthy,
      });
    },
    /** Replaces what Needs attention holds, for the person's own sign-in only. */
    setPreferences(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof homePreferencesInput>,
    ) {
      return decide(
        "home_preference",
        principal,
        requestId,
        "update",
        "attention",
        async (allow) => {
          const kinds = ordered(input.attention);
          // The choice and its audit row commit together, or neither does.
          return transaction(`home:${principal.id}`, async (client) => {
            const { rows } = await client
              .query<{ attention: AttentionKind[] }>(
                `insert into home_preference (user_id, attention, updated_at) values ($1, $2::text[], now())
               on conflict (user_id) do update set attention = excluded.attention, updated_at = excluded.updated_at
               returning attention`,
                [principal.id, kinds],
              )
              .catch((cause: unknown) => {
                const constraint = constraintOf(cause);
                if (
                  constraint === "home_preference_attention_check" ||
                  constraint === "unstorable"
                )
                  throw invalidBody(
                    "attention",
                    `kinds from ${ATTENTION_KINDS.join(", ")}`,
                    'Send {"attention":["alerts","data_health"]}.',
                  );
                throw unavailable(cause);
              });
            await allow();
            return homePreferences.parse({ attention: rows[0]?.attention });
          });
        },
      );
    },
  };
}
export type Home = ReturnType<typeof createHome>;
