import type pg from "pg";
import { z } from "zod";
import { alertRule, storedAlertFields } from "./alert-rule.js";
const row = storedAlertFields.extend({
  id: z.uuid(),
  role: z.string(),
  revision: z.uuid(),
});
export async function teamAlertRows(
  pool: Pick<pg.Pool, "query">,
  datasets: string[],
  target: string | null,
) {
  const result = await pool.query(
    "select id,role,revision,metric,condition,grain,severity,filters,breakdown,max_messages from team_alert_rule where enabled and split_part(metric,'.',1)=any($1) and ($2::uuid is null or id=$2) order by id",
    [datasets, target],
  );
  return row
    .array()
    .parse(result.rows)
    .map((stored) => {
      const rule = alertRule(stored, `team_${stored.id.replaceAll("-", "")}`, [
        stored.role,
      ]);
      return {
        id: stored.id,
        role: stored.role,
        revision: stored.revision,
        rule,
      };
    });
}
