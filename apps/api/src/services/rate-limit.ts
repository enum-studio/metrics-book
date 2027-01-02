import type { Pool } from "pg";
import type { Principal } from "../access/principal.js";
import { hasAnonymousAdmission } from "../http/anonymous-limits.js";
import { untimed } from "../http/timing.js";
import { WARM_ACCOUNT_PREFIX } from "../semantic/query-admission.js";

export type RateLimit = { limit: number; windowSeconds: number };

/** Queries a principal may ask in a minute. */
export const QUERY_RATE_LIMIT: RateLimit = { limit: 60, windowSeconds: 60 };

export const REPORT_PREVIEW_RATE_LIMIT: RateLimit = {
  limit: 600,
  windowSeconds: 60,
};

export const OPS_REQUEST_RATE_LIMIT: RateLimit = {
  limit: 120,
  windowSeconds: 60,
};
/** Runs a person may ask to start in an hour, refused ones included. */
export const CHAIN_START_RATE_LIMIT: RateLimit = {
  limit: 5,
  windowSeconds: 3600,
};
/**
 * Declared actions a caller may run in a minute, dry runs included. A save on
 * the Targets screen is two calls, the review and the save, and `mb budgets
 * set` is one, each with up to 400 targets, so a call counts once whatever it
 * holds. `mb` takes over half a second to start, so a backfill that runs it
 * once per metric in a loop stays under two calls a second.
 */
export const ACTION_RATE_LIMIT: RateLimit = { limit: 120, windowSeconds: 60 };
/** Questions a person may file in an hour, on top of the database's 50 a day. */
export const QUESTION_RATE_LIMIT: RateLimit = {
  limit: 10,
  windowSeconds: 3600,
};
/** Answers a person may post in an hour: each one can notify up to 500 people. */
export const QUESTION_ANSWER_RATE_LIMIT: RateLimit = {
  limit: 30,
  windowSeconds: 3600,
};
/** Verifications and removals of one a person may make in an hour. */
export const QUESTION_VERIFY_RATE_LIMIT: RateLimit = {
  limit: 20,
  windowSeconds: 3600,
};
/**
 * Tokens a signed-in person's browser reads may take in a minute: a page
 * read takes one whatever its datasets, four a second, a click every half
 * second with the next page's prefetch; a goals read takes one a batch.
 * Each read is still bounded by its own query caps, and every query in it
 * is decided and audited. Its own bucket, so navigating never spends the
 * query limit that a person's ad hoc queries, search and alerts draw on.
 */
export const BROWSER_READ_RATE_LIMIT: RateLimit = {
  limit: 240,
  windowSeconds: 60,
};
/**
 * Questions a signed-in person's own browser may ask through `POST
 * /api/v1/query` in a minute: what the scripts of pages and reports ask. As many
 * as its page reads (BROWSER_READ_RATE_LIMIT): a page whose script asks 20
 * questions, opened every 5 seconds. Counted under a name of its own in the
 * ordinary bucket (pageQuestioner in query.ts), for all the person's sessions
 * together, so these questions never spend the limit that the person's own
 * tokens, search and alerts draw on. What follows a question still does: an
 * answer over 1,000 rows is read on in pages (reports/host.ts), and each later
 * page, like the CSV of a stored result, draws on QUERY_RATE_LIMIT. So does
 * every other caller's question.
 */
export const PAGE_QUESTION_RATE_LIMIT: RateLimit = {
  limit: 240,
  windowSeconds: 60,
};
export const pageQuestionLimiter = (pool: Pool) =>
  createRateLimiter(pool, PAGE_QUESTION_RATE_LIMIT);
/**
 * A read ahead of a click is refused, and not counted, once this many of the
 * window's browser tokens are taken, so the pages a person opens always have
 * the rest.
 */
export const PREFETCH_BELOW = 120;
/**
 * Tokens a person's apps may ask for in a minute, all of them together
 * (services/apps.ts). An app asks for one each time it calls its backend, so
 * the default is two a second. The operator sets it with
 * MB_APP_TOKENS_PER_MINUTE.
 */
export const APP_TOKEN_LIMIT = { default: 120, min: 10, max: 1200 } as const;
/**
 * Tokens all guests of an open demo may ask for in a minute, together
 * (services/apps.ts). One who opens an app and writes an order asks for about ten.
 * The operator sets it with MB_APP_GUEST_TOKENS_PER_MINUTE.
 */
