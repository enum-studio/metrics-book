import { linkTarget } from "./links.js";
import type pg from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  constraintOf,
  createGate,
  invalidBody,
  ownSignIn,
  PIN_KINDS,
  targetKey,
  type TargetResolver,
} from "./pins.js";
import { unavailable } from "./query.js";
import { RECENT_VISIT_RATE_LIMIT, type RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

/**
 * What a person last opened, for the home's Recent
 * (docs/specs/2026-11-30-catalog-filters-and-home.md, H3). The SPA records a
 * visit when a resource page settles. Only a person's own sign-in records
 * one, never an impersonation, and the list is never read during one, so an
 * admin viewing as someone neither sees nor changes what they opened.
 * recent_visit's constraints decide what is valid.
 */
export const RECENT_KINDS = PIN_KINDS.filter((kind) => kind !== "view");
/**
 * As many as the table keeps: the home shows its newest few of every kind, and
 * the navigation the newest pages among them.
 */
export const RECENT_LIMIT = 30;

export const recentTarget = z.strictObject({
  kind: z.enum(RECENT_KINDS),
  target: z.string().min(1).max(1024),
});
export const recentRecorded = z
  .object({ recorded: z.literal(true) })
  .meta({ id: "RecentRecorded" });
export const recentItem = z
  .object({
    kind: z.enum(RECENT_KINDS),
    target: z.string(),
    label: z.string(),
    href: z.string().nullable(),
    link_target: linkTarget.nullable(),
    at: z.string(),
  })
  .meta({ id: "RecentItem" });
export type RecentItem = z.infer<typeof recentItem>;

const REFUSALS: Record<string, () => ServiceError> = {
  recent_visit_target_check: () =>
    invalidBody(
      "target",
      "a name that fits its kind, such as dataset.metric for a metric",
      "Send the kind and target of the page the person opened.",
    ),
  recent_visit_kind_check: () =>
    invalidBody(
      "kind",
      "one of metric, page, report, dataset, model, term or source",
      "Send the kind of the page the person opened.",
    ),
  unstorable: () =>
    invalidBody(
      "target",
      "storable UTF-8 text",
      "Remove control characters from the target.",
    ),
};

export function createRecents(deps: {
  pool: pg.Pool;
  audit: AuditLog;
  resolve: TargetResolver;
  limiter: RateLimiter;
}) {
  const { pool, resolve, limiter } = deps;
  const { decide, transaction } = createGate(deps);
  return {
    /** Moves a target to the top of the person's recents, or adds it. */
    record(
      principal: Principal,
      requestId: string,
      input: z.infer<typeof recentTarget>,
    ) {
      return decide(
        "recent_visit",
        principal,
        requestId,
        "record_visit",
        // A refusal names no request text: the target is named only once
        // the database has accepted it, as pins do.
        "new",
        async (allow) => {
          // Every page a person opens records a visit: a burst past the
          // minute's allowance is refused, and the table keeps 30 anyway.
          const taken = await limiter
            .take(principal, "recent_visit")
            .catch((cause: unknown) => {
              throw unavailable(cause);
            });
          if (!taken.allowed)
            throw new ServiceError(
              429,
              "recents.rate_limited",
              `Too many visits recorded this minute. Retry after ${String(taken.retryAfter)} s.`,
              taken.retryAfter,
              {
                field: "recents",
                value: RECENT_VISIT_RATE_LIMIT.limit,
                rule: `at most ${String(RECENT_VISIT_RATE_LIMIT.limit)} visits a minute per person`,
                suggestion: "Record a visit only when a resource page settles.",
              },
            );
          // The visit and its audit row commit together, or neither does.
          return transaction(`recent:${principal.id}`, async (client) => {
            await client
              .query(
                `insert into recent_visit (user_id, kind, target, at) values ($1, $2, $3, now())
                 on conflict (user_id, kind, target) do update set at = excluded.at`,
                [principal.id, input.kind, input.target],
              )
              .catch((cause: unknown) => {
                const refusal = REFUSALS[constraintOf(cause)];
                throw refusal === undefined ? unavailable(cause) : refusal();
              });
            await allow(`${input.kind}:${input.target}`);
            return recentRecorded.parse({ recorded: true });
          });
        },
      );
    },
    /**
     * The newest things the person opened that they may still see, at most
     * RECENT_LIMIT of them; null for anyone but a person's own sign-in, an
     * impersonation and an export renderer included. Hidden and removed targets are left out.
     */
    async list(
      principal: Principal,
      requestId: string,
    ): Promise<RecentItem[] | null> {
      if (!ownSignIn(principal)) return null;
      const { rows } = await pool
        .query<{
          kind: (typeof RECENT_KINDS)[number];
          target: string;
          at: Date;
        }>(
          "select kind, target, at from recent_visit where user_id=$1 order by at desc, kind, target limit $2",
          [principal.id, RECENT_LIMIT],
        )
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      if (rows.length === 0) return [];
      const found = await resolve(principal, rows, requestId);
      return rows.flatMap((row) => {
        const resolved = found.get(targetKey(row.kind, row.target));
        return resolved?.state === "ok"
          ? [
              recentItem.parse({
                kind: row.kind,
                target: row.target,
                label: resolved.label,
                href: resolved.href,
                link_target: resolved.link_target,
                at: row.at.toISOString(),
              }),
            ]
          : [];
      });
    },
  };
}
export type Recents = ReturnType<typeof createRecents>;
