import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type {
  chainStartBody,
  chainStarted,
  chainStatus,
} from "../ops/components.js";
import type { Queryable } from "./freshness.js";
import { RUNNER_GONE } from "./models-state.js";
import { delegatedTo } from "./ops-action.js";
import type { OpsAction, OpsContext } from "./ops-contracts.js";
import { opsTransaction } from "./ops-transaction.js";
import { notFound, ServiceError, unavailable } from "./query.js";
import { plannedIn, type Schedule } from "./source-period.js";

/*
 * Starting a chain from the API (docs/specs/2026-12-18-run-now.md). The
 * database's request_chain is the authority: what is read here first only
 * makes a refusal say what to do.
 */

type ChainStatus = z.infer<typeof chainStatus>;
type Confirmed = NonNullable<z.infer<typeof chainStartBody>["confirm"]>;
export type OpsChain = {
  status(context: OpsContext, id?: string): Promise<ChainStatus>;
  start(
    context: OpsContext,
    confirmed: Confirmed,
  ): Promise<z.infer<typeof chainStarted>>;
};

/** Until three chains have passed, a run is taken to last this long. */
const UNMEASURED_SECONDS = 3600;
/** The furthest ahead a planned run is looked for, whatever the runs say they took. */
const LONGEST_SECONDS = 86_400;

/** A chain started on the host has a run and no request, and goes by its run's id. */
const RUNS = `select coalesce(a.id,h.id) as id, coalesce(a.requested_at,h.started_at) as requested_at, h.id as run_id
    from run h left join job_request a on a.job='chain' and a.run_id=h.id where h.job='chain'`;
const WAITING = `select id, requested_at, run_id from job_request
    where job='chain' and completed_at is null`;

/**
 * The chain that is going, or else the last one that ran. Whether a run is going
 * is RUNNER_GONE's to say, as on Data sources, where `stopped` reads as failed.
 * Several can be open at once: one works while others wait for its lock, and one
 * whose runner died keeps its row until it is closed. Those with a live runner
 * come first, the one asked for first of them, then one that waits for a worker.
 */
const oneOf = (...found: string[]) => `select * from (
    select distinct q.id, q.requested_at, r.started_at, r.finished_at,
      case when r.id is null then 'requested' when ${RUNNER_GONE} then 'stopped' else r.status end as state
    from (${found.map((each) => `(${each})`).join(" union all ")}) q
    left join run r on r.id=q.run_id) chain
  order by array_position(array['running','requested','stopped'],state),
    case when state in ('running','requested','stopped') then requested_at end,
    started_at desc
  limit 1`;
const NEWEST = oneOf(
  WAITING,
  `${RUNS} and h.status='running'`,
  `${RUNS} order by h.started_at desc limit 1`,
);
const BY_ID = oneOf(
  `select id, requested_at, run_id from job_request
    where id=$1 and job='chain' and (run_id is not null or completed_at is null)`,
  `${RUNS} and h.id=$1 and a.id is null`,
);
const OPEN: readonly string[] = ["running", "requested", "stopped"];

// Only a whole chain says how long one takes. One run on the host can build a part
// (`mbr run chain --args`), and has no request that says so.
// `nulls last` is how run_step_served_idx is ordered; without it Postgres reads every run.
const FACTS = `with served as (
    select s.kind, s.detail->>'run_id' as run_id, s.started_at
      from run_step s join run r on r.id=s.run_id
     where r.trigger<>'bench' and s.status='passed' and s.kind in ('publish','rollback')
     order by s.started_at desc nulls last, s.id desc nulls last limit 1)
  select
  (exists(select from job_request where job='rollback' and completed_at is null)
    or exists(select from run where job='rollback' and status='running')) as rollback_pending,
  coalesce(
    (select i.run_id::text from publish_intent i join run w on w.id=i.requested_by
      where w.job='rollback' and i.requested_at>coalesce((select started_at from served),'-infinity')
      order by i.requested_at desc limit 1),
    (select coalesce(run_id,'') from served where kind='rollback')) as rollback_run,
  (select manual_runs from chain_limit) as allowed,
  (select setting from chain_limit) as setting,
  (select count(*)::int from job_request where job='chain' and trigger='manual'
     and requested_at>=date_trunc('day',now(),'UTC'))
    +(select count(*)::int from run h where job='chain' and trigger='manual'
     and started_at>=date_trunc('day',now(),'UTC')
     and not exists (select 1 from job_request a where a.job='chain' and a.run_id=h.id)) as used,
  (select case when count(*)>=3 then least(round(percentile_cont(0.5) within group (order by seconds)),2147483647)::int end
     from (select extract(epoch from finished_at-started_at) as seconds from run h
            where job='chain' and status='passed' and trigger<>'bench' and finished_at is not null
              and exists(select from job_request a where a.job='chain' and a.run_id=h.id and a.args='{}')
            order by started_at desc limit 10) passed) as usual_seconds,
  (select attrs->'refresh_schedules' from catalog_node
    where kind='source' and attrs ? 'refresh_schedules' and id not like 'template:%'
    order by id limit 1) as schedules,
  (select count(*)::int from personal_alert_rule where enabled)
    +(select count(*)::int from team_alert_rule where enabled) as alert_rules`;

