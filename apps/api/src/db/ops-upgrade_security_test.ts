import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { once } from "node:events";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createAuth } from "../auth/auth.js";
import { createApp } from "../app.js";
import { migrateDatabase } from "./migrate.js";

async function upgrade(
  seed: (db: pg.Client) => Promise<void>,
  inspect: (db: pg.Client, reapply: () => Promise<void>) => Promise<void>,
  from = 16,
  through?: number,
) {
  const admin = new pg.Client({ connectionString: superuserUrl() });
  await admin.connect();
  const state = fileURLToPath(
    new URL("../../../../.metrics_book/state/", import.meta.url),
  );
  await mkdir(state, { recursive: true });
  const folder = await mkdtemp(join(state, "ops-upgrade-"));
  const url = new URL(roleUrl("migrator"));
  url.pathname = "ops_upgrade";
  const db = new pg.Client({ connectionString: url.href });
  let api: pg.Pool | undefined;
  const clientsClosed: Promise<unknown>[] = [];
  try {
    await admin.query(
      "create database ops_upgrade owner migrator allow_connections false",
    );
    // A backup beside this test refuses if backup_reader can connect here,
    // as production must; open the database only after its grants are set.
    await admin.query("revoke all on database ops_upgrade from public");
    await admin.query("grant connect on database ops_upgrade to api_rw");
    await admin.query("alter database ops_upgrade allow_connections true");
    const extensionUrl = new URL(superuserUrl());
    extensionUrl.pathname = "ops_upgrade";
    const extension = new pg.Client({ connectionString: extensionUrl.href });
    await extension.connect();
    try {
      await extension.query("create extension vector");
    } finally {
      await extension.end();
    }
    await cp(
      fileURLToPath(new URL("../../drizzle/", import.meta.url)),
      folder,
      { recursive: true },
    );
    const journalPath = join(folder, "meta/_journal.json");
    const journal = z
      .object({ entries: z.array(z.object({ idx: z.number() }).loose()) })
      .loose()
      .parse(JSON.parse(await readFile(journalPath, "utf8")));
    const migrateThrough = async (last: number) => {
      await writeFile(
        journalPath,
        JSON.stringify({
          ...journal,
          entries: journal.entries.filter((entry) => entry.idx <= last),
        }),
      );
      await migrate(drizzle({ client: db }), { migrationsFolder: folder });
    };
    await db.connect();
    await migrateThrough(from);
    await seed(db);
    // A down file reverses its migration only while that migration is the
    // newest, as in a real rollback, and Drizzle never applies one older than
    // the newest it recorded. So a round trip stops at `through` first.
    const reapply =
      through === undefined
        ? () => migrateDatabase(url.href)
        : () => migrateThrough(through);
    await reapply();
    await inspect(db, reapply);
    if (through !== undefined) await migrateDatabase(url.href);
    url.username = "api_rw";
    url.password = new URL(roleUrl("api_rw")).password;
    api = new pg.Pool({ connectionString: url.href });
    api.on("connect", (client) => {
      clientsClosed.push(once(client, "end"));
    });
    expect(
      (
        await createApp({
          pool: api,
          gitSha: "new",
          engineHealth: () => Promise.resolve({ ok: true }),
          logger,
          auth: createAuth({
            authorizer: createAuthorizer(cerbosUrl()),
            audit: signInAudit,
            pool: api,
            deadlinePool: api,
            rateLimitPool: api,
            baseUrl: new URL("http://localhost:3000"),
            secret: "ops-upgrade-synthetic-auth-secret-for-tests-only",
            devSignIn: true,
            trustedProxies: [],
            logger,
            access: {
              assignments: [],
              serviceAccounts: new Map(),
              apps: new Map(),
            },
            providers: {},
          }),
        }).request("/health")
      ).status,
    ).toBe(200);
    expect(
      (
        await api.query(
          "insert into job_request(job,requested_by) values('rollback','new') returning job",
        )
      ).rows,
    ).toEqual([{ job: "rollback" }]);
  } finally {
    if (api) await api.end();
    await Promise.all(clientsClosed);
    await db.end();
    await admin.query("drop database if exists ops_upgrade with (force)");
    await admin.end();
    await rm(folder, { recursive: true, force: true });
  }
}

