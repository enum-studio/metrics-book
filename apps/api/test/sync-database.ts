import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import {
  postgresContainerId,
  roleUrl,
  superuserUrl,
  SYNC_WORKER_PASSWORD,
} from "./database.js";
import { deadlinedPool } from "../src/services/deadlined-pool.js";
import {
  admitSync,
  decideSync,
  type SyncAdmission,
} from "../src/db/sync-grants.js";
import { verifySync } from "../src/db/sync-verification.js";

export const binding = {
  repository: "example/repository",
  branch: "main",
  git_sha: "a".repeat(40),
  definition_digest: "b".repeat(64),
  ownership_digest: "c".repeat(64),
};

/** Every column of the fixture sync's model, as the source run's lineage step records it. */
export const SOURCE_COLUMNS = [
  "dbt_column:dim_customers.customer_id",
  "dbt_column:dim_customers.email",
];

export function syncDatabase() {
  const admin = new pg.Client({ connectionString: superuserUrl() });
  const api = deadlinedPool(roleUrl("api_rw"));
  const jobs = deadlinedPool(roleUrl("jobs_rw"));
  const parallel = Boolean(process.env.MB_API_PARALLEL);
  const password = parallel
    ? SYNC_WORKER_PASSWORD
    : randomBytes(32).toString("hex");
  function workerUrl(role: string) {
    const url = new URL(superuserUrl());
    url.username = role;
    url.password = password;
    return url.href;
  }
  const consumer = deadlinedPool(workerUrl("sync_grant_consumer"));
  const writer = deadlinedPool(workerUrl("sync_result_writer"));
  for (const pool of [api, jobs, consumer, writer]) {
    pool.options.max = 1;
    pool.maxWaiting = 0;
  }
  let source = randomUUID();
  let invocation = randomUUID();
  let ordinal = 0;
  const runs: string[] = [];
  return {
    admin,
    api,
    jobs,
    consumer,
    writer,
    async start() {
      await admin.connect();
      // Only this throwaway fixture enables these logins. No SET ROLE owner session.
      const result = spawnSync(
        "docker",
        [
          "exec",
          "--interactive",
          "--env",
          "SYNC_TEST_PASSWORD",
          postgresContainerId(),
          "psql",
          "--no-psqlrc",
          "--no-password",
          "--username=postgres",
          "--dbname=metrics_book",
          "--set=ON_ERROR_STOP=1",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, SYNC_TEST_PASSWORD: password },
          input:
            "\\getenv password SYNC_TEST_PASSWORD\nbegin; select pg_advisory_xact_lock(hashtext('metrics_book.test.sync_logins'));\nalter role sync_grant_consumer login password :'password';\nalter role sync_result_writer login password :'password';\ncommit;\n",
        },
      );
      expect(result.status).toBe(0);
      for (const [pool, role] of [
        [api, "api_rw"],
        [jobs, "jobs_rw"],
        [consumer, "sync_grant_consumer"],
        [writer, "sync_result_writer"],
      ] as const)
        expect((await pool.query("select current_user")).rows).toEqual([
          { current_user: role },
        ]);
    },
    async reset() {
      await admin.query(
        "truncate sync_verification, sync_authorization_request, sync_grant, sync_quota, sync_admission cascade",
      );
      await admin.query("insert into sync_admission(id) values(true)");
      source = randomUUID();
      invocation = randomUUID();
      runs.push(source, invocation);
      ordinal = 0;
      await jobs.query(
        "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$3,'passed'),($2,'sync','manual',$3,'running')",
        [source, invocation, binding.git_sha],
      );
      // The chain's policy_tag_lineage step records the run before publish,
      // through policy_tag_lineage_record; the fixture writes it as the owner.
      await admin.query(
        "insert into policy_tag_lineage(run_id,declares_tags,flagged) values($1,true,0)",
        [source],
      );
      // It lists every column of the build; the fixture's are untagged, so
      // the git sync catalog's tags decide unless a test records more.
      await admin.query(
        "insert into policy_tag_lineage_column(run_id,node_id,tags,unfit) select $1,id,'[]'::jsonb,'[]'::jsonb from unnest($2::text[]) as id",
        [source, SOURCE_COLUMNS],
      );
      await jobs.query(
        "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
        [source],
      );
    },
    async nextInvocation() {
      invocation = randomUUID();
      ordinal = 0;
      runs.push(invocation);
      await jobs.query(
        "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'running')",
        [invocation, binding.git_sha],
      );
    },
    async stop() {
      try {
        await Promise.all(
          [api, jobs, consumer, writer].map((pool) => pool.end()),
        );
      } finally {
        try {
          try {
            await admin.query(
              "truncate sync_verification, sync_authorization_request, sync_grant, sync_quota, sync_admission cascade",
            );
            await admin.query("delete from run where id=any($1::uuid[])", [
              runs,
            ]);
          } finally {
            if (!parallel)
              await admin.query(
                "alter role sync_grant_consumer nologin password null; alter role sync_result_writer nologin password null",
              );
          }
        } finally {
          await admin.end();
        }
      }
    },
    async request(
      operation: SyncAdmission["operation"] = "preview",
      definition_digest = binding.definition_digest,
    ) {
      await admin.query(
        "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
      );
      // A discard selects nothing and sends nothing.
      const count = operation === "discard" ? 0 : 1;
      const input = {
        request_id: randomUUID(),
        sync_name: "customers",
        source_run_id: source,
        invocation_run_id: invocation,
        definition_digest,
        ordinal: ordinal++,
        operation,
        rows: 10 * count,
        bytes: 1000 * count,
        requests: count,
        callback_requests: count,
      };
      expect(await admitSync(jobs, input)).toBe(input.request_id);
      return input;
    },
    decision(request_id: string) {
      return {
        ...binding,
        request_id,
        allowed: true,
        principal: "sync_customers",
        fields: ["customer_id"],
        origin: "https://recipient.example.com",
        manifest_digest: "d".repeat(64),
        lease_seconds: 90,
        quotas: {},
      };
    },
    verify(valid = true) {
      return verifySync(api, { ...binding, valid, lifetime_seconds: 300 });
    },
    async grant(operation: SyncAdmission["operation"] = "preview") {
      const request = await this.request(operation);
      const id = await decideSync(api, this.decision(request.request_id));
      if (id === null) throw new Error("Expected a grant");
      return { id, request };
    },
  };
}
