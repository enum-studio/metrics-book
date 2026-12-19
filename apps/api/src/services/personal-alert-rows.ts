import type pg from "pg";
import { z } from "zod";
import { alertRule, storedAlertFields } from "./alert-rule.js";

export const personalAlertId = (id: string) =>
  `personal_${id.replaceAll("-", "")}`;

const personalAlertRow = storedAlertFields.extend({
  id: z.uuid(),
  user_id: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  revision: z.uuid(),
  created_at: z.date(),
});

export async function personalAlertRows(
  pool: Pick<pg.Pool, "query">,
  options:
    { owner: string } | { datasets: readonly string[]; target?: string | null },
) {
  const result =
    "owner" in options
      ? await pool.query(
          `select id,user_id,label,metric,condition,grain,severity,filters,breakdown,max_messages,enabled,revision,created_at
           from personal_alert_rule where user_id=$1 order by created_at,id`,
          [options.owner],
        )
      : await pool.query(
          `select id,user_id,label,metric,condition,grain,severity,filters,breakdown,max_messages,enabled,revision,created_at
           from personal_alert_rule where enabled and split_part(metric,'.',1)=any($1)
           and ($2::uuid is null or id=$2) order by id`,
          [options.datasets, options.target ?? null],
        );
  return personalAlertRow
    .array()
    .parse(result.rows)
    .map((stored) => {
      const rule = alertRule(stored, personalAlertId(stored.id));
      return {
        id: stored.id,
        owner: stored.user_id,
        label: stored.label,
        revision: stored.revision,
        enabled: stored.enabled,
        created_at: stored.created_at,
        rule,
      };
    });
}
