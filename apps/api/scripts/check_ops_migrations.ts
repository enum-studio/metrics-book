import assert from "node:assert/strict";
import { expression } from "./migration-expression.js";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  generateDrizzleJson,
  generateMigration,
  upPgSnapshot,
} from "drizzle-kit/api";
import pg from "pg";
import { z } from "zod";
import * as schema from "../src/db/schema.js";
import setup from "../test/global-setup.js";
import {
  opsRoleUrl,
  removeDatabase,
  roleUrl,
  useOwnServer,
} from "../test/database.js";

const column = z.object({
  name: z.string(),
  type: z.string(),
  notNull: z.boolean(),
});
const snapshotShape = z.object({
  id: z.uuid(),
  prevId: z.uuid(),
  tables: z.record(
    z.string(),
    z.object({
      name: z.string(),
      columns: z.record(z.string(), column),
      indexes: z.record(
        z.string(),
        z.object({
          name: z.string(),
          method: z.string(),
          isUnique: z.boolean(),
          columns: z.array(
            z.object({
              expression: z.string(),
              asc: z.boolean(),
              nulls: z.string(),
            }),
          ),
          where: z.string().optional(),
        }),
      ),
      checkConstraints: z.record(
        z.string(),
        z.object({ name: z.string(), value: z.string() }),
      ),
      foreignKeys: z.record(
        z.string(),
        z.object({
          name: z.string(),
          tableTo: z.string(),
          columnsFrom: z.array(z.string()),
          columnsTo: z.array(z.string()),
          onDelete: z.string(),
          onUpdate: z.string(),
        }),
      ),
    }),
  ),
});
const journalShape = z.object({
  entries: z.array(
    z.object({
      idx: z.number(),
      when: z.number(),
      tag: z.string(),
      version: z.literal("7"),
      breakpoints: z.literal(true),
    }),
  ),
});
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
// Function, view and grant migrations keep the preceding table snapshot. All SQL runs
// against a fresh database and its final catalog and hashes are checked below.
const FUNCTION_ONLY_MIGRATIONS = new Set([
  32, 34, 36, 39, 50, 54, 56, 57, 60, 63, 89, 108, 109, 111, 115, 117, 118, 121,
  141, 152,
]);
// A check added NOT VALID, by name: it holds for every new row and reads no old
// one while it locks a large table. Each needs a reason in its migration. It
// must say so there and stay unvalidated in the catalog, and every other
// constraint must be validated.
const NOT_VALID = new Set([
  // 0135: a rollback leaves openings without their id, and the audit log is the
  // one table that only grows.
  "audit_event_open_prefetch_check",
]);
function readSnapshot(index: number) {
  while (FUNCTION_ONLY_MIGRATIONS.has(index)) index--;
  const path = `drizzle/meta/${String(index).padStart(4, "0")}_snapshot.json`;
  const raw = upPgSnapshot(
    z.record(z.string(), z.unknown()).parse(readJson(path)),
  );
  return { raw, parsed: snapshotShape.parse(raw), index };
}

if (process.argv.length !== 3 || process.argv[2] !== "--check") {
  console.error("usage: tsx scripts/check_ops_migrations.ts --check");
  process.exit(2);
}
// This command owns only the per-worktree throwaway database, never an override.
if (process.env.DATABASE_URL)
  throw new Error("Unset DATABASE_URL to check local migrations");
