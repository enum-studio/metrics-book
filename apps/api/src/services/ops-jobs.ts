import { clearerThan } from "./clear-evidence.js";
import { publishedRowPolicies } from "./row-scope.js";
import { randomUUID } from "node:crypto";
import pg, { type Pool, type PoolClient } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { opsJobBodies, opsReport } from "../ops/components.js";
import { servedRun } from "./freshness.js";
import { auditTarget } from "./ops-action.js";
import type {
  OpsAction,
  OpsContext,
  OpsJob,
  OpsReport,
  OpsRequest,
} from "./ops-contracts.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";

export type OpsJobs = {
  current(context: OpsContext): Promise<{ run_id: string | null }>;
  enqueue(
    context: OpsContext,
    job: OpsJob,
    input: unknown,
  ): Promise<OpsRequest>;
  request(context: OpsContext, id: string): Promise<OpsRequest>;
};
const RESULT_KIND: Record<OpsJob, string> = {
  ops_explain: "plan",
  ops_disk: "storage",
  bench: "benchmark",
  rollback: "rollback",
  restore_test: "restore",
};
const READ_JOBS = ["ops_explain", "ops_disk"];
const JOBS = ["ops_explain", "ops_disk", "bench", "rollback", "restore_test"];
const invalid = () =>
  new ServiceError(
    400,
    "ops_invalid_input",
    "Use the closed body for a supported ops job.",
    undefined,
    {
      field: "body",
      value: "(invalid)",
      rule: "Only fixed ops jobs and their public fields are accepted.",
      suggestion:
        "Use target for explain, scale for bench, backup_id for restore_test, expected_run_id for rollback, or an empty object for disk.",
    },
  );
const failed = () =>
  new ServiceError(
    503,
    "ops_request_failed",
    "The completed request has no valid operational result.",
    undefined,
    {
      field: "result",
      rule: "A passed run requires exactly one valid ops/result step.",
      suggestion:
        "Inspect the runner and submit a new request after correcting the failure.",
    },
  );
const resultSchema = opsReport.extend({
  as_of: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value).toISOString()),
});
const TRACE = `select event.dataset from query_execution execution
  join audit_event event on event.request_id=execution.request_id
  where execution.request_id=$1 and execution.at > now()-interval '30 days'
    and execution.at <= now() and event.at > now()-interval '30 days'
    and event.action='query' and event.decision='allow' and event.status='ok'
    and event.resource_kind='dataset' and event.dataset=event.resource_id
  order by event.at desc,event.id desc limit 1`;
type Stored = {
  id: string;
  job: OpsJob;
  target: string | null;
  dataset: string | null;
  run_id: string | null;
  status: OpsRequest["status"] | null;
  git_sha: string | null;
  finished_at: Date | null;
  rollback_uncertain: boolean;
  rollback_refused: boolean;
  result_count: string;
  result: unknown;
};
const INSPECT = `select request.id,request.job,request.args->>'target' as target,
  request.args->>'dataset' as dataset,request.run_id,run.status,run.git_sha,run.finished_at,
  evidence.result_count,evidence.result,
  coalesce(run.job='rollback' and run.error in (
    'rollback_switch_uncertain: switch may have landed',
    'RollbackError: rollback_switch_uncertain: switch may have landed'
  ),false) as rollback_uncertain,
  coalesce(run.job='rollback' and run.error in (
    'RollbackError: rollback_run_changed',
    'RollbackError: export_unsealed_generation',
    'RollbackError: rollback_before_upgrade',
    'RollbackError: policy_tags.rollback_unrecorded'
  ),false) as rollback_refused
  from job_request request left join run on run.id=request.run_id and run.job=request.job
  left join lateral (
    select count(*)::text as result_count,jsonb_agg(body)->0 as result from (
      select case when status='passed' and octet_length(detail::text)<=1048576 then detail->'result' end as body
      from run_step where run_id=run.id and kind='ops' and name='result' order by id limit 2
    ) steps
  ) evidence on true where request.id=$1 and request.job=any($2::text[])`;