type Row = {
  rollback_pending: boolean;
  rollback_run: string | null;
  allowed: number | null;
  setting: "manual_runs_per_day" | "max_chain_runs_per_day" | null;
  used: number;
  usual_seconds: number | null;
  schedules: Schedule[] | null;
  alert_rules: number;
};
type Request = NonNullable<ChainStatus["request"]>;
type Facts = Row & {
  start: Omit<ChainStatus["start"], "blocked">;
  /** The chain that is pending or running, or else the last one. */
  newest: Request | null;
  /** The chain that is pending or running. */
  open: Request | null;
};

/**
 * Who asked for a run: the person in the audit's allowed decision, never the
 * request's own `requested_by`, which the jobs lane and the host's `mbr --by`
 * write as they like. The decision is written just before the request, so the
 * read of the audit is bounded. Only for a caller who holds admin/read_access
 * (mayReadNames).
 */
const DECIDED = `join lateral (
    select e.principal_id from audit_event e
     where e.at between q.requested_at-interval '1 minute' and q.requested_at+interval '1 minute'
       and e.resource_kind='ops' and e.resource_id=q.id::text and e.action='request'
       and e.reason='chain' and e.decision='allow' and e.status='decided'
       and e.principal_kind='person'
     order by e.at limit 1) decided on true
   join "user" u on u.id=decided.principal_id`;

/** Whether the caller may read who started a run: a person, in their own client. */
async function mayReadNames(
  authorizer: Authorizer,
  principal: Principal,
): Promise<boolean> {
  if (
    principal.kind !== "person" ||
    principal.impersonation ||
    delegatedTo(principal) !== null
  )
    return false;
  const [allowed] = await authorizer.authorize(principal, "read_access", [
    { kind: "admin", id: "access", attr: {} },
  ]);
  return allowed === true;
}

/** Whether to offer the caller the button; the start itself decides again. */
export async function canStartRun(
  authorizer: Authorizer,
  principal: Principal,
  db: Queryable,
): Promise<boolean> {
  if (
    principal.kind !== "person" ||
    principal.impersonation ||
    delegatedTo(principal) !== null
  )
    return false;
  // The project turned it off.
  if ((await db.query("select from chain_limit where manual_runs=0")).rowCount)
    return false;
  const ops = [{ kind: "ops" as const, id: "chain", attr: {} }];
  const [[run], [read]] = await Promise.all([
    authorizer.authorize(principal, "run", ops),
    authorizer.authorize(principal, "read", ops),
  ]);
  return run === true && read === true;
}

const refuse = (
  code:
    | "ops_busy"
    | "rollback_pending"
    | "confirmation_required"
    | "chain_limit"
    | "chain_limit_unset",
  message: string,
  detail: {
    field: string;
    value?: string | number | null;
    rule: string;
    suggestion: string;
  },
) =>
  new ServiceError(409, code, message, undefined, {
    ...detail,
    value: detail.value ?? undefined,
  });

const busy = (open: Request | null, name?: string) =>
  refuse(
    "ops_busy",
    open === null
      ? "Another run was started at the same moment."
      : open.state === "stopped"
        ? "The last run stopped before it finished, and it is being closed."
        : `A run ${open.state === "requested" ? "is waiting to start" : "is in progress"}, asked for at ${open.requested_at}${name === undefined ? "" : ` by ${name}`}.`,
    {
      field: "request_id",
      value: open?.id ?? null,
      rule: "One run is pending or running at a time, and none waits behind it.",
      suggestion:
        open?.state === "stopped"
          ? "Start again in a minute or two."
          : "Follow the run in progress, and start another only if the data still needs it.",
    },
  );
const rollbackPending = () =>
  refuse("rollback_pending", "A rollback is pending or running.", {
    field: "rollback",
    rule: "A run started now would publish the build the rollback replaces.",
    suggestion: "Wait for the rollback to finish, then decide again.",
  });