it("upgrades 0016 rollback history and starts the api", async () => {
  await upgrade(
    async (db) => {
      await db.query(
        "insert into run(job,trigger,git_sha,status,finished_at) values('rollback','manual','old','passed',now()-interval '1 day'),('rollback','manual','old','failed',null)",
      );
      await db.query(
        "insert into job_request(job,requested_by,run_id,taken_at) select 'rollback','past',id,started_at from run",
      );
    },
    async (db) => {
      expect(
        (
          await db.query(
            "select count(*)::int as count,count(completed_at)::int as terminal from job_request",
          )
        ).rows,
      ).toEqual([{ count: 2, terminal: 2 }]);
    },
  );
});

it.each(["queued", "shared", "distinct"])(
  "upgrades duplicate chains with %s runs, reverses and reapplies",
  async (runs) => {
    await upgrade(
      async (db) => {
        await db.query(
          "insert into job_request(job,requested_by,requested_at) values('chain','oldest',now()-interval '1 minute'),('chain','newer',now())",
        );
        if (runs === "shared")
          await db.query(
            "with running as (insert into run(job,trigger,git_sha,status) values('chain','manual','old','running') returning id) update job_request set run_id=running.id,taken_at=now() from running",
          );
        if (runs === "distinct")
          await db.query(
            "with running as (insert into run(id,job,trigger,git_sha,status) select id,'chain','manual','old','running' from job_request returning id) update job_request set run_id=running.id,taken_at=now() from running where job_request.id=running.id",
          );
      },
      async (db, reapply) => {
        expect(
          (
            await db.query(
              "select requested_by,completed_at is null as pending,run.status from job_request left join run on run.id=job_request.run_id order by requested_at",
            )
          ).rows,
        ).toEqual([
          {
            requested_by: "oldest",
            pending: true,
            status: runs === "queued" ? null : "running",
          },
          { requested_by: "newer", pending: false, status: "skipped" },
        ]);
        if (runs === "distinct")
          expect(
            (
              await db.query(
                "select status,error from run where id=(select id from job_request where requested_by='newer')",
              )
            ).rows,
          ).toEqual([
            {
              status: "skipped",
              error: "Closed duplicate pending chain request.",
            },
          ]);
        await expect(
          db.query(
            "insert into job_request(job,requested_by) values('chain','third')",
          ),
        ).rejects.toMatchObject({
          code: "23505",
          constraint: "job_request_pending_chain_uidx",
        });
        await db.query(
          await readFile("drizzle/down/0037_pending_chain.sql", "utf8"),
        );
        await db.query(
          "insert into job_request(job,requested_by) values('chain','after-down')",
        );
        await reapply();
        await expect(
          db.query(
            "insert into job_request(job,requested_by) values('chain','after-up')",
          ),
        ).rejects.toMatchObject({
          code: "23505",
          constraint: "job_request_pending_chain_uidx",
        });
      },
      36,
      37,
    );
  },
);

