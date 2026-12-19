import { z } from "zod";

/** What the two lists of alerts say about an alert's checks. */
export const lastCheckShape = {
  /** When a check last passed that looked at a number: its own or a data refresh's since the last save. Null while it is paused. */
  last_checked_at: z.iso.datetime().nullable(),
  /** Its own check is due or runs: it was just saved, resumed or reset. */
  checking: z.boolean(),
  /** Its own last check failed, and no data refresh has checked it since or it waits for another try. */
  check_failed: z.boolean(),
  /** That check is tried again by itself within minutes. */
  check_retries: z.boolean(),
};

/**
 * The data run's check of each dataset that was asked for last, of those that
 * passed and evaluated somebody. One that may read nothing passes too, but
 * looked at no number. Not the one that ended last: that may be an older one
 * that took longer, and it would hide one asked for since a rule was saved.
 */
export const RUN_CHECKS = `select distinct on (name) name as dataset,c.requested_at,c.finished_at
  from alert_check c cross join lateral unnest(c.datasets) name
  where c.run_id is not null and c.status='passed' and c.evaluated>0 order by name,c.requested_at desc,c.finished_at desc`;

/**
 * A data run's check (`k`, of RUN_CHECKS) looked at rule `r` as it is now:
 * each save, resume and reset asks for the rule's own check (`o`) anew, and an
 * older run may have read what the rule was before.
 */
const RUN_SINCE = "k.requested_at>o.requested_at";

/**
 * The newest passed check that covered rule `r`: its own or a data run's of its
 * dataset. A failed check may have told no one, so it never counts as one. Nor
 * does anything once its own check found nobody to evaluate it for: a run says
 * only that it evaluated somebody for some rule of the dataset.
 */
export const LAST_CHECKED = `case when r.enabled and not (o.status='passed' and o.evaluated=0) then
  greatest(case when o.status='passed' then o.finished_at end,
    case when ${RUN_SINCE} then k.finished_at end) end`;

/** Its own check is due or runs. One that waits for another try does neither. */
export const CHECKING = `coalesce(o.status='pending' and (o.not_before is null or o.not_before<=now()),false)`;

/** Its own check failed and waits for another try. */
export const CHECK_RETRIES = `coalesce(o.status='pending' and o.not_before>now(),false)`;

/** Its own check failed and nothing has passed since, or it is tried again. Pausing removes that check. */
export const CHECK_FAILED = `(${CHECK_RETRIES} or coalesce(o.status='failed' and not coalesce(${RUN_SINCE} and k.finished_at>o.finished_at,false),false))`;