const unconfirmed = ({ start }: Facts, confirmed: Confirmed) => {
  const now = {
    ...(start.replaces !== null && { replaces: start.replaces }),
    ...(start.rollback_run !== null && { rollback_run: start.rollback_run }),
  };
  const rollback = (confirmed.rollback_run ?? null) !== start.rollback_run;
  return refuse(
    "confirmation_required",
    [
      ...(start.replaces === null
        ? []
        : [
            `The run planned for ${start.replaces} will not start: this run takes its place.`,
          ]),
      ...(start.rollback_run === null
        ? []
        : [
            `A rollback to run ${start.rollback_run} is served: this run publishes over it.`,
          ]),
      ...(Object.keys(now).length === 0
        ? ["What was confirmed no longer applies."]
        : []),
    ].join(" "),
    {
      field: rollback ? "confirm.rollback_run" : "confirm.replaces",
      value: rollback ? start.rollback_run : start.replaces,
      rule: "A confirmation names exactly what it agrees to, as it is now.",
      suggestion: `Decide again, then send ${JSON.stringify(Object.keys(now).length ? { confirm: now } : {})}.`,
    },
  );
};
const limitUnset = () =>
  refuse("chain_limit_unset", "The day's limit on runs is not known yet.", {
    field: "chain_limit",
    rule: "The build worker writes the limit when it starts.",
    suggestion:
      "Check that the build worker is running and on the current release.",
  });
const limitReached = ({ allowed, setting, used }: Facts) => {
  const raise =
    setting === "max_chain_runs_per_day"
      ? "warehouse.settings.max_chain_runs_per_day"
      : "manual_runs_per_day";
  // Past what the warehouse leaves free, the project's own limit holds.
  const both =
    setting === "max_chain_runs_per_day" && allowed
      ? `, and manual_runs_per_day where it is ${String(allowed)} or less,`
      : "";
  return refuse(
    "chain_limit",
    allowed === 0
      ? "No run can be started by hand here."
      : `The ${String(allowed ?? 0)} runs people may start in a day are used up.`,
    {
      field: raise,
      value: allowed,
      rule: `At most ${String(allowed ?? 0)} runs by hand in one UTC day, by everyone together; ${String(used)} so far.`,
      suggestion:
        allowed === 0
          ? `Raise ${raise}${both} in stack.yml through a pull request.`
          : `Wait until 00:00 UTC, or raise ${raise}${both} in stack.yml through a pull request.`,
    },
  );
};
/** request_chain's refusals, and the index that holds one open chain. */
const CONSTRAINTS = new Map<unknown, ServiceError["code"]>([
  ["job_request_pending_chain_uidx", "ops_busy"],
  ["request_chain_running", "ops_busy"],
  ["request_chain_rollback_pending", "rollback_pending"],
  ["request_chain_rollback_unconfirmed", "confirmation_required"],
  ["request_chain_limit_unset", "chain_limit_unset"],
  ["request_chain_limit_reached", "chain_limit"],
]);

