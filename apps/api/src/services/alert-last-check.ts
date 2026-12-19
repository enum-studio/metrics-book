import { z } from "zod";

/** What the two lists of alerts say about an alert's checks. */
export const lastCheckShape = {
  /** When a check last passed: its own or a data refresh's. Null while it is paused. */
  last_checked_at: z.iso.datetime().nullable(),
  /** Its own check is due or runs: it was just saved, resumed or reset. */
  checking: z.boolean(),
  /** Its own last check failed, and no data refresh has checked it since or it waits for another try. */
  check_failed: z.boolean(),
  /** That check is tried again by itself within minutes. */
  check_retries: z.boolean(),
};

/** When a data run last checked the alerts of each dataset, every one of them. */
export const RUN_CHECKS = `select name as dataset,max(c.finished_at) as finished_at
  from alert_check c cross join lateral unnest(c.datasets) name
  where c.run_id is not null and c.status='passed' group by name`;

/**
 * The newest passed check that covered rule `r`: its own (`o`) or a data
 * run's of its dataset (`k`, of RUN_CHECKS) since the rule exists. A failed
 * check may have told no one, so it never counts as one.
 */
export const LAST_CHECKED = `case when r.enabled then
  greatest(case when o.status='passed' then o.finished_at end,
    case when k.finished_at>r.created_at then k.finished_at end) end`;

/** Its own check is due or runs. One that waits for another try does neither. */
export const CHECKING = `coalesce(o.status='pending' and (o.not_before is null or o.not_before<=now()),false)`;

/** Its own check failed and waits for another try. */
export const CHECK_RETRIES = `coalesce(o.status='pending' and o.not_before>now(),false)`;

/** Its own check failed and nothing has passed since, or it is tried again. Pausing removes that check. */
export const CHECK_FAILED = `(${CHECK_RETRIES} or coalesce(o.status='failed' and (k.finished_at is null or k.finished_at<=o.finished_at),false))`;