export const APP_GUEST_TOKEN_LIMIT = {
  default: 600,
  min: 60,
  max: 6000,
} as const;
/**
 * Record reads a person's own browser may make in a minute (services/records.ts,
 * createRecordAdmission): the screens' notes and tables and what the apps in
 * front of the person read with mb.records, all together. A page reads once for
 * each chart that shows notes, so the default is ten a second. The operator
 * sets it with MB_RECORD_READS_PER_MINUTE.
 */
export const RECORD_READ_LIMIT = { default: 600, min: 60, max: 6000 } as const;
/**
 * Reads one app may make for one person in a minute (services/app-reads.ts).
 * A screen asks once for each read it shows. Every query of a read counts
 * against the person's query rate besides. The operator sets it with
 * MB_APP_READS_PER_MINUTE.
 */
export const APP_READ_LIMIT = { default: 30, min: 1, max: 600 } as const;
/**
 * Declared reads one app's server may send in a minute, for all its people
 * together, whether it signs in with a key or a key pair (services/app-reads.ts).
 * Each person's own count (APP_READ_LIMIT) is taken first, so one person's loop
 * stops there. The operator sets it with MB_APP_SERVER_READS_PER_MINUTE.
 */
export const APP_SERVER_READ_LIMIT = {
  default: 1200,
  min: 120,
  max: 12000,
} as const;
/**
 * The most tools of a project's own in the list of one connection. Clients take only so
 * many, and choose worse among more. The operator sets it with MB_ASSISTANT_TOOLS.
 */
export const ASSISTANT_TOOL_LIMIT = { default: 40, min: 1, max: 200 } as const;
/**
 * What assistants may ask of one person at once, all of theirs together. The operator
 * sets it with MB_ASSISTANT_REQUESTS.
 */
export const ASSISTANT_REQUEST_LIMIT = {
  default: 20,
  min: 1,
  max: 200,
} as const;
/** How often one reader may read or answer requests in a minute. A page and `mb` both ask again and again. */
const ASSISTANT_REQUEST_CALLS = { limit: 120, windowSeconds: 60 } as const;
export const assistantRequestLimiter = (pool: Pool) =>
  createRateLimiter(pool, ASSISTANT_REQUEST_CALLS);
/** Keys one read may name. The operator sets it with MB_APP_READ_KEYS. */
export const APP_READ_KEY_LIMIT = { default: 200, min: 1, max: 1000 } as const;
/**
 * Rows one read answers; a longer table comes cut, with complete false. The
 * most is one page of a query. The operator sets it with MB_APP_READ_ROWS.
 */
export const APP_READ_ROW_LIMIT = {
  default: 1000,
  min: 1,
  max: 1000,
} as const;
/**
 * Pieces of work one app may have open (services/app-work.ts). Each stands in the
 * list of everyone it is for. The operator sets it with MB_APP_OPEN_WORK.
 */
export const APP_OPEN_WORK_LIMIT = {
  default: 10_000,
  min: 1,
  max: 100_000,
} as const;
/**
 * Pieces of work one app's server may set or end in a minute, refused calls
 * included: at the default a first fill of 10,000 takes 17 minutes. The operator
 * sets it with MB_APP_WORK_PER_MINUTE.
 */
export const APP_WORK_LIMIT = { default: 600, min: 60, max: 6000 } as const;
/**
 * Messages by email and Slack one person may get from one app in a UTC day: one for each
 * piece of work, whatever the channels. Counted by the database (app_work_tell), so ending
 * a piece and setting it again starts no new count. The operator sets it with
 * MB_APP_MESSAGES_PER_DAY.
 */
export const APP_MESSAGE_LIMIT = { default: 20, min: 1, max: 200 } as const;
/**
 * The same messages to everyone one app tells, together: the sender takes them one at a
 * time, in one queue with digests and question events. The operator sets it with
 * MB_APP_MESSAGES_PER_DAY_TOTAL.
 */
export const APP_MESSAGE_TOTAL_LIMIT = {
  default: 2000,
  min: 1,
  max: 20_000,
} as const;
/** Reads of an app's people its server may make in a minute: an answer is kept for one. */
export const APP_PEOPLE_RATE_LIMIT: RateLimit = {
  limit: 60,
  windowSeconds: 60,
};
/** Visits a person may record in a minute: every resource page they open. */
export const RECENT_VISIT_RATE_LIMIT: RateLimit = {
  limit: 120,
  windowSeconds: 60,
};
/**
 * How many times the query limit a browser session's alert previews may read
 * in the same window, apart from the query bucket, so the Alert rules screen
 * never starves a person's ad hoc queries, search and alerts. Only a browser
 * session draws on it (readsInBrowser in query.ts); every other caller's
 * preview reserves from its own query bucket. A preview reads one query a
 * period, two for a change rule, up to PREVIEW_PERIODS.max (12): at most 24.
 * The screen previews every listed rule over 12 periods and the draft being
 * edited over 6, so the default 8, 480 a minute on the default 60, holds about
 * 15 change rules (360) and ten draft previews (120). The operator sets it
 * with MB_ALERT_PREVIEW_QUERY_MULTIPLE, 1 to 16, and it follows the query
 * limit the api was built with, so lowering that lowers it. A preview
 * reserves its whole cost before it reads (openReservedRead in query.ts): it
 * is refused whole, spending nothing, or runs to the end.
 */
