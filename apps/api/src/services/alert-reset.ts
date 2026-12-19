import type pg from "pg";
import { z } from "zod";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import { session, type Principal } from "../access/principal.js";
import { alertPeriod } from "./alerts-arithmetic.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

/** An id, or a project alert's name, which is told why it has no reset. */
export const alertResetId = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,250}$/u),
});
export const alertResetQuery = z.strictObject({
  dry_run: z.enum(["true", "false"]).default("false"),
});
export const alertResetShape = z.object({
  /** False on a dry run, which checks everything and changes nothing. */
  applied: z.boolean(),
  reset: z.boolean(),
  id: z.uuid(),
  /** What was told for this period counts as untold. */
  period: z.iso.date(),
});

export const isAlertId = (id: string) => z.uuid().safeParse(id).success;

/** No list of project alerts is asked, so the answer names none. */
export const projectAlertRefusal = () =>
  new ServiceError(
    409,
    "alerts.project_alert",
    "Only a personal or team alert can be reset, by its id. A project alert changes in git.",
    undefined,
    {
      field: "id",
      rule: "the id of a personal or team alert",
      suggestion:
        "Read the id in your list of alerts. Change a project alert in git.",
    },
  );

/** `detail` is when the next reset works, as the database says it. */
const REFUSALS = {
  alert_reset_person: () =>
    new ServiceError(
      403,
      "forbidden",
      "Use your own live sign-in to reset an alert.",
    ),
  alert_reset_revision: () =>
    new ServiceError(
      409,
      "alerts.stale_revision",
      "The alert changed while it was being reset. Try again.",
      undefined,
      {
        field: "id",
        rule: "The alert must not change during its reset",
        suggestion: "Read the alert again, then reset it.",
      },
    ),
  alert_reset_paused: () =>
    new ServiceError(
      409,
      "alerts.paused",
      "The alert is paused, so there is nothing to reset.",
      undefined,
      {
        field: "id",
        rule: "Only an alert that is on can be reset",
        suggestion: "Resume the alert. It is checked at once.",
      },
    ),
  alert_reset_checking: () =>
    new ServiceError(
      409,
      "alerts.being_checked",
      "The alert is being checked right now.",
      undefined,
      {
        field: "id",
        rule: "An alert is reset between its checks",
        suggestion: "Wait a few seconds for the check to end, then reset it.",
      },
    ),
  alert_reset_recent: (detail) => {
    const again = new Date(detail ?? Date.now() + 600_000);
    const minutes = Math.max(
      1,
      Math.ceil((again.getTime() - Date.now()) / 60_000),
    );
    // The next whole minute, so the time said is never too early.
    const clock = new Date(Math.ceil(again.getTime() / 60_000) * 60_000)
      .toISOString()
      .slice(11, 16);
    return new ServiceError(
      409,
      "alerts.reset_recently",
      "The alert was reset less than 10 minutes ago.",
      undefined,
      {
        field: "id",
        // When it was reset last.
        value: new Date(again.getTime() - 600_000).toISOString(),
        rule: "An alert can be reset once in 10 minutes",
        suggestion: `Reset it again in ${String(minutes)} ${minutes === 1 ? "minute" : "minutes"}, from ${clock} UTC.`,
      },
    );
  },
  alert_reset_sending: () =>
    new ServiceError(
      409,
      "alerts.being_sent",
      "A message of this alert is being sent right now.",
      undefined,
      {
        field: "id",
        rule: "No message of the alert may be on its way",
        suggestion: "Wait a minute for the message to end, then reset it.",
      },
    ),
} satisfies Record<string, (detail?: string) => ServiceError>;

/** The refusal alert_rule_reset raised, or undefined for any other error. */
export function resetRefusal(cause: unknown): ServiceError | undefined {
  const error = z
    .object({
      code: z.string(),
      constraint: z.string().optional(),
      detail: z.string().optional(),
    })
    .safeParse(cause).data;
  if (error?.code === "P0002") return notFound("not_found");
  const name = error?.constraint;
  return name !== undefined && Object.hasOwn(REFUSALS, name)
    ? REFUSALS[name as keyof typeof REFUSALS](error?.detail)
    : undefined;
}

/**
 * Makes one alert start over for its current period, with its audit, in the
 * caller's transaction. `team` is null for the principal's own alert.
 */
export async function resetAlert(
  client: Pick<pg.PoolClient, "query">,
  principal: Principal,
  requestId: string,
  weekStarts: string,
  rule: {
    id: string;
    team: string | null;
    revision: string;
    grain: CatalogAlertRule["grain"];
  },
): Promise<{ id: string; period: string }> {
  const { rows } = await client.query<{ result: unknown }>(
    "select alert_rule_reset($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
    [
      principal.id,
      session(principal),
      principal.via,
      principal.client_id,
      requestId,
      rule.team,
      rule.id,
      rule.revision,
      alertPeriod(rule.grain, weekStarts, new Date()).start,
    ],
  );
  const result = z
    .object({ id: z.uuid(), period: z.iso.date() })
    .safeParse(rows[0]?.result);
  if (!result.success) throw unavailable(result.error);
  return result.data;
}