type PastRequest = {
  job: string;
  trigger?: string;
  args?: object;
  status?: string;
  runJob?: string;
};
const histories: {
  name: string;
  requests: PastRequest[];
  survivor: number | null;
}[] = [
  {
    name: "two queued rollbacks",
    requests: [{ job: "rollback" }, { job: "rollback" }],
    survivor: 1,
  },
  {
    name: "running rollback before newer queued rollback",
    requests: [{ job: "rollback", status: "running" }, { job: "rollback" }],
    survivor: 0,
  },
  {
    name: "two running rollbacks",
    requests: [
      { job: "rollback", status: "running" },
      { job: "rollback", status: "running" },
    ],
    survivor: 1,
  },
  {
    name: "two queued bench requests",
    requests: [
      { job: "bench", trigger: "bench", args: { scale: 1 } },
      { job: "bench", trigger: "bench", args: { scale: 2 } },
    ],
    survivor: 1,
  },
  {
    name: "two queued restore tests",
    requests: [
      { job: "restore_test", trigger: "schedule" },
      { job: "restore_test", trigger: "schedule" },
    ],
    survivor: 1,
  },
  {
    name: "bench with empty args",
    requests: [{ job: "bench", trigger: "bench" }],
    survivor: null,
  },
  {
    name: "scheduled rollback",
    requests: [{ job: "rollback", trigger: "schedule" }],
    survivor: null,
  },
  {
    name: "manual bench run without scale",
    requests: [{ job: "rollback", runJob: "bench", status: "passed" }],
    survivor: null,
  },
];
it.each(histories)(
  "upgrades 0016 $name and starts the api",
  async ({ requests, survivor }) => {
    await upgrade(
      async (db) => {
        for (const [index, request] of requests.entries()) {
          const run = request.status
            ? (
                await db.query<{ id: string }>(
                  "insert into run(job,trigger,git_sha,status) values($1,'manual','old',$2) returning id",
                  [request.runJob ?? request.job, request.status],
                )
              ).rows[0]?.id
            : null;
          await db.query(
            "insert into job_request(job,args,trigger,requested_by,requested_at,run_id,taken_at) values($1,$2,$3,$4,'2026-01-01'::timestamptz+make_interval(secs=>$5),$6,case when $6::uuid is null then null else now() end)",
            [
              request.job,
              request.args ?? {},
              request.trigger ?? "manual",
              String(index),
              index,
              run,
            ],
          );
        }
      },
      async (db) => {
        const rows = (
          await db.query<{
            requested_by: string;
            completed_at: Date | null;
            status: string | null;
            taken_at: Date | null;
          }>(
            "select requested_by,completed_at,run.status,taken_at from job_request left join run on run.id=job_request.run_id order by requested_by",
          )
        ).rows;
        expect(
          rows
            .filter((row) => row.completed_at === null)
            .map((row) => row.requested_by),
        ).toEqual(survivor === null ? [] : [String(survivor)]);
        for (const row of rows.filter((row) => row.completed_at !== null)) {
          expect(row.status).toBe("skipped");
          expect(row.taken_at).not.toBeNull();
        }
        await db.query(
          "update job_request set taken_at=coalesce(taken_at,now()) where completed_at is not null",
        );
        expect(
          (
            await db.query(
              "select count(*)::int as count from job_request where completed_at is null",
            )
          ).rows,
        ).toEqual([{ count: survivor === null ? 0 : 1 }]);
        // Finish the retained request through the runner's lifecycle before testing a new admission.
        await db.query(
          "with pending as (select id,job,trigger,args,gen_random_uuid() as run_id from job_request where completed_at is null), finished as (insert into run(id,job,trigger,scale,git_sha,status,finished_at) select run_id,job,trigger,(args->>'scale')::numeric,'new','passed',now() from pending returning id) update job_request set run_id=pending.run_id,taken_at=now() from pending join finished on finished.id=pending.run_id where job_request.id=pending.id",
        );
      },
    );
  },
);

it.each([
  "r_shared_rollback",
  "u_shared_invalid_trigger",
  "v_shared_other_job",
])("upgrades 0016 %s without a stuck slot", async (history) => {
  await upgrade(
    async (db) => {
      const run = (
        await db.query<{ id: string }>(
          "insert into run(job,trigger,git_sha,status) values('rollback','manual','old','running') returning id",
        )
      ).rows[0];
      if (!run) throw new Error("missing run");
      await db.query(
        "insert into job_request(job,trigger,requested_by,run_id,taken_at,requested_at) values('rollback','manual','first',$1,now(),now()-interval '1 minute'),($2,$3,'second',$1,now(),now())",
        [
          run.id,
          history === "v_shared_other_job" ? "catalog" : "rollback",
          history === "u_shared_invalid_trigger" ? "schedule" : "manual",
        ],
      );
    },
    async (db) => {
      expect(
        (
          await db.query(
            "select count(*)::int as count,count(completed_at)::int as terminal from job_request",
          )
        ).rows,
      ).toEqual([{ count: 2, terminal: 2 }]);
      expect(
        (
          await db.query(
            "select count(*)::int as count from job_request request join run on run.id=request.run_id where run.status='skipped'",
          )
        ).rows,
      ).toEqual([{ count: 2 }]);
    },
  );
});

