import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import {
  ownServerName,
  removeDatabase,
  useOwnServer,
} from "../../test/database.js";

// The script removes and recreates its database to check a fresh migration.
// It gets a server of its own, so the shared stack is never torn down. Node
// loads tsx itself, without starting pnpm for each run.
const script = (...flags: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/check_ops_migrations.ts", ...flags],
    {
      cwd: resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      env: {
        ...process.env,
        MB_API_PARALLEL: undefined,
        MB_API_TEST_SERVER: ownServerName("migrations"),
      },
    },
  );
afterAll(() => {
  useOwnServer("migrations");
  try {
    removeDatabase();
  } finally {
    useOwnServer(undefined);
  }
});

it("refuses an unknown journal tag before checking snapshots", () => {
  const root = resolve(import.meta.dirname, "../..");
  const state = resolve(root, "../../.metrics_book/state");
  mkdirSync(state, { recursive: true });
  const folder = mkdtempSync(resolve(state, "ops-sequence-"));
  try {
    for (const name of ["drizzle", "drizzle.config.ts", "package.json"])
      cpSync(resolve(root, name), resolve(folder, name), { recursive: true });
    symlinkSync(resolve(root, "node_modules"), resolve(folder, "node_modules"));
    const path = resolve(folder, "drizzle/meta/_journal.json");
    const journal = z
      .looseObject({ entries: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(readFileSync(path, "utf8")));
    const tag = "0040_unknown_migration";
    journal.entries.push({
      idx: journal.entries.length,
      version: "7",
      when: Date.now(),
      tag,
      breakpoints: true,
    });
    writeFileSync(path, JSON.stringify(journal));
    const script = resolve(root, "scripts/check_ops_migrations.ts");
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", script, "--check"],
      {
        cwd: folder,
        encoding: "utf8",
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr, result.stdout).toContain(
      `unexpected migration sequence: the checker does not know ${tag}`,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);

it("refuses a journal whose when does not increase with idx", () => {
  const root = resolve(import.meta.dirname, "../..");
  const state = resolve(root, "../../.metrics_book/state");
  mkdirSync(state, { recursive: true });
  const folder = mkdtempSync(resolve(state, "ops-when-"));
  try {
    for (const name of ["drizzle", "drizzle.config.ts", "package.json"])
      cpSync(resolve(root, name), resolve(folder, name), { recursive: true });
    symlinkSync(resolve(root, "node_modules"), resolve(folder, "node_modules"));
    const path = resolve(folder, "drizzle/meta/_journal.json");
    const journal = z
      .looseObject({
        entries: z.array(z.looseObject({ tag: z.string(), when: z.number() })),
      })
      .parse(JSON.parse(readFileSync(path, "utf8")));
    const later = journal.entries.at(-1);
    const earlier = journal.entries.at(-2);
    if (!later || !earlier) throw new Error("journal has too few entries");
    later.when = earlier.when - 1;
    writeFileSync(path, JSON.stringify(journal));
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve(root, "scripts/check_ops_migrations.ts"),
        "--check",
      ],
      { cwd: folder, encoding: "utf8" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const output = result.stdout + result.stderr;
    expect(output).toContain(later.tag);
    expect(output).toContain(earlier.tag);
    expect(output).toContain(String(later.when));
    expect(output).toContain(String(earlier.when));
    expect(output).toContain("Give the later migration a when above every");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);

it("orders compact access after the unchanged public demo flood migration", () => {
  const journal = z
    .object({
      entries: z.array(
        z.object({ idx: z.number(), tag: z.string(), when: z.number() }),
      ),
    })
    .parse(
      JSON.parse(
        readFileSync(
          new URL("../../drizzle/meta/_journal.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  expect(journal.entries.slice(26)).toMatchObject([
    { idx: 26, tag: "0026_public_demo_flood" },
    { idx: 27, tag: "0027_compact_access" },
    { idx: 28, tag: "0028_access_changes" },
    { idx: 29, tag: "0029_access_review" },
    { idx: 30, tag: "0030_browser_impersonation" },
    { idx: 31, tag: "0031_suspension_guards" },
    { idx: 32, tag: "0032_pending_access_preview" },
    { idx: 33, tag: "0033_team_curation" },
    { idx: 34, tag: "0034_refusal_evidence" },
    { idx: 35, tag: "0035_admin_audit_boundary" },
    { idx: 36, tag: "0036_backup_credentials" },
    { idx: 37, tag: "0037_pending_chain" },
    { idx: 38, tag: "0038_reverse_etl" },
    { idx: 39, tag: "0039_sync_owner" },
    { idx: 40, tag: "0040_sync_caller" },
    { idx: 41, tag: "0041_sync_discard_preview" },
    { idx: 42, tag: "0042_theme_chosen" },
    { idx: 43, tag: "0043_records" },
    { idx: 44, tag: "0044_metric_owners" },
    { idx: 45, tag: "0045_page_previews" },
    { idx: 46, tag: "0046_alert_checks" },
    { idx: 47, tag: "0047_action_send" },
    { idx: 48, tag: "0048_page_export" },
    { idx: 49, tag: "0049_notification_delivery" },
    { idx: 50, tag: "0050_record_publish" },
    { idx: 51, tag: "0051_record_number_scale" },
    { idx: 52, tag: "0052_record_declaration_guard" },
    { idx: 53, tag: "0053_page_export_results" },
    { idx: 54, tag: "0054_action_send_recovery" },
    { idx: 55, tag: "0055_delivery_reconciliation" },
    { idx: 56, tag: "0056_notification_digest_daily" },
    { idx: 57, tag: "0057_page_export_result_grant" },
    { idx: 58, tag: "0058_action_send_check_roundtrip" },
    { idx: 59, tag: "0059_notification_delivery_authority" },
    { idx: 60, tag: "0060_page_export_authority" },
    { idx: 61, tag: "0061_page_preview_catalog_scope" },
    { idx: 62, tag: "0062_notification_catalog_generation" },
    { idx: 63, tag: "0063_notification_semantic_source" },
    { idx: 64, tag: "0064_team_page_curation" },
    { idx: 65, tag: "0065_alert_follow_up_explanation" },
    { idx: 66, tag: "0066_notification_source_proof" },
    { idx: 67, tag: "0067_query_result_row_scope" },
    { idx: 68, tag: "0068_action_send_scope" },
    { idx: 69, tag: "0069_catalog_model_sql" },
    { idx: 70, tag: "0070_catalog_model_preview" },
    { idx: 71, tag: "0071_catalog_model_profile" },
    { idx: 72, tag: "0072_notification_rule_channels" },
    { idx: 73, tag: "0073_notification_digest_review_window" },
    { idx: 74, tag: "0074_notification_digest_count_only" },
    { idx: 75, tag: "0075_personal_alerts" },
    { idx: 76, tag: "0076_catalog_model_profile_history" },
    { idx: 77, tag: "0077_warehouse_resource_policy" },
    { idx: 78, tag: "0078_warehouse_resource_pipeline" },
    { idx: 79, tag: "0079_demo_profile_coverage" },
    { idx: 80, tag: "0080_personal_alert_label_roundtrip" },
    { idx: 81, tag: "0081_dbt_tests" },
    { idx: 82, tag: "0082_model_test_scope" },
    { idx: 83, tag: "0083_dbt_test_scope" },
    { idx: 84, tag: "0084_dbt_test_scope_rule" },
    { idx: 85, tag: "0085_dbt_test_target" },
    { idx: 86, tag: "0086_run_step_latest_build" },
    { idx: 87, tag: "0087_catalog_labels" },
    { idx: 88, tag: "0088_policy_tag_node" },
    { idx: 89, tag: "0089_impersonation_masking" },
    { idx: 90, tag: "0090_query_result_masking" },
    { idx: 91, tag: "0091_page_export_masking" },
    { idx: 92, tag: "0092_page_export_insert_columns" },
    { idx: 93, tag: "0093_sync_grant_masks" },
    { idx: 94, tag: "0094_sync_lineage_refusal" },
    { idx: 95, tag: "0095_policy_tag_lineage" },
    { idx: 96, tag: "0096_publish_intent" },
    { idx: 97, tag: "0097_policy_tag_lineage_writer" },
    { idx: 98, tag: "0098_sync_unrecorded_column_refusal" },
    { idx: 99, tag: "0099_pending_intent_index" },
    { idx: 100, tag: "0100_publish_intent_writer" },
    { idx: 101, tag: "0101_record_budget_periods" },
    { idx: 102, tag: "0102_saved_views" },
    { idx: 103, tag: "0103_team_alerts" },
    { idx: 104, tag: "0104_saved_usage_questions" },
    { idx: 105, tag: "0105_questions_docs" },
    { idx: 106, tag: "0106_quality_score" },
    { idx: 107, tag: "0107_record_budget_splits" },
    { idx: 108, tag: "0108_record_budget_set" },
    { idx: 109, tag: "0109_alert_editor_search_path" },
    { idx: 110, tag: "0110_home_recents_health" },
    { idx: 111, tag: "0111_access_person_prefilter" },
    { idx: 112, tag: "0112_catalog_sync_latest_idx" },
    { idx: 113, tag: "0113_password_sign_in" },
    { idx: 114, tag: "0114_catalog_model_folders" },
    { idx: 115, tag: "0115_kit_preview_args" },
    { idx: 116, tag: "0116_dbt_test_details" },
    { idx: 117, tag: "0117_mcp_offline_access" },
    { idx: 118, tag: "0118_connector_grant_writes" },
    { idx: 119, tag: "0119_policy_tag_lineage_relation" },
    { idx: 120, tag: "0120_page_export_note_masking" },
    { idx: 121, tag: "0121_declared_apps" },
    { idx: 122, tag: "0122_your_space" },
    { idx: 123, tag: "0123_catalog_masking_projection" },
    { idx: 124, tag: "0124_mcp_result_publication" },
    { idx: 125, tag: "0125_saved_item_block_check_form" },
    { idx: 126, tag: "0126_change_record" },
    { idx: 127, tag: "0127_compiled_sql" },
    { idx: 128, tag: "0128_auth_changes" },
    { idx: 129, tag: "0129_catalog_change_notify" },
    { idx: 130, tag: "0130_kept_answer" },
    { idx: 131, tag: "0131_browser_read_limit" },
    { idx: 132, tag: "0132_impersonated_read_links" },
    { idx: 133, tag: "0133_page_visit_once" },
    { idx: 134, tag: "0134_compiled_sql_mac" },
    { idx: 135, tag: "0135_page_prefetch" },
    { idx: 136, tag: "0136_alert_condition_range" },
    { idx: 137, tag: "0137_record_day_targets" },
    { idx: 138, tag: "0138_secret_reports" },
    { idx: 139, tag: "0139_map_tiles" },
    { idx: 140, tag: "0140_quality_page" },
    { idx: 141, tag: "0141_record_budget_backfill" },
    { idx: 142, tag: "0142_record_written_xact" },
    { idx: 143, tag: "0143_alert_filters" },
    { idx: 144, tag: "0144_alert_message" },
    { idx: 145, tag: "0145_run_started_index" },
    { idx: 146, tag: "0146_alert_message_slack_user" },
    { idx: 147, tag: "0147_alert_channel_reader" },
    { idx: 148, tag: "0148_alert_channel_messages" },
    { idx: 149, tag: "0149_alert_reset" },
    { idx: 150, tag: "0150_alert_message_limit" },
    { idx: 151, tag: "0151_run_now" },
    { idx: 152, tag: "0152_alert_limit_fixes" },
    { idx: 153, tag: "0153_page_export_png" },
    { idx: 154, tag: "0154_record_publish_change" },
    { idx: 155, tag: "0155_action_limits" },
    { idx: 156, tag: "0156_grant_ends" },
    { idx: 157, tag: "0157_ask_limits" },
    { idx: 158, tag: "0158_installation" },
    { idx: 159, tag: "0159_action_sends" },
    { idx: 160, tag: "0160_action_release" },
    { idx: 161, tag: "0161_assigned_numbers" },
    { idx: 162, tag: "0162_action_totals" },
    { idx: 163, tag: "0163_action_units" },
    { idx: 164, tag: "0164_action_sent" },
    { idx: 165, tag: "0165_app_work" },
    { idx: 166, tag: "0166_paused" },
    { idx: 167, tag: "0167_utc_zone" },
    { idx: 168, tag: "0168_sensitive_permissions" },
    { idx: 169, tag: "0169_action_send_row" },
    { idx: 170, tag: "0170_action_send_not_in_data" },
    { idx: 171, tag: "0171_action_send_steps" },
    { idx: 172, tag: "0172_action_send_waits" },
    { idx: 173, tag: "0173_app_visit" },
    { idx: 174, tag: "0174_action_send_continue" },
    { idx: 175, tag: "0175_guest_visit" },
    { idx: 176, tag: "0176_guest_sends" },
    { idx: 177, tag: "0177_list_fields" },
    { idx: 178, tag: "0178_assistant_choice" },
    { idx: 179, tag: "0179_assistant_request" },
  ]);
  expect(journal.entries.at(-1)?.when).toBeGreaterThan(
    journal.entries.at(-2)?.when ?? 0,
  );
});

it("checks compact access expression indexes against real Postgres", () => {
  const result = script("--check");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain(
    "Checked snapshots 0017 to 179, migrations through 179",
  );
}, 120_000);

it("refuses the retired populated-upgrade mode before starting a migration check", () => {
  const result = script("--check", "--from-0025");
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(
    "usage: tsx scripts/check_ops_migrations.ts --check",
  );
  expect(result.stdout).not.toContain("Checked snapshots");
}, 120_000);