export function createOpsJobs({
  pool,
  readPool = pool,
  act,
  authorizer,
  catalog,
  gitSha,
}: {
  pool: Pool;
  readPool?: Pool;
  act: OpsAction;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  gitSha: string;
}): OpsJobs {
  const transaction = async <T>(
    readOnly: boolean,
    work: (db: PoolClient) => Promise<T>,
    beforeCommit?: () => void,
  ): Promise<T> => {
    const db = await (readOnly ? readPool : pool).connect();
    const state: { error?: Error } = {};
    // pg emits a dropped connection as a query rejection and a client event.
    const onError = (error: Error) => {
      state.error = error;
    };
    db.on("error", onError);
    let finished = false;
    try {
      await db.query(
        readOnly ? "begin read only isolation level repeatable read" : "begin",
      );
      await db.query("set local statement_timeout = '5s'");
      const result = await work(db);
      beforeCommit?.();
      await db.query("commit");
      finished = true;
      return result;
    } finally {
      try {
        if (!finished && !state.error) await db.query("rollback");
      } finally {
        db.release(!finished);
        db.off("error", onError);
      }
    }
  };
  const read = <T>(work: (db: PoolClient) => Promise<T>) =>
    transaction(true, work);
  const planDatasets = async (
    context: OpsContext,
    target: string,
    record: (
      dataset: string,
      allowed: boolean,
      status?: "unavailable",
    ) => Promise<void>,
  ) => {
    let datasets: string[];
    if (target.startsWith("query:")) {
      let trace: { dataset: string } | undefined;
      try {
        trace = (
          await read((db) =>
            db.query<{ dataset: string }>(TRACE, [target.slice(6)]),
          )
        ).rows[0];
      } catch (error) {
        if (error instanceof pg.DatabaseError && error.code === "22P02")
          throw notFound("ops_not_found");
        throw error;
      }
      datasets = trace ? [trace.dataset] : [];
    } else {
      const models = await read(async (db) => {
        const sync = (
          await db.query<{ id: string; git_sha: string }>(
            "select id,git_sha from catalog_sync where status='passed' order by started_at desc,id desc limit 1",
          )
        ).rows[0];
        if (sync?.git_sha !== gitSha)
          throw new ServiceError(
            409,
            "ops_stale_plan",
            "The catalog has not passed for this image.",
            undefined,
            {
              field: "catalog_sync",
              value: sync?.id ?? "missing",
              rule: "The latest passed catalog sync must match the API image.",
              suggestion:
                "Run mbr run catalog in the runner for this image, then retry.",
            },
          );
        return db.query<{ datasets: string[] }>(
          "select datasets from catalog_node where kind='dbt_model' and attrs->>'unique_id'=$1 order by id",
          [target.slice(6)],
        );
      });
      datasets = [
        ...new Set(models.rows.flatMap((model) => model.datasets)),
      ].sort();
    }
    if (datasets.length === 0) throw notFound("ops_not_found");
    const attributes = await Promise.all(
      datasets.map((dataset) => catalog.attributes(dataset)),
    );
    let decisions: boolean[];
    try {
      decisions = await authorizer.authorize(
        context.principal,
        "query",
        datasets.map((id, index) => ({
          kind: "dataset",
          id,
          attr: attributes[index] ?? {},
        })),
      );
    } catch (cause) {
      for (const dataset of datasets)
        await record(dataset, false, "unavailable");
      throw unavailable(cause);
    }
    const policies = await publishedRowPolicies(readPool, catalog, datasets);
    // A query's plan holds its filter literals, as its SQL does.
    const request = target.startsWith("query:") ? target.slice(6) : null;
    let clearer = false;
    if (request !== null)
      try {
        clearer =
          (
            await clearerThan(readPool, authorizer, context.principal, [
              request,
            ])
          ).size > 0;
      } catch (cause) {
        for (const dataset of datasets)
          await record(dataset, false, "unavailable");
        throw unavailable(cause);
      }
    for (const [index, dataset] of datasets.entries()) {
      if (clearer || policies.get(dataset)?.protected) decisions[index] = false;
      await record(dataset, decisions[index] === true);
    }
    if (
      datasets.some(
        (_, index) => !attributes[index] || decisions[index] !== true,
      )
    )
      throw notFound("ops_not_found");
    return datasets;
  };
  return {
    current: (context) =>
      act(context, "read", "rollback_current", async () => ({
        run_id: (await read((db) => servedRun(db)))?.run_id ?? null,
      })),
    async enqueue(context, job, input) {
      const id = randomUUID();
      const commitState = { attempted: false };
      try {
        return await act(
          context,
          ["bench", "rollback", "restore_test"].includes(job)
            ? "rollback"
            : "queue",
          id,
          async (recordDataset) => {
            if (!JOBS.includes(job)) throw invalid();
            const parsed = opsJobBodies[job].safeParse(input);
            if (!parsed.success) throw invalid();
            let args: object = parsed.data;
            if ("target" in parsed.data) {
              const datasets = await planDatasets(
                context,
                parsed.data.target,
                recordDataset,
              );
              if (parsed.data.target.startsWith("query:"))
                args = { target: parsed.data.target, dataset: datasets[0] };
            }
            try {
              return await transaction<OpsRequest>(
                false,
                async (db) => {
                  if (READ_JOBS.includes(job)) {
                    // A separate statement sees admissions committed while this lock waited.
                    await db.query(
                      "select pg_advisory_xact_lock(hashtext('ops_job_admission'))",
                    );
                    const pending = (
                      await db.query<{ count: number; own: number }>(
                        `select count(*)::int as count,count(*) filter(where requested_by=$2)::int as own
                  from job_request request left join run on run.id=request.run_id
                  where request.job=any($1::text[]) and (request.run_id is null or run.status='running')`,
                        [READ_JOBS, context.principal.id],
                      )
                    ).rows[0];
                    if (!pending) throw failed();
                    if (pending.count >= 20 || pending.own >= 5)
                      throw new ServiceError(
                        429,
                        "ops_busy",
                        "The read queue is full.",
                        undefined,
                        {
                          field: "pending_requests",
                          value: pending.own >= 5 ? pending.own : pending.count,
                          rule: "At most 20 read jobs globally and 5 per principal.",
                          suggestion:
                            "Wait for an existing read request to finish.",
                        },
                      );
                  }
                  await db.query(
                    "insert into job_request(id,job,args,trigger,requested_by) values($1,$2,$3,$4,$5)",
                    [
                      id,
                      job,
                      args,
                      job === "bench" ? "bench" : "manual",
                      context.principal.id,
                    ],
                  );
                  return {
                    request_id: id,
                    run_id: null,
                    status: "queued",
                    result: null,
                  };
                },
                () => {
                  commitState.attempted = true;
                },
              );
            } catch (error) {
              const cause = error instanceof ServiceError ? error.cause : error;
              if (
                cause instanceof pg.DatabaseError &&
                cause.code === "23505" &&
                [
                  "job_request_pending_rollback_uidx",
                  "job_request_pending_maintenance_uidx",
                ].includes(cause.constraint ?? "")
              ) {
                const pending = (
                  await read((db) =>
                    db.query<{ id: string }>(
                      "select id from job_request where job=$1 and completed_at is null",
                      [job],
                    ),
                  )
                ).rows[0];
                if (pending)
                  throw new ServiceError(
                    409,
                    "ops_busy",
                    "This operational job is already pending.",
                    undefined,
                    {
                      field: "request_id",
                      value: pending.id,
                      rule: "Only one non-terminal request per mutation job is allowed.",
                      suggestion: `Inspect with mb ops request ${pending.id}. If the runner stopped mid-run, queue mb ops disk to clear orphaned runs. Wait for a queued request to finish.`,
                    },
                  );
                throw new ServiceError(
                  409,
                  "ops_busy",
                  "A concurrent operational request finished.",
                  undefined,
                  {
                    field: "job",
                    value: job,
                    rule: "Do not automatically retry rollback.",
                    suggestion:
                      "Inspect recent requests before deciding whether another is needed.",
                  },
                );
              }
              throw error;
            }
          },
          { job },
        );
      } catch (error) {
        const cause = error instanceof ServiceError ? error.cause : error;
        if (
          cause instanceof pg.DatabaseError &&
          cause.code === "23514" &&
          cause.constraint === "job_request_ops_args_check"
        )
          throw invalid();
        if (commitState.attempted)
          throw new ServiceError(
            503,
            "ops_write_uncertain",
            "The request may be queued; its commit acknowledgement or result audit failed. Inspect the id and do not submit again.",
            undefined,
            {
              field: "request_id",
              value: id,
              rule: "An uncertain commit or audit result never causes an automatic replay.",
              suggestion: `Inspect with mb ops request ${id} --watch --json. Do not retry or submit again, even after a 404; ask the deployment operator to reconcile the outcome.`,
            },
          );
        throw error;
      }
    },
    request: async (context, id) => {
      let stored: Stored | undefined;
      return act(
        context,
        "read",
        auditTarget(id) ?? "request",
        async (recordDataset) => {
          if (!stored) throw notFound("ops_not_found");
          if (stored.job === "ops_explain") {
            if (!stored.target) throw notFound("ops_not_found");
            const datasets = await planDatasets(
              context,
              stored.target,
              recordDataset,
            );
            if (
              stored.target.startsWith("query:") &&
              datasets[0] !== stored.dataset
            )
              throw notFound("ops_not_found");
          }
          const status = stored.run_id === null ? "queued" : stored.status;
          if (status === null) throw failed();
          let result: OpsReport | null = null;
          if (status === "passed") {
            if (stored.result_count !== "1") throw failed();
            const parsed = resultSchema.safeParse(stored.result);
            if (!parsed.success || parsed.data.git_sha !== stored.git_sha)
              throw failed();
            const resultKind = RESULT_KIND[stored.job];
            if (parsed.data.items.some((item) => item.kind !== resultKind))
              throw failed();
            result = parsed.data;
            result.items.sort(
              (left, right) =>
                left.kind.localeCompare(right.kind) ||
                left.name.localeCompare(right.name),
            );
            for (const item of result.items)
              item.values = Object.fromEntries(
                Object.entries(item.values).sort(([left], [right]) =>
                  left.localeCompare(right),
                ),
              );
            result.checks.sort(
              (left, right) =>
                left.code.localeCompare(right.code) ||
                left.field.localeCompare(right.field),
            );
          } else if (stored.rollback_refused) {
            const parsed = resultSchema.safeParse(stored.result);
            if (
              stored.result_count !== "1" ||
              !parsed.success ||
              parsed.data.git_sha !== stored.git_sha
            )
              throw failed();
            result = parsed.data;
          } else if (status === "failed" || status === "skipped") {
            result = {
              as_of: (stored.finished_at ?? new Date()).toISOString(),
              git_sha: stored.git_sha ?? gitSha,
              items: [],
              checks: [
                {
                  code: stored.rollback_uncertain
                    ? "rollback_switch_uncertain"
                    : "ops_request_failed",
                  field: "run",
                  value: status,
                  rule: stored.rollback_uncertain
                    ? "The warehouse switch outcome must be confirmed."
                    : "The operational run must pass.",
                  passed: false,
                  suggestion: stored.rollback_uncertain
                    ? "Read the current run with mb ops rollback --json, decide again and pass --expect <run_id> to reconcile the saved intent."
                    : "Inspect the runner and submit a new request after correcting the failure.",
                  evidence: "failed",
                },
              ],
              next_cursor: null,
            };
          }
          return {
            request_id: stored.id,
            run_id: stored.run_id,
            status,
            result,
          };
        },
        {
          job: "request",
          load: async () => {
            if (!auditTarget(id) || id.length !== 36) return undefined;
            stored = (await read((db) => db.query<Stored>(INSPECT, [id, JOBS])))
              .rows[0];
            return stored?.job;
          },
        },
      );
    },
  };
}