export const ALERT_PREVIEW_MULTIPLE = { default: 8, min: 1, max: 16 } as const;

/** A browser session's alert preview allowance for a query limit. */
export const alertPreviewLimit = (
  query: RateLimit,
  multiple: number = ALERT_PREVIEW_MULTIPLE.default,
): RateLimit => {
  if (
    !Number.isInteger(multiple) ||
    multiple < ALERT_PREVIEW_MULTIPLE.min ||
    multiple > ALERT_PREVIEW_MULTIPLE.max
  )
    throw new Error(
      `the alert preview multiple must be an integer from ${String(ALERT_PREVIEW_MULTIPLE.min)} to ${String(ALERT_PREVIEW_MULTIPLE.max)}`,
    );
  return { limit: query.limit * multiple, windowSeconds: query.windowSeconds };
};
/** The allowance on the default query limit and multiple: 480 a minute. */
export const ALERT_PREVIEW_RATE_LIMIT: RateLimit =
  alertPreviewLimit(QUERY_RATE_LIMIT);
export type RateBucket =
  | "query"
  | "alert_preview"
  | "ops_request"
  | "chain_start"
  | "action"
  | "question"
  | "question_answer"
  | "question_verify"
  | "recent_visit"
  | "browser_read";

/**
 * Whether a take is the answer warm-up's own query (answer-warm-up.ts): a
 * service account under the prefix the service account schema refuses to
 * any declared account, so only the core reads as one. Its reads are paced by
 * the background admission lane, behind every reader, and bounded by pages
 * times shapes per pass; Cerbos still decides each and audit_event records
 * it. A query-rate count would only space them out (docs/decisions/semantic.md,
 * "Answers warmed before readers ask").
 */
const warmQuery = (principal: Principal, bucket: RateBucket) =>
  bucket === "query" &&
  principal.kind === "service_account" &&
  principal.id.startsWith(WARM_ACCOUNT_PREFIX);

export type Taken =
  { allowed: true } | { allowed: false; retryAfter: number; first?: boolean };

export interface RateLimiter {
  /**
   * Only dataset queries opt into the preview allowance; search shares the
   * counter. A `prefetch` is counted only while PREFETCH_BELOW holds.
   */
  take(
    principal: Principal,
    bucketOrFirstRefusal?: RateBucket | boolean,
    purpose?: "dataset_query" | "prefetch",
  ): Promise<Taken>;
  /**
   * Takes `cost` tokens at once when all of them fit the principal's window,
   * and none otherwise: a read that knows its whole cost is refused before it
   * starts, never partway. Absent on a stand-in limiter.
   */
  reserve?(
    principal: Principal,
    bucket: RateBucket,
    cost: number,
  ): Promise<Taken>;
  /**
   * Says whether one more take would fit the principal's window, and counts
   * nothing: the check a caller makes before the work the count protects.
   */
  peek(
    principal: Principal,
    bucket?: RateBucket,
    purpose?: "dataset_query",
  ): Promise<Taken>;
}

// The window comes from the database's clock, not the instance's, so every
// instance puts the same moment in the same window.
const COUNT = `with window_of as (
    select to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int) as start
  )
  insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
  select $1, $2, start, $5::int, $4 from window_of
  on conflict (bucket, principal_kind, principal_id, window_start)
  do update set count = query_rate.count + $5::int
  returning count, ceil(extract(epoch from
    (window_start + make_interval(secs => $3::int) - now())))::int as retry_after`;

// One statement, so two prefetches at once cannot both take the last place.
const COUNT_PREFETCH = `with window_of as (
    select to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int) as start
  )
  insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
  select $1, $2, start, 1, $4 from window_of
  on conflict (bucket, principal_kind, principal_id, window_start)
  do update set count = query_rate.count + 1 where query_rate.count < $5::int
  returning count`;

// One statement, so two reservations at once cannot both take the last places;
// a reservation that does not fit counts nothing.
const RESERVE = `with window_of as (
    select to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int) as start
  )
  insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
  select $1, $2, start, $5::int, $4 from window_of where $5::int <= $6::int
  on conflict (bucket, principal_kind, principal_id, window_start)
  do update set count = query_rate.count + $5::int
    where query_rate.count + $5::int <= $6::int
  returning count`;