it("upgrades 0016 run id implies a taken request", async () => {
  await upgrade(
    async (db) => {
      await db.query(
        "with running as(insert into run(job,trigger,git_sha,status) values('rollback','manual','old','running') returning id) insert into job_request(job,requested_by,run_id) select 'rollback','past',id from running",
      );
    },
    async (db) => {
      expect(
        (
          await db.query(
            "select count(*)::int as count from job_request where run_id is not null and taken_at is null",
          )
        ).rows,
      ).toEqual([{ count: 0 }]);
      await db.query(
        "update run set status='passed',finished_at=now() where status='running'",
      );
    },
  );
});

it.each(["rollback", "bench"])(
  "upgrades 0016 completed history preserves %s evidence",
  async (job) => {
    let original: string | undefined;
    await upgrade(
      async (db) => {
        original = (
          await db.query<{ id: string }>(
            "insert into run(job,trigger,scale,git_sha,status,finished_at) values($1,$2,$3,'old','passed',now()) returning id",
            [
              job,
              job === "bench" ? "bench" : "schedule",
              job === "bench" ? 1 : null,
            ],
          )
        ).rows[0]?.id;
        if (!original) throw new Error("missing run");
        await db.query(
          "insert into job_request(job,trigger,args,requested_by,run_id,taken_at) values($1,$2,'{}','past',$3,now())",
          [job, job === "bench" ? "bench" : "schedule", original],
        );
      },
      async (db) => {
        expect(
          (
            await db.query(
              "select request.run_id,request.legacy_closed,run.status from job_request request join run on run.id=request.run_id",
            )
          ).rows,
        ).toEqual([
          { run_id: original, legacy_closed: true, status: "passed" },
        ]);
      },
    );
  },
);

