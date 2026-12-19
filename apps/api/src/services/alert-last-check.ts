import { z } from "zod";

/** What the two lists of alerts say about an alert's checks. */
export const lastCheckShape = {
  /** When it was last checked: by its own check or by a data refresh. Null while it is paused. */
  last_checked_at: z.iso.datetime().nullable(),
  /** Its own check waits or runs: it was just saved, resumed or reset. */
  checking: z.boolean(),
};

/** When a data run last checked the alerts of each dataset. */
export const RUN_CHECKS = `select name as dataset,max(c.finished_at) as finished_at
  from alert_check c cross join lateral unnest(c.datasets) name where c.run_id is not null group by name`;

/**
 * The newest finished check that covered rule `r`: its own (`o`) or a data
 * run's of its dataset (`k`, of RUN_CHECKS) since the rule exists.
 */
export const LAST_CHECKED = `case when r.enabled then
  greatest(o.finished_at,case when k.finished_at>r.created_at then k.finished_at end) end`;