const journal = journalShape.parse(readJson("drizzle/meta/_journal.json"));
const tags = [
  "0017_ops_evidence",
  "0018_metric_edges",
  "0019_embedding_causes",
  "0020_rollback_expected_run",
  "0021_user_theme",
  "0022_report_preview",
  "0023_service_account_last_use",
  "0024_public_demo",
  "0025_preview_audit_roles",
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
  "0158_action_sends",
  "0159_action_release",
  "0160_assigned_numbers",
  "0161_action_totals",
  "0162_action_units",
  "0163_action_sent",
  "0164_app_work",
  "0165_paused",
  "0166_utc_zone",
  "0167_sensitive_permissions",
  "0168_action_send_row",
  "0169_action_send_not_in_data",
  "0170_action_send_steps",
  "0171_action_send_waits",
  "0172_app_visit",
  "0173_action_send_continue",
  "0174_guest_visit",
  "0175_guest_sends",
  "0176_list_fields",
  "0177_assistant_choice",
  "0178_assistant_request",
];
// Numbers another branch holds, so a later one keeps its own until that branch
// is merged. Take a number out when its migration arrives: the check of each
// index below refuses it then.
const AWAITED: number[] = [];
const lastIndex = journal.entries.length - 1;
const journalTags = journal.entries.slice(17).map((entry) => entry.tag);
assert.deepEqual(
  journalTags,
  tags,
  `unexpected migration sequence: the checker does not know ${String(
    journalTags.find((tag, index) => tag !== tags[index]) ??
      tags.find((tag, index) => tag !== journalTags[index]),
  )}`,
);
const checked = spawnSync("pnpm", ["exec", "drizzle-kit", "check"], {
  stdio: "inherit",
});
assert.equal(checked.status, 0, "drizzle-kit check failed");
const last = journal.entries[lastIndex];
assert.ok(last, "migration journal is empty");
const latest = readSnapshot(last.idx);
assert.deepEqual(
  await generateMigration(latest.raw, generateDrizzleJson(schema)),
  [],
  "schema differs from latest snapshot",
);
for (let index = 17; index <= lastIndex; index++) {
  const entry = journal.entries[index];
  assert.ok(entry, `missing migration journal entry ${String(index)}`);
  assert.equal(
    entry.idx - AWAITED.filter((awaited) => awaited < entry.idx).length,
    index,
  );
  const before = journal.entries[index - 1];
  assert.ok(before, `missing preceding migration ${String(index - 1)}`);
  assert.ok(
    entry.when > before.when,
    `migration journal order: ${entry.tag} has when ${String(entry.when)}, not above ${before.tag} at ${String(before.when)}. The migrator skips a migration whose when is not later than one already applied. Give the later migration a when above every migration before it.`,
  );
  assert.equal(entry.tag, tags[index - 17]);
  if (FUNCTION_ONLY_MIGRATIONS.has(entry.idx)) continue;
  const preceding = journal.entries[index - 1];
  assert.ok(preceding, `missing preceding migration ${String(index - 1)}`);
  const previous = readSnapshot(preceding.idx);
  const current = readSnapshot(entry.idx);
  assert.equal(
    current.parsed.prevId,
    previous.parsed.id,
    "broken snapshot chain",
  );
  const migration = readFileSync(`drizzle/${entry.tag}.sql`, "utf8");
  // Grants and data changes follow generated DDL. Every generated statement must survive.
  for (const statement of await generateMigration(previous.raw, current.raw)) {
    let expected = statement;
    const createdTable = /^CREATE TABLE ("[^"]+") \(/.exec(statement)?.[1];
    if (createdTable !== undefined) {
      // Phase 8 adds some checks after CREATE TABLE. Require their exact ALTER
      // statements before comparing the remaining generated table definition.
      for (const [line, check] of statement.matchAll(
        /\n\t(CONSTRAINT "[^"]+" CHECK \([^\n]+\)),?/g,
      )) {
        if (
          check !== undefined &&
          migration.includes(`ALTER TABLE ${createdTable} ADD ${check};`)
        )
          expected = expected.replace(line, "");
      }
      expected = expected.replace(/,\n\);/, "\n);");
    }
    const addedCheck =
      /^ALTER TABLE "[^"]+" ADD CONSTRAINT "([^"]+)" CHECK \(/.exec(
        statement,
      )?.[1];
    if (addedCheck !== undefined && NOT_VALID.has(addedCheck))
      expected = expected.replace(/;$/, " NOT VALID;");
    assert.ok(
      migration.includes(expected),
      `migration ${String(index)} differs from generated snapshot DDL`,
    );
  }
}

// A fresh database needs a server of its own, which removeDatabase() then
// stops. The test sets MB_API_TEST_SERVER; a person running this by hand gets
// the same server here, so the shared stack is never reused or torn down.
if (!process.env.MB_API_TEST_SERVER) useOwnServer("migrations");
removeDatabase();
const client = new pg.Client({ connectionString: roleUrl("migrator") });
try {
  await setup();
  await client.connect();
  const applied = await client.query<{ hash: string; created_at: string }>(
    "select hash, created_at from drizzle.__drizzle_migrations order by created_at",
  );
  assert.deepEqual(
    applied.rows,
    journal.entries.map((entry) => ({
      hash: createHash("sha256")
        .update(readFileSync(`drizzle/${entry.tag}.sql`))
        .digest("hex"),
      created_at: String(entry.when),
    })),
    "database migration hashes differ from journal",
  );
  const tables = await client.query<{ name: string }>(
    "select tablename as name from pg_tables where schemaname = 'public' order by tablename",
  );
  assert.deepEqual(
    tables.rows.map((row) => row.name),
    Object.values(latest.parsed.tables)
      .map((table) => table.name)
      .sort(),
  );
  for (const table of Object.values(latest.parsed.tables)) {
    const columns = await client.query<{
      name: string;
      type: string;
      notNull: boolean;
    }>(
      `select attname as name, format_type(atttypid, atttypmod) as type, attnotnull as "notNull"
       from pg_attribute where attrelid = $1::regclass and attnum > 0 and not attisdropped order by attname`,
      [table.name],
    );
    assert.deepEqual(
      columns.rows,
      Object.values(table.columns)
        .map((value) => ({
          name: value.name,
          type:
            value.type === "bigserial"
              ? "bigint"
              : value.type === "timestamp"
                ? "timestamp without time zone"
                : value.type,
          notNull: value.notNull,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      `${table.name} columns differ`,
    );
    const indexes = await client.query<{
      name: string;
      method: string;
      unique: boolean;
      columns: string[];
      options: number[];
      predicate: string | null;
    }>(
      `select c.relname as name, am.amname as method, i.indisunique as unique,
       array(select pg_get_indexdef(i.indexrelid, n, true) from generate_series(1, i.indnkeyatts) n) as columns,
       array(select i.indoption[n - 1]::int from generate_series(1, i.indnkeyatts) n) as options,
       pg_get_expr(i.indpred, i.indrelid) as predicate from pg_index i
       join pg_class c on c.oid = i.indexrelid join pg_am am on am.oid = c.relam
       where i.indrelid = $1::regclass`,
      [table.name],
    );
    const constraints = await client.query<{
      name: string;
      convalidated: boolean;
      definition: string | null;
    }>(
      "select conname as name, convalidated, pg_get_expr(conbin, conrelid) as definition from pg_constraint where conrelid = $1::regclass",
      [table.name],
    );
    const references = await client.query<{ name: string; definition: string }>(
      "select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = $1::regclass and contype = 'f'",
      [table.name],
    );
    for (const reference of Object.values(table.foreignKeys)) {
      const actual = references.rows.find((row) => row.name === reference.name);
      assert.ok(actual, `missing ${reference.name}`);
      const expected =
        `FOREIGN KEY (${reference.columnsFrom.join(", ")}) REFERENCES ${reference.tableTo}(${reference.columnsTo.join(", ")})` +
        (reference.onUpdate !== "no action"
          ? ` ON UPDATE ${reference.onUpdate.toUpperCase()}`
          : "") +
        (reference.onDelete !== "no action"
          ? ` ON DELETE ${reference.onDelete.toUpperCase()}`
          : "");
      // Drizzle snapshots cannot represent 0016's deferred result-row reference.
      assert.equal(
        actual.definition
          .replaceAll('"', "")
          .replace(" DEFERRABLE INITIALLY DEFERRED", ""),
        expected,
      );
    }
    for (const index of Object.values(table.indexes)) {
      const actual = indexes.rows.find((row) => row.name === index.name);
      assert.ok(actual, `missing ${index.name}`);
      assert.equal(actual.method, index.method);
      assert.equal(actual.unique, index.isUnique);
      // Expression grouping must survive normalization of catalog spelling.
      // indoption holds each key's order: bit 1 is DESC, bit 2 NULLS FIRST.
      assert.deepEqual(
        actual.columns.map((value, position) => {
          const option = actual.options[position] ?? 0;
          const descending = (option & 1) === 1;
          const nullsFirst = (option & 2) === 2;
          return (
            expression(value, true) +
            (descending ? "desc" : "") +
            (nullsFirst !== descending
              ? `nulls${nullsFirst ? "first" : "last"}`
              : "")
          );
        }),
        index.columns.map(
          (value) =>
            expression(value.expression, true) +
            (!value.asc ? "desc" : "") +
            (value.nulls !== (value.asc ? "last" : "first")
              ? `nulls${value.nulls}`
              : ""),
        ),
      );
      assert.equal(
        actual.predicate ? expression(actual.predicate) : undefined,
        index.where ? expression(index.where) : undefined,
      );
    }
    for (const check of Object.values(table.checkConstraints)) {
      const definition = constraints.rows.find(
        (row) => row.name === check.name,
      )?.definition;
      assert.ok(definition, `missing ${check.name}`);
      assert.equal(
        expression(definition),
        expression(check.value),
        `${check.name} expression differs`,
      );
    }
    for (const constraint of [
      ...Object.values(table.checkConstraints),
      ...Object.values(table.foreignKeys),
    ]) {
      assert.ok(
        constraints.rows.some(
          (row) =>
            row.name === constraint.name &&
            row.convalidated !== NOT_VALID.has(constraint.name),
        ),
        `missing or ${NOT_VALID.has(constraint.name) ? "validated" : "unvalidated"} ${constraint.name}`,
      );
    }
  }
  const traceKey = await client.query(
    "select pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = 'query_execution'::regclass and contype = 'p'",
  );
  assert.deepEqual(traceKey.rows, [{ definition: "PRIMARY KEY (request_id)" }]);
  const clock = await client.query(
    "select column_default from information_schema.columns where table_schema = 'public' and table_name = 'query_execution' and column_name = 'at'",
  );
  assert.deepEqual(clock.rows, [{ column_default: "clock_timestamp()" }]);
  const rights = await client.query<{
    role: string;
    table: string;
    privilege: string;
  }>(
    `select role, tables as table, privilege from unnest(array['api_rw','jobs_rw','audit_writer','warehouse','warehouse_reader','backup_reader']) role
     cross join unnest(array['query_execution']) tables
     cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
     where has_table_privilege(role, tables, privilege) order by role, tables, privilege`,
  );
  assert.deepEqual(rights.rows, [
    { role: "api_rw", table: "query_execution", privilege: "SELECT" },
    { role: "backup_reader", table: "query_execution", privilege: "MAINTAIN" },
    { role: "jobs_rw", table: "query_execution", privilege: "DELETE" },
    { role: "jobs_rw", table: "query_execution", privilege: "SELECT" },
  ]);
  const profileRights = await client.query(
    `select role, privilege from unnest(array['api_rw','jobs_rw','audit_writer','warehouse','warehouse_reader','backup_reader']) role
     cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
     where has_table_privilege(role, 'public.catalog_model_profile_history', privilege)
     order by role, privilege`,
  );
  assert.deepEqual(profileRights.rows, [
    { role: "api_rw", privilege: "SELECT" },
    { role: "backup_reader", privilege: "MAINTAIN" },
  ]);
  const backup = new pg.Client({
    connectionString: opsRoleUrl("backup_reader"),
  });
  try {
    await backup.connect();
    await backup.query(`select
      (select count(*) from warehouse_resource_policy),
      (select count(*) from warehouse_resource_reservation),
      (select count(*) from warehouse_resource_usage),
      (select count(*) from warehouse_resource_pipeline),
      (select count(*) from warehouse_resource_pipeline_receipt)`);
    assert.equal(
      (
        await backup.query<{ writable: boolean }>(`select
      has_table_privilege(current_user, 'warehouse_resource_policy', 'INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user, 'warehouse_resource_reservation', 'INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user, 'warehouse_resource_usage', 'INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user, 'warehouse_resource_pipeline', 'INSERT,UPDATE,DELETE') or
      has_table_privilege(current_user, 'warehouse_resource_pipeline_receipt', 'INSERT,UPDATE,DELETE') as writable`)
      ).rows[0]?.writable,
      false,
    );
  } finally {
    await backup.end();
  }
  const jobs = new pg.Client({ connectionString: roleUrl("jobs_rw") });
  await jobs.connect();
  try {
    const publications = Array.from({ length: 21 }, () => randomUUID());
    const model = "dbt_model:history_check";
    const record = async (publication: string, measuredAt: Date) => {
      await jobs.query(
        `insert into public.catalog_model_profile
           (model_id,publication_run_id,measured_at,datasets,columns,body,synthetic)
         values ($1,$2,$3,array['sales'],array['id'],$4,false)
         on conflict (model_id) do update set publication_run_id=excluded.publication_run_id,
           measured_at=excluded.measured_at`,
        [
          model,
          publication,
          measuredAt,
          {
            row_count: 1,
            sampled: false,
            sample_limit: 10000,
            columns: [
              {
                name: "id",
                null_count: 0,
                non_null_count: 1,
                distinct_count: 1,
              },
            ],
          },
        ],
      );
    };
    for (const [index, publication] of publications.entries())
      await record(publication, new Date(index * 1000));
    const latestPublication = publications.at(-1);
    assert.ok(latestPublication);
    await record(latestPublication, new Date(21000));
    const retained = await client.query<{ publication_run_id: string }>(
      `select publication_run_id from public.catalog_model_profile_history
       where model_id=$1 order by measured_at`,
      [model],
    );
    assert.deepEqual(
      retained.rows.map((row) => row.publication_run_id),
      publications.slice(1),
    );
  } finally {
    await jobs.end();
  }
  const writes = await client.query<{
    role: string;
    table: string;
    column: string;
    privilege: string;
  }>(
    `select role, relname as table, attname as column, privilege from pg_class join pg_attribute on attrelid = pg_class.oid
     cross join unnest(array['api_rw','jobs_rw','audit_writer','warehouse','warehouse_reader','backup_reader']) role
     cross join unnest(array['INSERT','UPDATE','REFERENCES']) privilege
     where relnamespace = 'public'::regnamespace and relname in ('query_execution','embedding_usage')
       and attnum > 0 and not attisdropped and has_column_privilege(role, pg_class.oid, attnum, privilege)
     order by role, relname, privilege, attname`,
  );
  assert.deepEqual(
    writes.rows,
    ["api_rw", "jobs_rw"].flatMap((role) => [
      ...[
        "cost_micro_usd",
        "duration_ms",
        "model",
        "provider",
        "purpose",
        "request_id",
        "run_id",
        "tokens",
        "tokens_estimated",
      ]
        .filter(
          (column) => column !== (role === "api_rw" ? "run_id" : "request_id"),
        )
        .map((column) => ({
          role,
          table: "embedding_usage",
          column,
          privilege: "INSERT",
        })),
      ...(role === "api_rw"
        ? ["git_sha", "request_id", "sql"].map((column) => ({
            role,
            table: "query_execution",
            column,
            privilege: "INSERT",
          }))
        : []),
    ]),
  );
  console.log(
    `Checked snapshots 0017 to ${String(latest.index)}, migrations through ${String(last.idx)}, journal, fresh database and grants`,
  );
} finally {
  await client.end();
  removeDatabase();
}