export function createOpsChain({
  pool,
  readPool,
  act,
  authorizer,
  declared,
  now = Date.now,
}: {
  pool: Pool;
  readPool: Pool;
  act: OpsAction;
  authorizer: Authorizer;
  /** What every publish sets off that the project declares in git. */
  declared: { alertRules: number; syncs: number };
  now?: () => number;
}): OpsChain {
  const transaction = opsTransaction(pool, readPool);
  const newest = async (
    db: Queryable,
    id?: string,
  ): Promise<Request | null> => {
    const { rows } = await db.query<{
      id: string;
      state: Request["state"];
      requested_at: Date;
      started_at: Date | null;
      finished_at: Date | null;
    }>(id === undefined ? NEWEST : BY_ID, id === undefined ? [] : [id]);
    const [row] = rows;
    return row === undefined
      ? null
      : {
          id: row.id,
          state: row.state,
          requested_at: row.requested_at.toISOString(),
          started_at: row.started_at?.toISOString() ?? null,
          finished_at: row.finished_at?.toISOString() ?? null,
        };
  };
  const readFacts = async (db: Queryable): Promise<Facts> => {
    const request = await newest(db);
    const [row] = (await db.query<Row>(FACTS)).rows;
    if (row === undefined) throw new Error("the facts of a start were empty");
    // The jobs lane wrote it, and people are told to repeat it in a command.
    if (
      row.rollback_run !== null &&
      !z.uuid().safeParse(row.rollback_run).success
    )
      throw unavailable(new Error("the served rollback names no run"));
    const usual = Math.min(
      row.usual_seconds ?? UNMEASURED_SECONDS,
      LONGEST_SECONDS,
    );
    const at = now();
    const planned = (row.schedules ?? [])
      .filter((schedule) => schedule.job === "chain" && !schedule.example)
      .flatMap((schedule) => plannedIn(schedule, at, at + usual * 1000));
    return {
      ...row,
      newest: request,
      open: request !== null && OPEN.includes(request.state) ? request : null,
      start: {
        replaces: planned.length
          ? new Date(Math.min(...planned)).toISOString()
          : null,
        rollback_run: row.rollback_run,
        usual_seconds: row.usual_seconds,
        alert_rules: declared.alertRules + row.alert_rules,
        syncs: declared.syncs,
      },
    };
  };
  const facts = () => transaction(true, readFacts);
  const refused = async (
    code: ServiceError["code"] | undefined,
    found: Facts,
    confirmed: Confirmed,
    principal?: Principal,
  ): Promise<ServiceError | undefined> => {
    switch (code) {
      case "ops_busy": {
        const { open } = found;
        if (
          open === null ||
          principal === undefined ||
          !(await mayReadNames(authorizer, principal))
        )
          return busy(open);
        const { rows } = await readPool.query<{ name: string }>(
          `select u.name from job_request q ${DECIDED} where q.id=$1`,
          [open.id],
        );
        return busy(open, rows[0]?.name);
      }
      case "rollback_pending":
        return rollbackPending();
      case "confirmation_required":
        return unconfirmed(found, confirmed);
      case "chain_limit_unset":
        return limitUnset();
      case "chain_limit":
        return limitReached(found);
      default:
        return undefined;
    }
  };
  /** What no confirmation gets past. */
  const barred = (found: Facts) => {
    if (found.open !== null) return "ops_busy";
    if (found.rollback_pending) return "rollback_pending";
    if (found.allowed === null) return "chain_limit_unset";
    if (found.used >= found.allowed) return "chain_limit";
    return undefined;
  };
  const startNow = async (found: Facts): Promise<ChainStatus["start"]> => {
    const code = barred(found);
    const refusal = await refused(code, found, {});
    return {
      ...found.start,
      blocked:
        code && refusal
          ? {
              error: code,
              message: refusal.message,
              suggestion: refusal.suggestion ?? "",
            }
          : null,
    };
  };
  const blocked = (found: Facts, confirmed: Confirmed) => {
    const code = barred(found);
    if (code !== undefined) return code;
    const { replaces, rollback_run } = found.start;
    return (confirmed.replaces ?? null) === replaces &&
      (confirmed.rollback_run ?? null) === rollback_run
      ? undefined
      : "confirmation_required";
  };
  return {
    status: (context, id) =>
      act(
        context,
        "read",
        id ?? "chain",
        () =>
          transaction(true, async (db) => {
            const found = await readFacts(db);
            if (id === undefined)
              return { request: found.newest, start: await startNow(found) };
            const named = await newest(db, id);
            if (named === null) throw notFound("ops_not_found");
            return { request: named, start: await startNow(found) };
          }),
        { job: "chain", load: () => Promise.resolve(undefined) },
      ),
    async start(context, sent) {
      // As the facts write them, so they compare and the audit reads the same.
      const confirmed: Confirmed = {
        ...(sent.replaces !== undefined && {
          replaces: new Date(sent.replaces).toISOString(),
        }),
        ...(sent.rollback_run !== undefined && {
          rollback_run: sent.rollback_run.toLowerCase(),
        }),
      };
      // Made first, so the audit and the request hold the same id whatever is lost.
      const id = randomUUID();
      const commit = { attempted: false };
      try {
        return await act(
          context,
          "run",
          id,
          async () => {
            const { principal } = context;
            const found = await facts();
            const refusal = await refused(
              blocked(found, confirmed),
              found,
              confirmed,
              principal,
            );
            if (refusal) throw refusal;
            try {
              await transaction(
                false,
                (db) =>
                  db.query("select request_chain($1,$2,$3)", [
                    id,
                    principal.id,
                    confirmed.rollback_run ?? null,
                  ]),
                () => {
                  commit.attempted = true;
                },
              );
            } catch (error) {
              // Something changed since the facts were read.
              const code =
                !commit.attempted &&
                error instanceof Error &&
                "constraint" in error
                  ? CONSTRAINTS.get(error.constraint)
                  : undefined;
              throw code === undefined
                ? error
                : ((await refused(code, await facts(), confirmed, principal)) ??
                    error);
            }
            return {
              request_id: id,
              replaces: found.start.replaces,
              alert_rules: found.start.alert_rules,
              syncs: found.start.syncs,
            };
          },
          {
            job: "chain",
            bucket: "chain_start",
            ...(Object.keys(confirmed).length > 0 && { confirmed }),
          },
        );
      } catch (error) {
        if (commit.attempted)
          throw new ServiceError(
            503,
            "ops_write_uncertain",
            "The run may have been asked for: its commit or its audit was not acknowledged.",
            undefined,
            {
              field: "request_id",
              value: id,
              rule: "An uncertain start is never sent again by itself.",
              suggestion: `Check the timeline, or read mb ops refresh-status --id ${id}, before starting another.`,
            },
          );
        throw error;
      }
    },
  };
}