const PEEK = `with window_of as (
    select to_timestamp(floor(extract(epoch from now()) / $3::int) * $3::int) as start
  )
  select coalesce((select count from query_rate, window_of
      where principal_kind = $1 and principal_id = $2 and bucket = $4
        and window_start = window_of.start), 0) as count,
    ceil(extract(epoch from
      ((select start from window_of) + make_interval(secs => $3::int) - now())))::int as retry_after`;

const SWEEP =
  "delete from query_rate where window_start < now() - interval '1 day'";
/** How often an instance sweeps old windows, at most. */
export const RATE_SWEEP_EVERY_MS = 60_000;

/** Counts in query_rate through the api's own pool, so no instance holds a counter. */
export function createRateLimiter(
  pool: Pool,
  configured: RateLimit = QUERY_RATE_LIMIT,
  options: {
    /** Hears a sweep that failed; the takes it followed are counted already. */
    onSweepError?: (error: unknown) => void;
    /**
     * Lets the answer warm-up's own queries through uncounted (warmQuery):
     * only the api's one query limiter turns it on.
     */
    warmUncounted?: boolean;
    /** MB_ALERT_PREVIEW_QUERY_MULTIPLE: the preview allowance in query limits. */
    alertPreviewMultiple?: number;
    /**
     * Counts an anonymous caller also where the demo's own admission has let the
     * request in: that one counts by address and in memory.
     */
    countsAnonymous?: boolean;
  } = {},
): RateLimiter {
  /** Whether the demo's admission counted this caller already. */
  const admitted = (principal: Principal) =>
    principal.kind === "anonymous" &&
    options.countsAnonymous !== true &&
    hasAnonymousAdmission();
  const alertPreview = alertPreviewLimit(
    configured,
    options.alertPreviewMultiple,
  );
  const limitsFor = (
    principal: Principal,
    bucket: RateBucket,
    purpose?: "dataset_query",
  ): RateLimit => {
    if (bucket === "ops_request") return OPS_REQUEST_RATE_LIMIT;
    if (bucket === "chain_start") return CHAIN_START_RATE_LIMIT;
    if (bucket === "action") return ACTION_RATE_LIMIT;
    if (bucket === "question") return QUESTION_RATE_LIMIT;
    if (bucket === "question_answer") return QUESTION_ANSWER_RATE_LIMIT;
    if (bucket === "question_verify") return QUESTION_VERIFY_RATE_LIMIT;
    if (bucket === "recent_visit") return RECENT_VISIT_RATE_LIMIT;
    if (bucket === "browser_read") return BROWSER_READ_RATE_LIMIT;
    if (bucket === "alert_preview") return alertPreview;
    if (
      configured === QUERY_RATE_LIMIT &&
      purpose === "dataset_query" &&
      principal.kind === "service_account" &&
      principal.id === "report_preview" &&
      principal.roles.length === 1 &&
      principal.connection?.kind === "key_pair"
    )
      return REPORT_PREVIEW_RATE_LIMIT;
    return configured;
  };
  // Old windows go off the request: a take never waits for the sweep, an
  // instance runs one at a time and at most once a minute, and one that fails
  // is reported and tried again by a take after the next minute turns.
  // Counting is the upsert alone, so a sweep changes no count of the current
  // window. It runs outside the request, so no reader's timing carries it.
  let sweptAt = Number.NEGATIVE_INFINITY;
  let sweeping = false;
  const sweep = () => {
    const now = Date.now();
    if (sweeping || now - sweptAt < RATE_SWEEP_EVERY_MS) return;
    sweeping = true;
    sweptAt = now;
    untimed(() => pool.query(SWEEP)).then(
      () => {
        sweeping = false;
      },
      (error: unknown) => {
        sweeping = false;
        options.onSweepError?.(error);
      },
    );
  };
  // Takes of one counter that wait while its upsert is in flight go in the
  // next upsert together, which adds them all at once; each take still gets
  // its own place in the window's count, so each is allowed or refused
  // exactly as it would be alone, one after the other. A lone take is
  // counted at once, with no timer. A take that waits behind a statement in
  // flight would have waited on that statement's row lock anyway; if that
  // statement fails, the take is refused with it, never sent after it.
  type Waiting = {
    resolve: (count: { count: number; retry_after: number }) => void;
    reject: (error: unknown) => void;
  };
  const counters = new Map<string, { waiting: Waiting[] }>();
  const count = (
    principal: Principal,
    windowSeconds: number,
    bucket: RateBucket,
  ): Promise<{ count: number; retry_after: number }> => {
    const key = JSON.stringify([
      bucket,
      principal.kind,
      principal.id,
      windowSeconds,
    ]);
    const { promise, resolve, reject } = Promise.withResolvers<{
      count: number;
      retry_after: number;
    }>();
    const running = counters.get(key);
    if (running) {
      running.waiting.push({ resolve, reject });
      return promise;
    }
    const counter = { waiting: [{ resolve, reject }] };
    counters.set(key, counter);
    queueMicrotask(() => {
      void (async () => {
        while (counter.waiting.length > 0) {
          const group = counter.waiting.splice(0);
          try {
            const { rows } = await pool.query<{
              count: number;
              retry_after: number;
            }>(COUNT, [
              principal.kind,
              principal.id,
              windowSeconds,
              bucket,
              group.length,
            ]);
            const [row] = rows;
            if (row === undefined)
              throw new Error("the rate limit counted nothing");
            // The group's takes in the order they asked: the first holds
            // the count before the group's, plus one.
            group.forEach((take, at) => {
              take.resolve({
                count: row.count - group.length + 1 + at,
                retry_after: row.retry_after,
              });
            });
          } catch (error) {
            // The takes that waited behind a failed count are refused with
            // it, so none waits longer than one statement's deadline.
            for (const take of [...group, ...counter.waiting.splice(0)])
              take.reject(error);
          }
        }
        counters.delete(key);
      })();
    });
    return promise;
  };
  return {
    async reserve(principal, bucket, cost) {
      if (!Number.isSafeInteger(cost) || cost < 1)
        throw new Error("a reservation takes a whole number of tokens");
      if (admitted(principal)) return { allowed: true };
      const limits = limitsFor(principal, bucket);
      const { rows } = await pool.query<{ count: number }>(RESERVE, [
        principal.kind,
        principal.id,
        limits.windowSeconds,
        bucket,
        cost,
        limits.limit,
      ]);
      const [row] = rows;
      if (row !== undefined) {
        // A principal's first reservation of a window is when old windows go.
        if (row.count === cost) sweep();
        return { allowed: true };
      }
      const peeked = await pool.query<{ retry_after: number }>(PEEK, [
        principal.kind,
        principal.id,
        limits.windowSeconds,
        bucket,
      ]);
      return {
        allowed: false,
        retryAfter: Math.max(
          1,
          peeked.rows[0]?.retry_after ?? limits.windowSeconds,
        ),
      };
    },
    async peek(principal, bucket = "query", purpose) {
      if (admitted(principal)) return { allowed: true };
      if (options.warmUncounted === true && warmQuery(principal, bucket))
        return { allowed: true };
      const limits = limitsFor(principal, bucket, purpose);
      const { rows } = await pool.query<{ count: number; retry_after: number }>(
        PEEK,
        [principal.kind, principal.id, limits.windowSeconds, bucket],
      );
      const [row] = rows;
      if (row === undefined) throw new Error("the rate limit read nothing");
      return row.count < limits.limit
        ? { allowed: true }
        : { allowed: false, retryAfter: Math.max(1, row.retry_after) };
    },
    async take(
      principal,
      bucketOrFirstRefusal: RateBucket | boolean = "query",
      purpose?: "dataset_query" | "prefetch",
    ) {
      if (admitted(principal)) return { allowed: true };
      const bucket =
        typeof bucketOrFirstRefusal === "string"
          ? bucketOrFirstRefusal
          : "query";
      // Both audit a window's first refusal and no later one.
      const reportFirstRefusal =
        bucketOrFirstRefusal === true ||
        bucket === "chain_start" ||
        bucket === "action";
      if (options.warmUncounted === true && warmQuery(principal, bucket))
        return { allowed: true };
      if (purpose === "prefetch") {
        const { windowSeconds } = limitsFor(principal, bucket);
        const { rows } = await pool.query(COUNT_PREFETCH, [
          principal.kind,
          principal.id,
          windowSeconds,
          bucket,
          PREFETCH_BELOW,
        ]);
        return rows.length === 1
          ? { allowed: true }
          : { allowed: false, retryAfter: windowSeconds };
      }
      const limits = limitsFor(principal, bucket, purpose);
      const row = await count(principal, limits.windowSeconds, bucket);
      // A principal's first query of a window is when old windows go.
      if (row.count === 1) sweep();
      return row.count <= limits.limit
        ? { allowed: true }
        : {
            allowed: false,
            retryAfter: Math.max(1, row.retry_after),
            ...(reportFirstRefusal
              ? { first: row.count === limits.limit + 1 }
              : {}),
          };
    },
  };
}