it("upgrades populated 0025 with flood and compact access while preserving people", async () => {
  const journal = z
    .object({ entries: z.array(z.object({ tag: z.string() })) })
    .parse(
      JSON.parse(
        await readFile(
          new URL("../../drizzle/meta/_journal.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  expect(journal.entries.slice(26).map((entry) => entry.tag)).toEqual([
    "0026_public_demo_flood",
    "0027_compact_access",
    "0028_access_changes",
    "0029_access_review",
    "0030_browser_impersonation",
    "0031_suspension_guards",
    "0032_pending_access_preview",
    "0033_team_curation",
    "0034_refusal_evidence",
    "0035_admin_audit_boundary",
    "0036_backup_credentials",
    "0037_pending_chain",
    "0038_reverse_etl",
    "0039_sync_owner",
    "0040_sync_caller",
    "0041_sync_discard_preview",
    "0042_theme_chosen",
    "0043_records",
    "0044_metric_owners",
    "0045_page_previews",
    "0046_alert_checks",
    "0047_action_send",
    "0048_page_export",
    "0049_notification_delivery",
    "0050_record_publish",
    "0051_record_number_scale",
    "0052_record_declaration_guard",
    "0053_page_export_results",
    "0054_action_send_recovery",
    "0055_delivery_reconciliation",
    "0056_notification_digest_daily",
    "0057_page_export_result_grant",
    "0058_action_send_check_roundtrip",
    "0059_notification_delivery_authority",
    "0060_page_export_authority",
    "0061_page_preview_catalog_scope",
    "0062_notification_catalog_generation",
    "0063_notification_semantic_source",
    "0064_team_page_curation",
    "0065_alert_follow_up_explanation",
    "0066_notification_source_proof",
    "0067_query_result_row_scope",
    "0068_action_send_scope",
    "0069_catalog_model_sql",
    "0070_catalog_model_preview",
    "0071_catalog_model_profile",
    "0072_notification_rule_channels",
    "0073_notification_digest_review_window",
    "0074_notification_digest_count_only",
    "0075_personal_alerts",
    "0076_catalog_model_profile_history",
    "0077_warehouse_resource_policy",
    "0078_warehouse_resource_pipeline",
    "0079_demo_profile_coverage",
    "0080_personal_alert_label_roundtrip",
    "0081_dbt_tests",
    "0082_model_test_scope",
    "0083_dbt_test_scope",
    "0084_dbt_test_scope_rule",
    "0085_dbt_test_target",
    "0086_run_step_latest_build",
    "0087_catalog_labels",
    "0088_policy_tag_node",
    "0089_impersonation_masking",
    "0090_query_result_masking",
    "0091_page_export_masking",
    "0092_page_export_insert_columns",
    "0093_sync_grant_masks",
    "0094_sync_lineage_refusal",
    "0095_policy_tag_lineage",
    "0096_publish_intent",
    "0097_policy_tag_lineage_writer",
    "0098_sync_unrecorded_column_refusal",
    "0099_pending_intent_index",
    "0100_publish_intent_writer",
    "0101_record_budget_periods",
    "0102_saved_views",
    "0103_team_alerts",
    "0104_saved_usage_questions",
    "0105_questions_docs",
    "0106_quality_score",
    "0107_record_budget_splits",
    "0108_record_budget_set",
    "0109_alert_editor_search_path",
    "0110_home_recents_health",
    "0111_access_person_prefilter",
    "0112_catalog_sync_latest_idx",
    "0113_password_sign_in",
    "0114_catalog_model_folders",
    "0115_kit_preview_args",
    "0116_dbt_test_details",
    "0117_mcp_offline_access",
    "0118_connector_grant_writes",
    "0119_policy_tag_lineage_relation",
    "0120_page_export_note_masking",
    "0121_declared_apps",
    "0122_your_space",
    "0123_catalog_masking_projection",
    "0124_mcp_result_publication",
    "0125_saved_item_block_check_form",
    "0126_change_record",
    "0127_compiled_sql",
    "0128_auth_changes",
    "0129_catalog_change_notify",
    "0130_kept_answer",
    "0131_browser_read_limit",
    "0132_impersonated_read_links",
    "0133_page_visit_once",
    "0134_compiled_sql_mac",
    "0135_page_prefetch",
    "0136_alert_condition_range",
    "0137_record_day_targets",
    "0138_secret_reports",
    "0139_map_tiles",
    "0140_quality_page",
    "0141_record_budget_backfill",
    "0142_record_written_xact",
    "0143_alert_filters",
    "0144_alert_message",
    "0145_run_started_index",
    "0146_alert_message_slack_user",
    "0147_alert_channel_reader",
    "0148_alert_channel_messages",
    "0149_alert_reset",
    "0150_alert_message_limit",
    "0151_run_now",
    "0152_alert_limit_fixes",
    "0153_page_export_png",
    "0154_record_publish_change",
    "0155_action_limits",
    "0156_grant_ends",
    "0157_ask_limits",
    "0158_installation",
    "0159_action_sends",
    "0160_action_release",
    "0161_assigned_numbers",
    "0162_action_totals",
    "0163_action_units",
    "0164_action_sent",
    "0165_app_work",
    "0166_paused",
    "0167_utc_zone",
    "0168_sensitive_permissions",
    "0169_action_send_row",
    "0170_action_send_not_in_data",
    "0171_action_send_steps",
    "0172_action_send_waits",
    "0173_app_visit",
    "0174_action_send_continue",
    "0175_guest_visit",
    "0176_guest_sends",
    "0177_list_fields",
    "0178_assistant_choice",
    "0179_assistant_request",
  ]);
  await upgrade(
    async (db) => {
      await db.query(
        "insert into query_result(principal_kind,principal_id,dataset,aql_hash,sql_hash,columns,total_rows,bytes,created_at,expires_at) select kind,'upgrade','sample','a','s','[]',0,0,now()-interval '2 hours',now()+interval '22 hours' from unnest(array['anonymous','person']) kind",
      );
      await db.query(
        "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,at) values ('anonymous','old','api','00000000-0000-4000-8000-000000000001','query','dataset','sample','allow',now()-interval '25 hours'),('anonymous','recent','api','00000000-0000-4000-8000-000000000002','query','dataset','sample','allow',now()-interval '23 hours'),('person','old','api','00000000-0000-4000-8000-000000000003','query','dataset','sample','allow',now()-interval '25 hours')",
      );
      await db.query(
        "insert into query_execution(request_id,sql,git_sha,at) select request_id,'select 1','0123456789abcdef0123456789abcdef01234567',at from audit_event",
      );
    },
    async (db) => {
      expect(
        (
          await db.query(
            "select principal_kind, extract(epoch from expires_at-created_at)::int as seconds from query_result order by principal_kind",
          )
        ).rows,
      ).toEqual([
        { principal_kind: "anonymous", seconds: 3600 },
        { principal_kind: "person", seconds: 86400 },
      ]);
      const maintenance = await db.query<{ reloptions: string[] }>(
        "select reloptions from pg_class where oid in ('query_result'::regclass,'query_result_row'::regclass) or oid in (select reltoastrelid from pg_class where oid in ('query_result'::regclass,'query_result_row'::regclass))",
      );
      expect(maintenance.rows).toHaveLength(4);
      for (const row of maintenance.rows)
        expect(row.reloptions).toEqual(
          expect.arrayContaining([
            "autovacuum_vacuum_threshold=0",
            "autovacuum_vacuum_scale_factor=0",
            "autovacuum_vacuum_cost_delay=0",
          ]),
        );
      await db.query("select prune_anonymous_history()");
      expect(
        (
          await db.query(
            "select principal_kind,principal_id from audit_event order by principal_kind",
          )
        ).rows,
      ).toEqual([
        { principal_kind: "anonymous", principal_id: "recent" },
        { principal_kind: "person", principal_id: "old" },
      ]);
      expect(
        (await db.query("select count(*)::int as count from query_execution"))
          .rows,
      ).toEqual([{ count: 2 }]);
      expect(
        (
          await db.query(
            `select to_regclass('public.team_home') as team_home,
              to_regclass('public.team_home_item') as team_home_item,
              (select count(*)::int from public.team_home) as team_home_rows,
              (select count(*)::int from public.team_home_item) as team_home_item_rows`,
          )
        ).rows,
      ).toEqual([
        {
          team_home: "team_home",
          team_home_item: "team_home_item",
          team_home_rows: 0,
          team_home_item_rows: 0,
        },
      ]);
      expect(
        (
          await db.query(
            `select procedure.proname,
              pg_get_userbyid(procedure.proowner) as owner,
              to_json(array_agg(pg_get_userbyid(grant_entry.grantee)
                order by grant_entry.grantee)
                filter (where grant_entry.grantee <> procedure.proowner)) as execute_grantees
             from pg_proc as procedure
             join pg_namespace as namespace on namespace.oid = procedure.pronamespace
             cross join lateral aclexplode(coalesce(
               procedure.proacl, acldefault('f', procedure.proowner)
             )) as grant_entry
             where namespace.nspname = 'public'
               and procedure.proname = any($1::text[])
               and grant_entry.privilege_type = 'EXECUTE'
             group by procedure.oid
             order by procedure.proname`,
            [["curation_apply", "curation_read", "curation_refusal"]],
          )
        ).rows,
      ).toEqual([
        {
          proname: "curation_apply",
          owner: "access_owner",
          execute_grantees: ["api_rw"],
        },
        {
          proname: "curation_read",
          owner: "access_owner",
          execute_grantees: ["api_rw"],
        },
        {
          proname: "curation_refusal",
          owner: "access_owner",
          execute_grantees: ["api_rw"],
        },
      ]);
    },
    25,
  );
});

it("upgrades migrator-owned sync functions without retaining table-owner execution", async () => {
  await upgrade(
    async (db) => {
      expect(
        (
          await db.query(
            "select count(*)::int as n from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'sync_') and prosecdef and proowner='migrator'::regrole",
          )
        ).rows,
        // Includes sync_quota_observation alongside the admission operations.
      ).toEqual([{ n: 11 }]);
    },
    async (db) => {
      expect(
        (
          await db.query(
            "select count(*)::int as n from pg_proc where pronamespace='public'::regnamespace and starts_with(proname,'sync_') and prosecdef and proowner='sync_owner'::regrole",
          )
        ).rows,
        // 0041 replaces the caller enqueue signature without retaining an overload.
        // 0093 adds sync_refusal, jobs' bounded read of one request's refusal.
      ).toEqual([{ n: 16 }]);
      await expect(
        db.query(
          "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision) values('person','upgrade','api',gen_random_uuid(),'sync_decision','sync','forged','allow')",
        ),
      ).rejects.toMatchObject({ code: "42501" });
    },
    38,
  );
});
