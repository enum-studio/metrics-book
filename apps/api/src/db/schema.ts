import type { Connection } from "../access/principal.js";
import { sql, type SQL } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  unique,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  pgView,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import {
  maximumResourceUnits,
  resourceLimits,
  resourceWarehouses,
  warehouseIsMetered,
  warehouseResourceMetadata,
} from "../services/warehouse-resource-metadata.js";
import { oauthClient, oauthConsent, user } from "./auth-schema.js";

/*
 * The run records and the job queue. The api owns these migrations; the
 * runner reads and writes the tables through jobs_rw, the api reads them and
 * asks for a job through api_rw. Each migration that adds a table grants
 * those roles their rights on it (drizzle/0000_app_tables.sql ends with them).
 *
 * The check constraints are the authority on what a value may be: a writer
 * that sends anything else is refused by the database, not by a second
 * validator here.
 *
 * Better Auth's tables are in auth-schema.ts, which its CLI writes
 * (src/auth/schema-config.ts says how). Exported from here, so drizzle-kit
 * finds them through drizzle.config.ts and writes their migrations with these.
 */

export * from "./auth-schema.js";

export const teamHome = pgTable(
  "team_home",
  {
    role: text("role").primaryKey(),
    heading: text("heading"),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check("team_home_role_check", sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`),
    check(
      "team_home_heading_check",
      sql`${table.heading} is null or public.curation_valid_heading(${table.heading})`,
    ),
    check("team_home_positive_revision_check", sql`${table.revision} > 0`),
  ],
);
export const teamHomeItem = pgTable(
  "team_home_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    homeRole: text("home_role")
      .notNull()
      .references(() => teamHome.role, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    kind: text("kind").notNull(),
    targetName: text("target_name").notNull(),
  },
  (table) => [
    check("team_home_item_position_check", sql`${table.position} >= 0`),
    check(
      "team_home_item_kind_check",
      sql`${table.kind} in ('area','metric','report','page')`,
    ),
    check(
      "team_home_item_target_check",
      sql`length(${table.targetName}) >= 1 and length(${table.targetName}) <= 1024 and case ${table.kind}
    when 'area' then ${table.targetName} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)*$'
    when 'metric' then length(${table.targetName}) <= 200 and ${table.targetName} ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then ${table.targetName} !~ '[\\\\\\x01-\\x1f\\x7f-\\u009f]' and ${table.targetName} !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then ${table.targetName} like '%.html' and strpos(${table.targetName}, '..') = 0 and ${table.targetName} !~ '[\\\\\\x01-\\x1f\\x7f-\\u009f]' and ${table.targetName} !~ '(^|/)[.]?(/|$)'
    else false end`,
    ),
    unique("team_home_item_position_key").on(table.homeRole, table.position),
    unique("team_home_item_target_key").on(
      table.homeRole,
      table.kind,
      table.targetName,
    ),
  ],
);

export const accessState = pgTable(
  "access_state",
  {
    id: boolean("id").primaryKey().default(true),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    initialized: boolean("initialized").notNull().default(false),
  },
  (table) => [
    check(
      "access_state_singleton_check",
      sql`${table.id} and ${table.revision} >= 0`,
    ),
  ],
);

export const accessAssignment = pgTable(
  "access_assignment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email"),
    domain: text("domain"),
    idpGroup: text("idp_group"),
    provider: text("provider").notNull(),
    roles: text("roles").array().notNull(),
    attributes: jsonb("attributes").notNull().default({}),
    state: text("state").notNull().default("active"),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    claimKind: text("claim_kind").notNull().default("ordinary"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedUserId: text("accepted_user_id").references(() => user.id),
    acceptedAssignmentId: uuid("accepted_assignment_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    template: text("template"),
  },
  (table) => [
    check(
      "access_assignment_roles_check",
      sql`public.access_valid_roles(${table.roles})`,
    ),
    check(
      "access_assignment_attributes_check",
      sql`public.access_valid_attributes(${table.attributes})`,
    ),
    check(
      "access_assignment_matcher_check",
      sql`public.access_valid_matcher(${table.email}, ${table.domain}, ${table.idpGroup}) and ${table.provider} <> '' and not public.access_has_space(${table.provider})`,
    ),
    check(
      "access_assignment_state_check",
      sql`${table.state} in ('pending','active','revoked') and (${table.state} <> 'pending' or (${table.email} is not null and ${table.expiresAt} is not null and ${table.acceptedAt} is null and ${table.acceptedUserId} is null)) and (${table.expiresAt} is null or (isfinite(${table.expiresAt}) and ${table.expiresAt} > ${table.createdAt} and ${table.expiresAt} <= ${table.createdAt} + interval '7 days')) and (${table.state} = 'revoked') = (${table.revokedAt} is not null)`,
    ),
    check(
      "access_assignment_claim_check",
      sql`${table.claimKind} in ('ordinary','local','recovery') and (${table.claimKind} = 'ordinary' or ${table.email} is not null) and (${table.claimKind} <> 'recovery' or ${table.state} in ('pending','revoked')) and (${table.acceptedAssignmentId} is null or (${table.acceptedAt} is not null and ${table.acceptedUserId} is not null)) and ${table.revision} >= 1 and ${table.createdBy} <> '' and isfinite(${table.createdAt})`,
    ),
    foreignKey({
      name: "access_assignment_accepted_assignment_id_fk",
      columns: [table.acceptedAssignmentId],
      foreignColumns: [table.id],
    }),
    uniqueIndex("access_assignment_live_matcher_key")
      .on(
        table.provider,
        sql`coalesce(public.access_fold(${table.email}), ${table.domain}, ${table.idpGroup})`,
        sql`(case when ${table.email} is not null then 'email' when ${table.domain} is not null then 'domain' else 'group' end)`,
      )
      .where(
        sql`${table.state} <> 'revoked' and ${table.claimKind} <> 'recovery'`,
      ),
    uniqueIndex("access_assignment_pending_recovery_key")
      .on(table.provider, sql`public.access_fold(${table.email})`)
      .where(
        sql`${table.state} = 'pending' and ${table.claimKind} = 'recovery'`,
      ),
  ],
);

export const accessImpersonation = pgTable(
  "access_impersonation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorPersonId: text("actor_person_id")
      .notNull()
      .references(() => user.id),
    targetPersonId: text("target_person_id")
      .notNull()
      .references(() => user.id),
    actorSessionId: text("actor_session_id").notNull(),
    targetSessionId: text("target_session_id").notNull().unique(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason"),
  },
  (table) => [
    check(
      "access_impersonation_context_check",
      sql`${table.actorPersonId} <> ${table.targetPersonId} and ${table.actorSessionId} <> ${table.targetSessionId} and isfinite(${table.startedAt}) and isfinite(${table.expiresAt}) and ${table.expiresAt} > ${table.startedAt} and ${table.expiresAt} <= ${table.startedAt} + interval '900 seconds' and ((${table.endedAt} is null and ${table.endReason} is null) or (${table.endedAt} is not null and ${table.endReason} is not null and ${table.endedAt} >= ${table.startedAt} and ${table.endReason} in ('return','sign_out','timeout','access_revocation')))`,
    ),
  ],
);

export const run = pgTable(
  "run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    job: text("job").notNull(),
    trigger: text("trigger").notNull(),
    gitSha: text("git_sha").notNull(),
    scale: numeric("scale"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").notNull(),
    error: text("error"),
  },
  (table) => [
    // The newest runs, read by Catalog > Data sources and the state of the
    // models, among every run ever recorded.
    index("run_started_at_idx").on(table.startedAt),
    // The newest chains, among the many runs of every other job.
    index("run_chain_started_idx")
      .on(table.startedAt)
      .where(sql`${table.job} = 'chain'`),
    // The few runs that are going, whatever their age: what holds back a start.
    index("run_running_idx")
      .on(table.job)
      .where(sql`${table.status} = 'running'`),
    check(
      "run_trigger_check",
      sql`${table.trigger} in ('schedule', 'manual', 'deploy', 'bench')`,
    ),
    check(
      "run_scale_check",
      sql`${table.status} = 'skipped' or (${table.scale} > 0 and ${table.scale} <= 10)`,
    ),
    check(
      "run_bench_check",
      sql`${table.status} = 'skipped' or ((${table.job} = 'bench') = (${table.trigger} = 'bench') and (${table.trigger} = 'bench') = (${table.scale} is not null))`,
    ),
    check(
      "run_status_check",
      sql`${table.status} in ('running', 'passed', 'failed', 'skipped')`,
    ),
  ],
);

export const runStep = pgTable(
  "run_step",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    wallMs: integer("wall_ms").notNull(),
    cpuMs: integer("cpu_ms"),
    peakRssBytes: bigint("peak_rss_bytes", { mode: "number" }),
    rows: bigint("rows", { mode: "number" }),
    bytes: bigint("bytes", { mode: "number" }),
    status: text("status").notNull(),
    detail: jsonb("detail").notNull().default({}),
    logTail: text("log_tail"),
  },
  (table) => [
    // The latest-build lookup of services/model-tests.ts (LATEST_BUILD): a
    // dbt_model step by its dbt unique_id, then that run's dbt_build step.
    index("run_step_kind_name_run_idx").on(table.kind, table.name, table.runId),
    // The served run and the newest switch time of lineage-flags.ts
    // (SERVED_RUN, RUNS_IN_FORCE), read on every data request: the newest
    // passed publish or rollback step.
    index("run_step_served_idx")
      .on(table.startedAt.desc(), table.id.desc())
      .where(
        sql`${table.status} = 'passed' and ${table.kind} in ('publish', 'rollback')`,
      ),
    check(
      "run_step_kind_check",
      sql`${table.kind} in ('dlt_pipeline', 'dlt_resource', 'dbt_build', 'dbt_model', 'publish', 'rollback', 'prepare_serving', 'lineage', 'embed', 'expire_results', 'ops', 'prune', 'backup', 'restore', 'preview', 'sync_extract', 'sync_send')`,
    ),
    check(
      "run_step_status_check",
      sql`${table.status} in ('passed', 'failed', 'skipped')`,
    ),
  ],
);

export const jobRequest = pgTable(
  "job_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    job: text("job").notNull(),
    args: jsonb("args").notNull().default({}),
    // Why the run happens, apart from who asked: the run it starts takes it.
    trigger: text("trigger").notNull().default("manual"),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    takenAt: timestamp("taken_at", { withTimezone: true }),
    runId: uuid("run_id").references(() => run.id),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    legacyClosed: boolean("legacy_closed").notNull().default(false),
  },
  (table) => [
    uniqueIndex("job_request_sync_dispatch_uidx")
      .on(
        sql`(${table.args}->>'sync_name')`,
        sql`(${table.args}->>'definition_digest')`,
        sql`(${table.args}->>'source_run_id')`,
      )
      .where(sql`${table.job}='sync' and ${table.trigger}='schedule'`),
    check(
      "job_request_sync_args_check",
      sql`${table.job}!='sync' or public.sync_job_args_valid(${table.args},${table.trigger})`,
    ),
    uniqueIndex("job_request_pending_chain_uidx")
      .on(table.job)
      .where(sql`${table.job} = 'chain' and ${table.completedAt} is null`),
    // The chain requests alone, newest first: the status read a person polls,
    // and the day's count in request_chain.
    index("job_request_chain_requested_idx")
      .on(table.requestedAt)
      .where(sql`${table.job} = 'chain'`),
    // Whether a chain's run was asked for, or started on the host.
    index("job_request_chain_run_idx")
      .on(table.runId)
      .where(sql`${table.job} = 'chain'`),
    uniqueIndex("job_request_pending_rollback_uidx")
      .on(table.job)
      .where(sql`${table.job} = 'rollback' and ${table.completedAt} is null`),
    uniqueIndex("job_request_pending_model_profile_uidx")
      .on(table.job)
      .where(
        sql`${table.job}='model_profiles' and ${table.completedAt} is null`,
      ),
    check(
      "job_request_model_profile_args_check",
      sql`${table.job}<>'model_profiles' or coalesce(${table.trigger} in ('manual','schedule') and jsonb_typeof(${table.args})='object' and ${table.args} ?& array['model_name','publication_run_id','sync_id'] and ${table.args}-array['model_name','publication_run_id','sync_id']='{}'::jsonb and ${table.args}->>'model_name' ~ '^(?:[a-z_][a-z0-9_]{0,127}|raw_sample_ecommerce[.][a-z_][a-z0-9_]{0,127})$' and ${table.args}->>'publication_run_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' and ${table.args}->>'sync_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false)`,
    ),
    uniqueIndex("job_request_pending_maintenance_uidx")
      .on(table.job)
      .where(
        sql`${table.job} in ('bench','restore_test') and ${table.completedAt} is null`,
      ),
    check(
      "job_request_taken_run_check",
      sql`${table.takenAt} is null or ${table.runId} is not null`,
    ),
    // Query SQL remains only in the expiring execution trace.
    check(
      "job_request_ops_args_check",
      sql`(${table.legacyClosed} and ${table.completedAt} is not null) or public.ops_job_args_valid(${table.job},${table.args},${table.trigger})`,
    ),
    check(
      "job_request_trigger_check",
      sql`${table.trigger} in ('schedule', 'manual', 'deploy', 'bench')`,
    ),
  ],
);

/**
 * Which stack this app database belongs to. Migration 0158 makes the one row and
 * nothing changes it, so a restored copy keeps the id. The run datasets of a
 * cloud warehouse carry it as a label, and jobs_rw, which only reads it, drops
 * and copies from no dataset with another.
 */
export const installation = pgTable(
  "installation",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    id: uuid("id").notNull().defaultRandom(),
  },
  (table) => [check("installation_singleton_check", sql`${table.singleton}`)],
);

/**
 * How many chains people may start by hand in one UTC day. The build worker
 * works it out from stack.yml and writes the one row when it starts; api_rw
 * only reads it, and request_chain refuses without it.
 */
export const chainLimit = pgTable(
  "chain_limit",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    manualRuns: integer("manual_runs").notNull(),
    /** The stack.yml setting that decided the number. */
    setting: text("setting").notNull(),
  },
  (table) => [
    check("chain_limit_singleton_check", sql`${table.singleton}`),
    check(
      "chain_limit_manual_runs_check",
      sql`${table.manualRuns} between 0 and 100`,
    ),
    check(
      "chain_limit_setting_check",
      sql`${table.setting} in ('manual_runs_per_day', 'max_chain_runs_per_day')`,
    ),
  ],
);

/*
 * Every decision and every query. Inserted by audit_writer, which may do
 * nothing else; api_rw only reads it, for the admin's audit view. The
 * checks hold the vocabulary the service writes (src/audit/audit-log.ts).
 */
export const auditEvent = pgTable(
  "audit_event",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    roles: text("roles")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    via: text("via").notNull(),
    clientId: text("client_id"),
    // The session that approved a token, kept as text and not a foreign key:
    // the log outlives the session.
    sessionId: text("session_id"),
    actorPersonId: text("actor_person_id"),
    previewActorId: text("preview_actor_id").references(() => user.id),
    actorSessionId: text("actor_session_id"),
    impersonationId: uuid("impersonation_id"),
    syncGrantId: uuid("sync_grant_id").references(
      (): AnyPgColumn => syncGrant.id,
    ),
    before: jsonb("before"),
    after: jsonb("after"),
    // One id for the rows of a request: the decision, written before anfra is
    // called, and the result, written after.
    requestId: uuid("request_id").notNull(),
    action: text("action").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    decision: text("decision").notNull(),
    reason: text("reason"),
    dataset: text("dataset"),
    metrics: text("metrics").array(),
    aqlHash: text("aql_hash"),
    sqlHash: text("sql_hash"),
    rows: integer("rows"),
    bytes: bigint("bytes", { mode: "number" }),
    durationMs: integer("duration_ms"),
    status: text("status"),
    error: text("error"),
    // Every row of one read the browser made ahead of a click, and the row
    // that says the person then opened the page (services/page-prefetch.ts).
    prefetchId: uuid("prefetch_id"),
  },
  (table) => [
    check(
      "audit_event_principal_kind_check",
      sql`${table.principalKind} in ('person', 'service_account', 'anonymous', 'system', 'channel')`,
    ),
    check(
      "audit_event_via_check",
      sql`${table.via} in ('browser', 'mcp', 'api', 'cli', 'download_link', 'web', 'alert_check', 'alert_test')`,
    ),
    check(
      "audit_event_preview_actor_check",
      sql`(${table.via} = 'alert_test') = (${table.previewActorId} is not null)`,
    ),
    uniqueIndex("audit_event_sync_result_uidx")
      .on(table.syncGrantId)
      .where(sql`${table.syncGrantId} is not null`),
    check(
      "audit_event_sync_result_check",
      sql`(${table.action}='sync_result')=(${table.syncGrantId} is not null)`,
    ),
    index("audit_event_request_id_idx").on(table.requestId),
    index("audit_event_security_totals_idx").on(
      table.requestId,
      table.decision,
      table.action,
    )
      .where(sql`not (${table.resourceKind}='ops' and ${table.resourceId}='metrics' and ${table.action}='read')
      and ((${table.decision}='deny' and (${table.status}='forbidden' or ${table.reason}='policy')) or
        (${table.decision}='allow' and ${table.status}='ok' and ${table.resourceKind}='admin' and ${table.action} in
          ('add_service_account_key','create_service_account_api_key','revoke_service_account_key','revoke_service_account_api_key','revoke_connection')))`),
    index("audit_event_action_status_dataset_at_idx").on(
      table.action,
      table.status,
      table.dataset,
      table.at,
    ),
    index("audit_event_prefetch_id_idx")
      .on(table.prefetchId)
      .where(sql`${table.prefetchId} is not null`),
    // A prefetch is opened once, however often the browser says so.
    uniqueIndex("audit_event_open_prefetch_uidx")
      .on(table.prefetchId)
      .where(sql`${table.action} = 'open_prefetch'`),
    check(
      "audit_event_open_prefetch_check",
      sql`${table.action} <> 'open_prefetch' or ${table.prefetchId} is not null`,
    ),
    // A guest's visit of an app, and what they held in it, once (app_visit_record_guest).
    uniqueIndex("audit_event_guest_visit_uidx")
      .on(table.principalId, table.resourceId, table.reason)
      .where(
        sql`${table.principalKind} = 'anonymous' and ${table.action} = 'open_app' and ${table.decision} = 'allow'`,
      ),
    // What a person's assistant did last (services/assistant-connections.ts).
    index("audit_event_assistant_idx")
      .on(table.principalId, table.clientId, table.id)
      .where(sql`${table.via} = 'mcp'`),
    // The admin audit read pages newest first by (at, id).
    index("audit_event_at_id_idx").on(table.at, table.id),
    check(
      "audit_event_decision_check",
      sql`${table.decision} in ('allow', 'deny')`,
    ),
  ],
);

/**
 * Queries a principal has asked in one window of the per-principal rate
 * limit, counted here so every api instance counts the same ones.
 */
export const queryRate = pgTable(
  "query_rate",
  {
    bucket: text("bucket").notNull().default("query"),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.bucket,
        table.principalKind,
        table.principalId,
        table.windowStart,
      ],
    }),
    check(
      "query_rate_bucket_check",
      sql`${table.bucket} in ('query','ops_request','question','question_answer','question_verify','recent_visit','browser_read','alert_preview','chain_start','action','app_work_message')`,
    ),
    check("query_rate_count_check", sql`${table.count} >= 1`),
    // The sweep deletes windows a day old; without this it reads the whole table.
    index("query_rate_window_start_idx").on(table.windowStart),
  ],
);

/*
 * The public keys a service account signs its assertions with
 * (src/services/service-account-keys.ts). Only public keys: the check refuses a
 * JWK with any private member. At most two are live per account, for rotation:
 * a live key holds slot 1 or 2, and the partial unique index lets each slot be
 * held once, so a third insert is refused by the database. A revoked key keeps
 * its row, and so its kid, which is never reused.
 */
export const serviceAccountKey = pgTable(
  "service_account_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    kid: text("kid").notNull(),
    slot: smallint("slot").notNull(),
    publicJwk: jsonb("public_jwk").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("service_account_key_kid_uidx").on(table.clientId, table.kid),
    uniqueIndex("service_account_key_live_slot_uidx")
      .on(table.clientId, table.slot)
      .where(sql`${table.revokedAt} is null`),
    check("service_account_key_slot_check", sql`${table.slot} in (1, 2)`),
    check(
      "service_account_key_kid_check",
      sql`${table.kid} ~ '^[A-Za-z0-9_-]{1,128}$' and ${table.publicJwk}->>'kid' = ${table.kid}`,
    ),
    check(
      "service_account_key_public_check",
      sql`jsonb_typeof(${table.publicJwk}) = 'object'
        and not (${table.publicJwk} ?| array['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'])
        and ((${table.publicJwk}->>'kty' = 'EC' and ${table.publicJwk}->>'crv' = 'P-256'
              and ${table.publicJwk} ?& array['x', 'y'])
          or (${table.publicJwk}->>'kty' = 'OKP' and ${table.publicJwk}->>'crv' = 'Ed25519'
              and ${table.publicJwk} ? 'x'))`,
    ),
  ],
);

/*
 * The accounts that may hold API keys, kept in step with
 * access/service_accounts.yml by the sync at start
 * (src/auth/service-accounts.ts). A key is only added while its account is
 * allowed, and only counts if it was made after the account last became
 * allowed, so a name declared again never brings an old key back.
 */
export const serviceAccount = pgTable(
  "service_account",
  {
    name: text("name").primaryKey(),
    apiKeysAllowed: boolean("api_keys_allowed").notNull(),
    enabledAt: timestamp("enabled_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "service_account_name_check",
      sql`${table.name} ~ '^[a-z][a-z0-9_]*$'`,
    ),
    check("service_account_alerts_reserved", sql`${table.name} <> 'alerts'`),
  ],
);

/*
 * The API keys of service accounts (src/services/service-account-keys.ts).
 * Only the SHA-256 digest of a key is kept, as 64 hex digits; the key itself
 * is shown once, when made. A key lives 90 days at most, by a check constraint
 * the handler cannot bypass. At most two are live per account, for rotation:
 * a live key holds slot 1 or 2, and the partial unique index lets each slot be
 * held once. A revoked key keeps its row and stays revoked.
 */
export const serviceAccountApiKey = pgTable(
  "service_account_api_key",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    account: text("account")
      .notNull()
      .references(() => serviceAccount.name),
    slot: smallint("slot").notNull(),
    keyDigest: text("key_digest").notNull().unique(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("service_account_api_key_account_idx").on(table.account),
    uniqueIndex("service_account_api_key_live_slot_uidx")
      .on(table.account, table.slot)
      .where(sql`${table.revokedAt} is null`),
    check("service_account_api_key_slot_check", sql`${table.slot} in (1, 2)`),
    check(
      "service_account_api_key_digest_check",
      sql`${table.keyDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "service_account_api_key_expiry_check",
      sql`${table.expiresAt} > ${table.createdAt} and ${table.expiresAt} <= ${table.createdAt} + interval '90 days'`,
    ),
  ],
);

/*
 * One row per revoked connection: from revoked_at on, no token the person's
 * client holds for that session (all sessions when session_id is null) that
 * was issued at or before that moment is good, however long its JWT still
 * has to live. authenticate and the refresh grant read it (connectionEnded).
 * revoked_at is the database's clock, set at the insert and never the
 * caller's; a row is never changed or deleted by the api.
 */
export const oauthRevocation = pgTable(
  "oauth_revocation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * Null when everything the person held ended at once (endEverything). It
     * ends what no session or token holds: set-password links and waiting
     * sends. Each client's tokens end by a row of their own.
     */
    clientId: text("client_id").references(() => oauthClient.clientId, {
      onDelete: "cascade",
    }),
    sessionId: text("session_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      "oauth_revocation_scope_check",
      sql`${table.clientId} is not null or ${table.sessionId} is null`,
    ),
    index("oauth_revocation_lookup_idx").on(
      table.userId,
      table.clientId,
      table.revokedAt,
    ),
  ],
);

/*
 * The catalog: one graph of the sources, dbt models, semantic layer and
 * reports, and the search over it. The `catalog` job writes it through
 * jobs_rw and the api reads it through api_rw (drizzle/0014_catalog.sql has
 * the grants, by column where a clock is involved: synced_at and
 * embedding_usage.at are the database's, never the writer's).
 *
 * The extension is created by the postgres init script, as the superuser:
 * pgvector is not a trusted extension, so the migrator cannot.
 */
const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

export const catalogNode = pgTable(
  "catalog_node",
  {
    // 'metric:ecommerce_sales.total_net_sales_excl_vat'
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    layer: text("layer").notNull(),
    name: text("name").notNull(),
    label: text("label"),
    description: text("description"),
    attrs: jsonb("attrs").notNull().default({}),
    // A read needs every listed field, including untagged ones, but none of
    // the descriptions, examples or definitions beside their policy tags.
    // PostgreSQL derives this from the same row for existing and new nodes.
    masking: jsonb("masking").generatedAlwaysAs(sql`case
      when kind in ('model', 'dimension', 'metric') or (kind = 'dbt_column' and attrs ? 'policy_tags')
      then json_object(
        'tags': attrs->'policy_tags',
        'unfit': attrs->'policy_tags_unfit',
        'measures': attrs->'measure_policy_tags',
        'measures_unfit': attrs->'measure_policy_tags_unfit',
        'measures_own': attrs->'measure_policy_tags_own',
        'own': attrs->'policy_tags_own',
        'fallback': attrs->'policy_tags_fallback'
        absent on null returning jsonb)
      end`),
    // The dataset that owns the node, when exactly one does.
    dataset: text("dataset"),
    // Every dataset downstream of the node, which decides who sees it.
    datasets: text("datasets")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    template: text("template"),
    searchText: text("search_text"),
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`to_tsvector('simple', coalesce(search_text, ''))`,
    ),
    embedding: vector("embedding", { dimensions: 1536 }),
    embeddingModel: text("embedding_model"),
    embeddingHash: text("embedding_hash"),
    syncedAt: timestamp("synced_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    uniqueIndex("catalog_node_metric_name_uidx")
      .on(table.name)
      .where(
        sql`${table.kind} = 'metric' and ${table.id} not like 'template:%'`,
      ),
    index("catalog_node_masking_idx")
      .on(table.id)
      .where(sql`${table.masking} is not null`),
    index("catalog_node_kind_idx").on(table.kind),
    index("catalog_node_dataset_idx").on(table.dataset),
    index("catalog_node_datasets_idx").using("gin", table.datasets),
    index("catalog_node_search_tsv_idx").using("gin", table.searchTsv),
    check(
      "catalog_node_kind_check",
      sql`${table.kind} in ('source', 'resource', 'raw_table', 'raw_column', 'dbt_model', 'dbt_column', 'model', 'dimension', 'metric', 'dataset', 'relationship', 'term', 'report', 'policy_tag')`,
    ),
    // A policy tag (docs/specs/2026-11-28-column-policy-tags-and-masking.md)
    // is what masking reads, so a tag the masking code cannot apply must not
    // be storable: its name, its mask by name (round with a whole round_step
    // above 0, and no step for any other mask), how aggregates over it behave
    // (always deny for the deny mask), and its fields. No dataset owns or sees
    // it. coalesce makes a missing key refuse rather than read as null.
    check(
      "catalog_node_policy_tag_check",
      sql`${table.kind} <> 'policy_tag' or coalesce((${table.name} ~ '^[a-z][a-z0-9_]{0,62}$' and ${table.attrs}->>'name' = ${table.name} and ${table.dataset} is null and cardinality(${table.datasets}) = 0 and jsonb_typeof(${table.attrs}->'mask') = 'string' and ${table.attrs}->>'mask' in ('sha256', 'sha256_number', 'round', 'null', 'constant', 'deny', 'last4', 'year') and case when ${table.attrs}->>'mask' = 'round' then case when jsonb_typeof(${table.attrs}->'round_step') = 'number' then (${table.attrs}->>'round_step')::numeric > 0 and (${table.attrs}->>'round_step')::numeric = trunc((${table.attrs}->>'round_step')::numeric) else false end else not (${table.attrs} ? 'round_step') end and ${table.attrs}->>'aggregates' in ('allowed', 'count_only', 'deny') and (${table.attrs}->>'mask' <> 'deny' or ${table.attrs}->>'aggregates' = 'deny') and jsonb_typeof(${table.attrs}->'description') = 'string' and jsonb_typeof(${table.attrs}->'applies_when') = 'string' and jsonb_typeof(${table.attrs}->'examples') = 'array'), false)`,
    ),
    // A node's policy_tags, policy_tags_unfit and policy_tags_own are tag
    // names, declared or not, and so is every array a model's
    // measure_policy_tags, measure_policy_tags_unfit and
    // measure_policy_tags_own hold and every key of declassified:
    // catalog_policy_tag_names, _maps and _keys (0081) check each element,
    // since a check holds no subquery. Phase 3 denies a name no policy_tag
    // node declares.
    check(
      "catalog_node_policy_tags_check",
      sql`coalesce((not (${table.attrs} ? 'policy_tags') or catalog_policy_tag_names(${table.attrs}->'policy_tags')) and (not (${table.attrs} ? 'policy_tags_unfit') or catalog_policy_tag_names(${table.attrs}->'policy_tags_unfit')) and (not (${table.attrs} ? 'measure_policy_tags') or catalog_policy_tag_maps(${table.attrs}->'measure_policy_tags')) and (not (${table.attrs} ? 'measure_policy_tags_unfit') or catalog_policy_tag_maps(${table.attrs}->'measure_policy_tags_unfit')) and (not (${table.attrs} ? 'measure_policy_tags_own') or catalog_policy_tag_maps(${table.attrs}->'measure_policy_tags_own')) and (not (${table.attrs} ? 'policy_tags_own') or catalog_policy_tag_names(${table.attrs}->'policy_tags_own')) and (not (${table.attrs} ? 'declassified') or catalog_policy_tag_keys(${table.attrs}->'declassified')), false)`,
    ),
    // The id says what the node is, so a row cannot be one kind under another's
    // id: 'metric:ecommerce_sales.total_net_sales', or the same behind the
    // 'template:<template>@<version>/' of a template library item. Compared as
    // text, not as a pattern built from kind: a kind that is not a valid regex
    // would raise before the kind check could refuse it.
    check(
      "catalog_node_id_kind_check",
      sql`starts_with(${table.id}, ${table.kind} || ':') or (starts_with(${table.id}, 'template:') and strpos(${table.id}, '/') > 10 and starts_with(substr(${table.id}, strpos(${table.id}, '/') + 1), ${table.kind} || ':'))`,
    ),
    // Visibility is decided by overlap with these (docs/decisions/catalog.md),
    // so an element that is null or empty, or a nesting, must not be storable.
    // The case keeps array_position from meeting an array it cannot search.
    check(
      "catalog_node_datasets_check",
      sql`case when coalesce(array_ndims(${table.datasets}), 1) <> 1 then false else array_position(${table.datasets}, null::text) is null and array_position(${table.datasets}, ''::text) is null end`,
    ),
    // In the graph a node's own dataset is always among the datasets downstream
    // of it (the catalog job's downstream_datasets), so the dataset that owns a
    // node can always see it.
    check(
      "catalog_node_dataset_in_datasets_check",
      sql`${table.dataset} is null or ${table.dataset} = any(${table.datasets})`,
    ),
    // A relationship is visible only to callers of the dataset that declares
    // it, so one with no dataset would be seen by none, or by all after a
    // later change to that rule.
    check(
      "catalog_node_relationship_dataset_check",
      sql`${table.kind} <> 'relationship' or ${table.dataset} is not null`,
    ),
    check(
      "catalog_node_layer_check",
      sql`${table.layer} in ('source', 'raw', 'staging', 'intermediate', 'mart', 'semantic', 'report')`,
    ),
    // A vector without the model and text it came from cannot be compared with
    // a query vector, so the three are all there or all absent.
    check(
      "catalog_node_embedding_all_or_none_check",
      sql`(${table.embeddingModel} is null) = (${table.embeddingHash} is null) and (${table.embeddingHash} is null) = (${table.embedding} is null)`,
    ),
    check(
      "catalog_node_embedding_hash_check",
      sql`${table.embeddingHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const catalogEdge = pgTable(
  "catalog_edge",
  {
    childId: text("child_id")
      .notNull()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    parentId: text("parent_id")
      .notNull()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    level: text("level").notNull(),
    edgeType: text("edge_type").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.childId, table.parentId, table.edgeType] }),
    // The key serves a walk up from a child. A walk down, and the cascade when
    // a parent is deleted, find edges by parent.
    index("catalog_edge_model_reads_idx")
      .on(table.childId, table.parentId)
      .where(
        sql`${table.edgeType} = 'reads' and ${table.childId} like 'model:%' and ${table.parentId} like 'dbt_model:%'`,
      ),
    index("catalog_edge_parent_id_idx").on(table.parentId),
    check(
      "catalog_edge_level_check",
      sql`${table.level} in ('table', 'column')`,
    ),
    check(
      "catalog_edge_edge_type_check",
      sql`${table.edgeType} in ('contains', 'loads', 'child_table', 'depends_on', 'pass_through', 'rename', 'transformation', 'reads', 'uses', 'related', 'joins', 'built_from', 'mentions')`,
    ),
    check(
      "catalog_edge_not_self_check",
      sql`${table.childId} <> ${table.parentId}`,
    ),
  ],
);

export const catalogModelSql = pgTable(
  "catalog_model_sql",
  {
    modelId: text("model_id")
      .primaryKey()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    gitSha: text("git_sha").notNull(),
    requiredDatasets: text("required_datasets").array().notNull(),
    publicDemo: boolean("public_demo").notNull(),
    compiledReviewed: boolean("compiled_reviewed").notNull(),
    rawCode: text("raw_code"),
    compiledCode: text("compiled_code"),
  },
  (table) => [
    check(
      "catalog_model_sql_sha_check",
      sql`${table.gitSha} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'`,
    ),
    check(
      "catalog_model_sql_scope_check",
      sql`cardinality(${table.requiredDatasets}) > 0 and array_position(${table.requiredDatasets}, null) is null`,
    ),
    check(
      "catalog_model_sql_content_check",
      sql`(${table.rawCode} is not null or ${table.compiledCode} is not null) and (${table.rawCode} is null or (octet_length(${table.rawCode})>=1 and octet_length(${table.rawCode})<=65536)) and (${table.compiledCode} is null or ((${table.publicDemo} or ${table.compiledReviewed}) and (octet_length(${table.compiledCode})>=1 and octet_length(${table.compiledCode})<=65536)))`,
    ),
  ],
);

export const catalogSync = pgTable(
  "catalog_sync",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id").references(() => run.id),
    gitSha: text("git_sha").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").notNull(),
    counts: jsonb("counts").notNull().default({}),
    // Over the dlt schemas, manifest, catalog and AML: unchanged means skip.
    inputHash: text("input_hash"),
  },
  (table) => [
    // The latest passed sync, read per warning-checked query (query.ts LATEST_SYNC).
    index("catalog_sync_latest_passed_idx")
      .on(
        table.finishedAt.desc().nullsLast(),
        table.startedAt.desc().nullsFirst(),
      )
      .where(sql`${table.status} = 'passed'`),
    check(
      "catalog_sync_status_check",
      sql`${table.status} in ('running', 'passed', 'failed', 'skipped')`,
    ),
  ],
);

/*
 * The dbt tests attached to exactly one model, replaced with the catalog graph
 * in the sync's transaction (docs/specs/2026-11-27-dbt-tests-in-the-catalog.md).
 * No key to catalog_node: the sync deletes and inserts both together.
 */
export const catalogDbtTest = pgTable(
  "catalog_dbt_test",
  {
    // dbt's unique_id: 'test.<project>.<name>.<hash>'.
    id: text("id").primaryKey(),
    // The model's catalog node: 'dbt_model:fct_orders'.
    modelId: text("model_id").notNull(),
    // Null for a model-level test.
    columnName: text("column_name"),
    testName: text("test_name").notNull(),
    // 'dbt_utils'; null for dbt's own generic tests and for singular tests.
    namespace: text("namespace"),
    kind: text("kind").notNull(),
    severity: text("severity").notNull(),
    // The test's kwargs without model and column_name. accepted_values holds
    // data values, so the API decides who sees them.
    arguments: jsonb("arguments").notNull().default({}),
    // Every dataset behind every node the test reads (its manifest
    // depends_on, a relationships target included), as the same sync computed
    // it (model_authority.py scopes_of_tests). The api shows the test's
    // failure count, message, arguments and dbt id only to a reader who may
    // describe and query all of them. Null when a dependency could not be
    // named: the test answers at status.
    datasets: text("datasets").array(),
    // The column the test's macro reads, as the catalog spells it, which the
    // runner proved visible before trusting the test (model_authority.py
    // trusted_test). A test whose top-level column_name is null names it
    // only here.
    effectiveColumn: text("effective_column"),
    // The version of the trust rule that wrote datasets (TEST_SCOPE_RULE on
    // both sides). The api shows details only for its own version, so a
    // scope written under an older rule answers at status. Rule 1 is every
    // scope written before scopes carried a rule.
    scopeRule: integer("scope_rule"),
    // A relationships test's target as the manifest resolved it: the one
    // project model its `to` ref() reached through depends_on, by catalog
    // name, and the catalog column of it that `field` names (dbt.py
    // _relationship_target). Null for any other test, and for a `to` that is
    // a literal, a source or another package's model.
    targetModel: text("target_model"),
    targetColumn: text("target_column"),
    // What the test checks, in its author's words: the test's yml
    // description, or a singular test's leading Jinja comment (dbt.py
    // _test_description), redacted. Documentation, shown with the test.
    description: text("description"),
  },
  (table) => [
    index("catalog_dbt_test_model_id_idx").on(table.modelId),
    check(
      "catalog_dbt_test_description_check",
      sql`${table.description} is null or (char_length(${table.description})>=1 and char_length(${table.description})<=2000)`,
    ),
    check(
      "catalog_dbt_test_target_check",
      sql`(${table.targetModel} is null) = (${table.targetColumn} is null) and (${table.targetModel} is null or ${table.testName} = 'relationships')`,
    ),
    check(
      "catalog_dbt_test_scope_rule_check",
      sql`(${table.datasets} is null) = (${table.scopeRule} is null) and (${table.effectiveColumn} is null or ${table.datasets} is not null) and (${table.scopeRule} is null or ${table.scopeRule} >= 1)`,
    ),
    check(
      "catalog_dbt_test_datasets_check",
      sql`${table.datasets} is null or (cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128 and array_position(${table.datasets},null) is null and octet_length(${table.datasets}::text)<=8192)`,
    ),
    check(
      "catalog_dbt_test_kind_check",
      sql`${table.kind} in ('generic', 'singular')`,
    ),
    check(
      "catalog_dbt_test_severity_check",
      sql`${table.severity} in ('error', 'warn')`,
    ),
  ],
);

/*
 * A test's SQL, published with the catalog under the model SQL settings
 * (model_sql.py test_sql_publication). A table of its own, as
 * catalog_model_sql is, so backups leave SQL text out. Replaced with the
 * tests: deleting a test row deletes its SQL.
 */
export const catalogDbtTestSql = pgTable(
  "catalog_dbt_test_sql",
  {
    testId: text("test_id")
      .primaryKey()
      .references(() => catalogDbtTest.id, { onDelete: "cascade" }),
    gitSha: text("git_sha").notNull(),
    // Every dataset behind the tested model and each node the test reads, as
    // the SQL publication proved them. The api shows the SQL only to a reader
    // who may describe all of them, with no row rules.
    requiredDatasets: text("required_datasets").array().notNull(),
    publicDemo: boolean("public_demo").notNull(),
    compiledReviewed: boolean("compiled_reviewed").notNull(),
    rawCode: text("raw_code"),
    compiledCode: text("compiled_code"),
  },
  (table) => [
    check(
      "catalog_dbt_test_sql_sha_check",
      sql`${table.gitSha} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'`,
    ),
    check(
      "catalog_dbt_test_sql_scope_check",
      sql`cardinality(${table.requiredDatasets}) > 0 and array_position(${table.requiredDatasets}, null) is null`,
    ),
    check(
      "catalog_dbt_test_sql_content_check",
      sql`(${table.rawCode} is not null or ${table.compiledCode} is not null) and (${table.rawCode} is null or (octet_length(${table.rawCode})>=1 and octet_length(${table.rawCode})<=65536)) and (${table.compiledCode} is null or ((${table.publicDemo} or ${table.compiledReviewed}) and (octet_length(${table.compiledCode})>=1 and octet_length(${table.compiledCode})<=65536)))`,
    ),
  ],
);

/*
 * The labels the project's labels.yml declares, replaced with the catalog graph
 * in the sync's transaction (docs/decisions/labels.md). Labels organize and
 * never decide access: no policy reads this table. A table of its own rather
 * than catalog nodes of a label kind, so a label never joins the lineage,
 * search or visibility rules that catalog nodes follow, and these checks are
 * the one validator of what a label is.
 */
export const catalogLabel = pgTable(
  "catalog_label",
  {
    name: text("name").primaryKey(),
    description: text("description").notNull(),
    appliesWhen: text("applies_when").notNull(),
    color: text("color"),
    // Set on a label copied from a template: 'ecommerce@1'.
    template: text("template"),
  },
  (table) => [
    check(
      "catalog_label_name_check",
      sql`${table.name} ~ '^[a-z][a-z0-9_]{0,62}$'`,
    ),
    check(
      "catalog_label_description_check",
      sql`char_length(${table.description}) between 1 and 500`,
    ),
    check(
      "catalog_label_applies_when_check",
      sql`char_length(${table.appliesWhen}) between 1 and 500`,
    ),
    check(
      "catalog_label_color_check",
      sql`${table.color} in ('gray', 'blue', 'green', 'amber', 'red', 'violet', 'teal', 'pink')`,
    ),
    check(
      "catalog_label_template_check",
      sql`${table.template} ~ '^[a-z][a-z0-9_]*@[1-9][0-9]*$'`,
    ),
  ],
);

/*
 * The README.md of each dbt model folder that has one, replaced with the
 * catalog graph in the sync's transaction. dbt keeps no description of a
 * folder, so a project describes one in the folder itself
 * (apps/cli/src/metrics_book/project/model_folders.py). `path` is the folder
 * from the dbt project's root, as a model's file is: models/staging. The api
 * shows a folder's README only where it shows the folder, to a caller who may
 * see a model's file in it. A table of its own, not catalog nodes, so a folder
 * never joins the lineage, search or visibility rules nodes follow.
 */
export const catalogModelFolder = pgTable(
  "catalog_model_folder",
  {
    path: text("path").primaryKey(),
    readme: text("readme").notNull(),
    // The README's first paragraph as plain text, for the folder's card.
    summary: text("summary"),
  },
  (table) => [
    check(
      "catalog_model_folder_path_check",
      sql`char_length(${table.path}) <= 1024 and ${table.path} ~ '^[A-Za-z0-9_-][A-Za-z0-9_.-]*(/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$'`,
    ),
    check(
      "catalog_model_folder_readme_check",
      sql`char_length(${table.readme}) between 1 and 32768`,
    ),
    check(
      "catalog_model_folder_summary_check",
      sql`char_length(${table.summary}) between 1 and 300`,
    ),
  ],
);

/*
 * One result per dbt test per build, written by the transform job from
 * run_results.json and kept 90 days, except each test's newest result. No key
 * to catalog_dbt_test: definitions are replaced on every sync, history outlives
 * them, and model_id is copied so a renamed test keeps its model.
 */
export const dbtTestResult = pgTable(
  "dbt_test_result",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    testId: text("test_id").notNull(),
    modelId: text("model_id").notNull(),
    status: text("status").notNull(),
    failures: integer("failures"),
    // dbt's fixed message for a fail or warn, otherwise null (the runner's
    // transform.stored_message).
    message: text("message"),
    executionMs: integer("execution_ms").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "dbt_test_result_pkey",
      columns: [table.runId, table.testId],
    }),
    index("dbt_test_result_test_id_recorded_at_idx").on(
      table.testId,
      table.recordedAt.desc(),
    ),
    index("dbt_test_result_model_id_recorded_at_idx").on(
      table.modelId,
      table.recordedAt.desc(),
    ),
    check(
      "dbt_test_result_status_check",
      sql`${table.status} in ('pass', 'warn', 'fail', 'error', 'skipped')`,
    ),
    check("dbt_test_result_failures_check", sql`${table.failures} >= 0`),
    check(
      "dbt_test_result_message_check",
      sql`char_length(${table.message}) <= 500`,
    ),
    check("dbt_test_result_execution_ms_check", sql`${table.executionMs} >= 0`),
  ],
);

/*
 * The policy tag lineage step of one run (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
 * decision 1). The runner writes it between transform and publish, so a
 * generation is never served before its flags exist. One row says the step
 * ran for the run; `policy_tag_lineage_flag` holds what it refused. The API
 * and the sync read the flags of the run they serve, never catalog_node.
 */
export const policyTagLineage = pgTable(
  "policy_tag_lineage",
  {
    runId: uuid("run_id")
      .primaryKey()
      .references(() => run.id, { onDelete: "cascade" }),
    // Whether any column of the project declares a policy tag. Without one
    // the lineage check flags nothing.
    declaresTags: boolean("declares_tags").notNull(),
    flagged: integer("flagged").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "policy_tag_lineage_flagged_check",
      sql`${table.flagged} >= 0 and (${table.declaresTags} or ${table.flagged} = 0)`,
    ),
  ],
);

/*
 * Each raw or dbt column the lineage step of a run refuses, by catalog node
 * id: the tags it must carry and does not declare, and for each the refusal
 * code, the upstream column (`origin`), the suggestion and the relations the
 * suggestion names (`relations`). Every data exit
 * denies such a column to every caller.
 */
export const policyTagLineageFlag = pgTable(
  "policy_tag_lineage_flag",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => policyTagLineage.runId, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    tags: jsonb("tags").notNull(),
    detail: jsonb("detail").notNull(),
  },
  (table) => [
    primaryKey({
      name: "policy_tag_lineage_flag_pkey",
      columns: [table.runId, table.nodeId],
    }),
    check(
      "policy_tag_lineage_flag_node_id_check",
      sql`${table.nodeId} ~ '^(dbt_column|raw_column):.' and char_length(${table.nodeId}) <= 1024`,
    ),
    check(
      "policy_tag_lineage_flag_tags_check",
      sql`jsonb_typeof(${table.tags}) = 'array' and jsonb_array_length(${table.tags}) between 1 and 256 and not jsonb_path_exists(${table.tags}, '$[*]?(@.type() != "string")'::jsonpath)`,
    ),
    check(
      "policy_tag_lineage_flag_detail_check",
      sql`jsonb_typeof(${table.detail}) = 'object' and not jsonb_path_exists(${table.detail}, '$.*?(((@.type() != "object" || @."code".type() != "string") || @."origin".type() != "string") || @."suggestion".type() != "string")'::jsonpath)`,
    ),
  ],
);

/*
 * Each raw or dbt column of a run's build, by catalog node id, with the
 * policy tags it declares and those whose mask its type cannot take, as the
 * lineage step resolved them before publish. A run whose record declares
 * tags has a row for every column; the API and the sync read tags from the
 * run they serve and refuse a column with no row, so a column is never
 * served clear before the catalog sync shows it.
 */
export const policyTagLineageColumn = pgTable(
  "policy_tag_lineage_column",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => policyTagLineage.runId, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    tags: jsonb("tags").notNull(),
    unfit: jsonb("unfit").notNull(),
    /*
     * The relation publish serves a mart column's model as: its dbt alias,
     * the name a compiled plan reads. Null for a raw column, a column of a
     * model that is not a mart, and a run recorded before it was kept.
     */
    relation: text("relation"),
  },
  (table) => [
    primaryKey({
      name: "policy_tag_lineage_column_pkey",
      columns: [table.runId, table.nodeId],
    }),
    check(
      "policy_tag_lineage_column_node_id_check",
      sql`${table.nodeId} ~ '^(dbt_column|raw_column):.' and char_length(${table.nodeId}) <= 1024`,
    ),
    check(
      "policy_tag_lineage_column_tags_check",
      sql`jsonb_typeof(${table.tags}) = 'array' and jsonb_array_length(${table.tags}) <= 256 and not jsonb_path_exists(${table.tags}, '$[*]?(@.type() != "string")'::jsonpath)`,
    ),
    check(
      "policy_tag_lineage_column_unfit_check",
      sql`jsonb_typeof(${table.unfit}) = 'array' and ${table.unfit} <@ ${table.tags}`,
    ),
    check(
      "policy_tag_lineage_column_relation_check",
      sql`${table.relation} is null or (${table.nodeId} like 'dbt_column:%' and char_length(${table.relation}) between 1 and 1024)`,
    ),
  ],
);

const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });

/*
 * One row per domain and transaction that wrote a table of that domain,
 * written by statement triggers no writer can skip, in the writer's own
 * transaction: domain 'catalog' for catalog_node, catalog_edge and the
 * policy tag lineage tables. Each writer inserts its own transaction id, so
 * writers never wait on each other here. A reader that resolved a domain's
 * state in a snapshot knows that state is current while no committed row of
 * the domain is missing from that snapshot
 * (apps/api/src/services/change-marks.ts).
 */
export const changeRecord = pgTable(
  "change_record",
  {
    domain: text("domain").notNull(),
    xid: xid8("xid").notNull(),
  },
  (table) => [
    primaryKey({
      name: "change_record_pkey",
      columns: [table.domain, table.xid],
    }),
  ],
);

/*
 * A domain's rows of change_record below its horizon have been deleted. A
 * mark that saw this row with another horizon or xmin is stale: compaction
 * and a restore both write the row anew.
 */
export const changeHorizon = pgTable(
  "change_horizon",
  {
    domain: text("domain").primaryKey(),
    horizon: xid8("horizon")
      .notNull()
      .default(sql`'0'::xid8`),
  },
  (table) => [
    check(
      "change_horizon_domain_check",
      sql`${table.domain} ~ '^[a-z][a-z_]{0,31}$'`,
    ),
  ],
);

/*
 * A publish or rollback the runner is about to make: the run whose marts the
 * warehouse will serve, written before the switch. Until a passed publish or
 * rollback step starts at or after `requested_at`, the switch may have
 * landed while the ledger still names the previous run, so every data exit
 * masks and denies by the union of the served run's and each pending run's
 * recorded tags and flags. A switch whose record fails stays pending, which
 * fails closed, until a later publish or rollback resolves it.
 */
export const publishIntent = pgTable(
  "publish_intent",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    // The run that wrote the intent (publish_intent_record). Only that run's
    // publish_intent_abandon clears it; an intent with none stays until a
    // later passed publish or rollback resolves it.
    requestedBy: uuid("requested_by"),
  },
  (table) => [
    primaryKey({
      name: "publish_intent_pkey",
      columns: [table.runId, table.requestedAt],
    }),
    // RUNS_IN_FORCE reads only the intents requested after the newest passed
    // publish or rollback step, however many accumulate.
    index("publish_intent_requested_at_idx").on(table.requestedAt),
  ],
);

/*
 * Every dataset behind one tested model, ancestors included
 * (model_authority.py model_dataset_scope), as the catalog sync `sync_id`
 * computed it with the tests. The api shows a test's failure count, message
 * and arguments only to a reader who may describe and query all of them. A
 * model whose scope cannot be computed, such as one with a hidden ancestor,
 * has no row. Replaced with the catalog; jobs_rw inserts and deletes, api_rw
 * reads.
 */
export const catalogModelTestScope = pgTable(
  "catalog_model_test_scope",
  {
    modelId: text("model_id")
      .primaryKey()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    syncId: uuid("sync_id")
      .notNull()
      .references(() => catalogSync.id, { onDelete: "cascade" }),
    datasets: text("datasets").array().notNull(),
  },
  (table) => [
    check(
      "catalog_model_test_scope_model_check",
      sql`starts_with(${table.modelId}, 'dbt_model:')`,
    ),
    check(
      "catalog_model_test_scope_datasets_check",
      sql`cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128 and array_position(${table.datasets},null) is null and octet_length(${table.datasets}::text)<=8192`,
    ),
  ],
);

export const catalogModelProfile = pgTable(
  "catalog_model_profile",
  {
    modelId: text("model_id").primaryKey(),
    publicationRunId: uuid("publication_run_id").notNull(),
    synthetic: boolean("synthetic").notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    datasets: text("datasets").array().notNull(),
    columns: text("columns").array().notNull(),
    body: jsonb("body").notNull(),
  },
  (table) => [
    check(
      "catalog_model_profile_model_check",
      sql`${table.modelId} ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$' or (${table.synthetic} and ${table.modelId} ~ '^raw_table:raw_sample_ecommerce[.][a-z_][a-z0-9_]{0,127}$')`,
    ),
    check(
      "catalog_model_profile_scope_check",
      sql`(cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128) and (cardinality(${table.columns})>=1 and cardinality(${table.columns})<=case when ${table.synthetic} then 128 else 12 end) and array_position(${table.datasets},null) is null and array_position(${table.columns},null) is null and octet_length(${table.datasets}::text)<=8192 and octet_length(${table.columns}::text)<=case when ${table.synthetic} then 32768 else 4096 end`,
    ),
    check(
      "catalog_model_profile_body_check",
      sql`octet_length(${table.body}::text)<=case when ${table.synthetic} then 131072 else 8192 end and case when jsonb_typeof(${table.body}->'columns')='array' then jsonb_typeof(${table.body})='object' and ${table.body} ?& array['row_count','sampled','sample_limit','columns'] and ${table.body}-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length(${table.body}->'columns')=cardinality(${table.columns}) else false end`,
    ),
  ],
);

export const catalogModelProfileHistory = pgTable(
  "catalog_model_profile_history",
  {
    modelId: text("model_id").notNull(),
    publicationRunId: uuid("publication_run_id").notNull(),
    synthetic: boolean("synthetic").notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    datasets: text("datasets").array().notNull(),
    columns: text("columns").array().notNull(),
    body: jsonb("body").notNull(),
  },
  (table) => [
    primaryKey({
      name: "catalog_model_profile_history_pkey",
      columns: [table.modelId, table.publicationRunId],
    }),
    check(
      "catalog_model_profile_history_model_check",
      sql`${table.modelId} ~ '^dbt_model:[a-z_][a-z0-9_]{0,127}$' or (${table.synthetic} and ${table.modelId} ~ '^raw_table:raw_sample_ecommerce[.][a-z_][a-z0-9_]{0,127}$')`,
    ),
    check(
      "catalog_model_profile_history_scope_check",
      sql`(cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128) and (cardinality(${table.columns})>=1 and cardinality(${table.columns})<=case when ${table.synthetic} then 128 else 12 end) and array_position(${table.datasets},null) is null and array_position(${table.columns},null) is null and octet_length(${table.datasets}::text)<=8192 and octet_length(${table.columns}::text)<=case when ${table.synthetic} then 32768 else 4096 end`,
    ),
    check(
      "catalog_model_profile_history_body_check",
      sql`octet_length(${table.body}::text)<=case when ${table.synthetic} then 131072 else 8192 end and case when jsonb_typeof(${table.body}->'columns')='array' then jsonb_typeof(${table.body})='object' and ${table.body} ?& array['row_count','sampled','sample_limit','columns'] and ${table.body}-array['row_count','sampled','sample_limit','columns']='{}'::jsonb and jsonb_array_length(${table.body}->'columns')=cardinality(${table.columns}) else false end`,
    ),
  ],
);

// Profile bindings for the bundled synthetic demo contain no sampled rows.
export const catalogDemoProfileBinding = pgTable(
  "catalog_demo_profile_binding",
  {
    modelId: text("model_id")
      .primaryKey()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    syncId: uuid("sync_id")
      .notNull()
      .references(() => catalogSync.id, { onDelete: "cascade" }),
    publicationRunId: uuid("publication_run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    datasets: text("datasets").array().notNull(),
    columns: text("columns").array().notNull(),
    relation: jsonb("relation").notNull(),
  },
  (table) => [
    check(
      "catalog_demo_profile_binding_model_check",
      sql`${table.modelId} ~ '^(?:dbt_model:[a-z_][a-z0-9_]{0,127}|raw_table:raw_sample_ecommerce[.][a-z_][a-z0-9_]{0,127})$'`,
    ),
    check(
      "catalog_demo_profile_binding_scope_check",
      sql`cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128 and cardinality(${table.columns})>=1 and cardinality(${table.columns})<=128 and array_position(${table.datasets},null) is null and array_position(${table.columns},null) is null and octet_length(${table.datasets}::text)<=8192 and octet_length(${table.columns}::text)<=32768`,
    ),
    check(
      "catalog_demo_profile_binding_relation_check",
      sql`jsonb_typeof(${table.relation})='object' and octet_length(${table.relation}::text)<=32768 and coalesce(${table.relation}->'columns'=to_jsonb(${table.columns}),false) and case when ${table.modelId} like 'raw_table:%' then coalesce(${table.relation}->>'schema'='raw_sample_ecommerce' and ${table.relation}->>'alias'=split_part(${table.modelId},'.',2) and ${table.relation}->'raw'='true'::jsonb and ${table.relation}->'mart'='false'::jsonb,false) else true end`,
    ),
  ],
);

export const catalogModelPreview = pgTable(
  "catalog_model_preview",
  {
    modelId: text("model_id")
      .primaryKey()
      .references(() => catalogNode.id, { onDelete: "cascade" }),
    syncId: uuid("sync_id")
      .notNull()
      .references(() => catalogSync.id, { onDelete: "cascade" }),
    publicationRunId: uuid("publication_run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    capturedAt: timestamp("captured_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    datasets: text("datasets").array().notNull(),
    synthetic: boolean("synthetic").notNull(),
    relation: jsonb("relation").notNull(),
    body: jsonb("body").notNull(),
  },
  (table) => [
    check(
      "catalog_model_preview_scope_check",
      sql`(cardinality(${table.datasets})>=1 and cardinality(${table.datasets})<=128) and array_position(${table.datasets},null) is null and octet_length(${table.datasets}::text)<=8192`,
    ),
    check(
      "catalog_model_preview_body_check",
      sql`octet_length(${table.body}::text)<=524288 and case when jsonb_typeof(${table.body}->'columns')='array' and jsonb_typeof(${table.body}->'rows')='array' then (jsonb_array_length(${table.body}->'columns')>=1 and jsonb_array_length(${table.body}->'columns')<=12) and jsonb_array_length(${table.body}->'rows')<=50 else false end`,
    ),
    check(
      "catalog_model_preview_relation_check",
      sql`jsonb_typeof(${table.relation})='object' and octet_length(${table.relation}::text)<=4096`,
    ),
  ],
);

/*
 * One row per call to an embedding provider, by the job (documents) and the
 * api (a search query). Money is integer micro-dollars. Inserted by both,
 * changed by neither; `at` is the database's clock.
 */
export const embeddingUsage = pgTable(
  "embedding_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    tokens: integer("tokens").notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull(),
    purpose: text("purpose").notNull(),
    // Gemini's batch answer carries no count; the caller estimates it.
    tokensEstimated: boolean("tokens_estimated").notNull(),
    durationMs: integer("duration_ms").notNull(),
    runId: uuid("run_id").references(() => run.id),
    requestId: uuid("request_id"),
  },
  (table) => [
    check("embedding_usage_duration_ms_check", sql`${table.durationMs} >= 0`),
    check(
      "embedding_usage_cause_check",
      // The purpose check names an unsupported purpose; this check owns causes.
      sql`(${table.purpose} <> 'document' and ${table.purpose} <> 'query') or (${table.purpose} = 'document' and ${table.runId} is not null and ${table.requestId} is null) or (${table.purpose} = 'query' and ${table.runId} is null and ${table.requestId} is not null)`,
    ),
    index("embedding_usage_at_idx").on(table.at),
    check(
      "embedding_usage_provider_check",
      sql`${table.provider} in ('openai', 'gemini')`,
    ),
    check("embedding_usage_tokens_check", sql`${table.tokens} >= 0`),
    check(
      "embedding_usage_cost_micro_usd_check",
      sql`${table.costMicroUsd} >= 0`,
    ),
    check(
      "embedding_usage_purpose_check",
      sql`${table.purpose} in ('document', 'query')`,
    ),
  ],
);

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const REPORT_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

export const reportPreview = pgTable(
  "report_preview",
  {
    reportPath: text("report_path").notNull(),
    role: text("role").notNull(),
    theme: text("theme").notNull(),
    png: bytea("png").notNull(),
    sha256: text("sha256").notNull(),
    renderedAt: timestamp("rendered_at", { withTimezone: true }).notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id),
  },
  (table) => [
    primaryKey({ columns: [table.reportPath, table.role, table.theme] }),
    check(
      "report_preview_theme_check",
      sql`${table.theme} in ('light', 'dark')`,
    ),
    check(
      "report_preview_path_check",
      sql`${table.reportPath} like '%.html' and strpos(${table.reportPath}, '..') = 0 and ${table.reportPath} !~ '[\\\\\\x01-\\x1f\\x7f-\\u009f]' and ${table.reportPath} !~ '(^|/)[.]?(/|$)'`,
    ),
    check(
      "report_preview_role_check",
      sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`,
    ),
    check(
      "report_preview_sha256_check",
      sql`${table.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "report_preview_digest_check",
      sql`${table.sha256} = encode(sha256(${table.png}), 'hex')`,
    ),
    check(
      "report_preview_signature_check",
      sql`substring(${table.png} from 1 for 8) = decode('89504e470d0a1a0a', 'hex')`,
    ),
    check(
      "report_preview_rendered_at_check",
      sql`isfinite(${table.renderedAt}) and ${table.renderedAt} >= timestamptz '0001-01-01 00:00:00+00' and ${table.renderedAt} <= now() + interval '1 hour'`,
    ),
    check(
      "report_preview_size_check",
      sql`octet_length(${table.png}) <= ${REPORT_PREVIEW_MAX_BYTES}`.inlineParams(),
    ),
  ],
);

export const queryResult = pgTable(
  "query_result",
  {
    pageExportId: uuid("page_export_id").references(() => pageExport.id, {
      onDelete: "set null",
    }),
    id: uuid("id").primaryKey().defaultRandom(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    dataset: text("dataset").notNull(),
    rowScope: text("row_scope"),
    publicationXid: xid8("publication_xid"),
    /** The tags decided when the answer was stored: {unmasked, masked, catalog}. */
    masking: jsonb("masking"),
    aqlHash: text("aql_hash").notNull(),
    sqlHash: text("sql_hash").notNull(),
    columns: jsonb("columns").notNull(),
    totalRows: integer("total_rows").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("query_result_pending_idx")
      .on(table.createdAt)
      .where(sql`${table.publicationXid} is not null`),
    check(
      "query_result_row_scope_check",
      sql`${table.rowScope} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "query_result_masking_check",
      sql`${table.masking} is null or (jsonb_typeof(${table.masking}) = 'object' and jsonb_typeof(${table.masking}->'unmasked') = 'array' and jsonb_typeof(${table.masking}->'masked') = 'array' and not jsonb_path_exists(${table.masking}, '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists(${table.masking}, '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce(${table.masking}->>'catalog', '') ~ '^[a-f0-9]{64}$')`,
    ),
    check("query_result_rows_check", sql`${table.totalRows} >= 0`),
    check("query_result_bytes_check", sql`${table.bytes} >= 0`),
    check(
      "query_result_principal_check",
      sql`${table.principalKind} in ('person', 'service_account', 'anonymous')`,
    ),
    unique("query_result_principal_unique").on(
      table.id,
      table.principalKind,
      table.principalId,
    ),
    check(
      "query_result_retention_check",
      sql`(${table.publicationXid} is null and ${table.expiresAt} = ${table.createdAt} + case when ${table.principalKind} = 'anonymous' then interval '1 hour' else interval '24 hours' end) or (${table.publicationXid} is not null and ${table.principalKind} <> 'anonymous' and ${table.expiresAt} = '-infinity'::timestamp with time zone)`,
    ),
    index("query_result_owner_idx").on(
      table.principalKind,
      table.principalId,
      table.createdAt,
    ),
    index("query_result_expiry_idx").on(table.expiresAt),
  ],
);

// Migration 0016 makes this composite foreign key DEFERRABLE INITIALLY DEFERRED:
// rows arrive before finish inserts the immutable result metadata.
export const queryResultRow = pgTable(
  "query_result_row",
  {
    resultId: uuid("result_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    cells: jsonb("cells").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.resultId, table.ordinal] }),
    check("query_result_row_ordinal_check", sql`${table.ordinal} >= 0`),
    foreignKey({
      name: "query_result_row_principal_fk",
      columns: [table.resultId, table.principalKind, table.principalId],
      foreignColumns: [
        queryResult.id,
        queryResult.principalKind,
        queryResult.principalId,
      ],
    }).onDelete("cascade"),
  ],
);

export const queryResultLink = pgTable(
  "query_result_link",
  {
    digest: bytea("digest").primaryKey(),
    connection: jsonb("connection").$type<Connection>().notNull(),
    resultId: uuid("result_id").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "query_result_link_digest_check",
      sql`octet_length(${table.digest}) = 32`,
    ),
    check(
      "query_result_link_connection_check",
      sql`coalesce(
        jsonb_typeof(${table.connection}->'id') = 'string' and ${table.connection}->>'id' <> '' and
        case ${table.connection}->>'kind'
          when 'session' then ${table.principalKind} = 'person'
          when 'api_key' then ${table.principalKind} = 'service_account'
          when 'oauth' then ${table.principalKind} = 'person'
            and jsonb_typeof(${table.connection}->'sessionId') = 'string'
            and jsonb_typeof(${table.connection}->'issuedAt') = 'number'
            and jsonb_typeof(${table.connection}->'expiresAt') = 'number'
          when 'key_pair' then ${table.principalKind} = 'service_account'
            and jsonb_typeof(${table.connection}->'expiresAt') = 'number'
          else false end, false)`,
    ),
    check(
      "query_result_link_principal_check",
      sql`${table.principalKind} in ('person', 'service_account')`,
    ),
    check(
      "query_result_link_retention_check",
      sql`${table.expiresAt} <= ${table.createdAt} + interval '15 minutes'`,
    ),
    foreignKey({
      name: "query_result_link_principal_fk",
      columns: [table.resultId, table.principalKind, table.principalId],
      foreignColumns: [
        queryResult.id,
        queryResult.principalKind,
        queryResult.principalId,
      ],
    }).onDelete("cascade"),
    index("query_result_link_result_idx").on(table.resultId),
  ],
);

// Bounded compiled evidence, correlated with audit_event by request_id.
export const queryExecution = pgTable(
  "query_execution",
  {
    requestId: uuid("request_id").primaryKey(),
    sql: text("sql").notNull(),
    gitSha: text("git_sha").notNull(),
    at: timestamp("at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      "query_execution_git_sha_check",
      sql`${table.gitSha} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'`,
    ),
    check(
      "query_execution_sql_bytes_check",
      sql`octet_length(${table.sql}) <= 262144`,
    ),
  ],
);

// Compiled SQL shared by api processes (services/compiled-sql-store.ts): SQL,
// its columns and what it was compiled from, never a decision, mask or row.
// anfra may run it without compiling it again, so a row counts only under a
// MAC the api alone can make; a row without one is compiled again. Only
// requests without row rules, as query_execution keeps; out of backups, like it.
export const compiledSql = pgTable(
  "compiled_sql",
  {
    key: text("key").notNull(),
    compiler: text("compiler").notNull(),
    dataset: text("dataset").notNull(),
    aql: text("aql").notNull(),
    input: jsonb("input"),
    semanticSourceDigest: text("semantic_source_digest").notNull(),
    utcDay: date("utc_day", { mode: "string" }).notNull(),
    sql: text("sql").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    /** The data source the SQL runs on: `serve`, the only one a project has. */
    dataSource: text("data_source"),
    /** The compile's columns as JSON text, exactly as the api MACs it. */
    columns: text("columns"),
    /** HMAC-SHA256 over the row, under a key derived from the masking key. */
    mac: text("mac"),
  },
  (table) => [
    primaryKey({ columns: [table.key, table.compiler] }),
    index("compiled_sql_used_at_idx").on(table.usedAt),
    check(
      "compiled_sql_shape_check",
      sql`${table.key} ~ '^[0-9a-f]{64}$' and ${table.semanticSourceDigest} ~ '^[0-9a-f]{64}$' and char_length(${table.compiler}) between 1 and 200 and char_length(${table.dataset}) between 1 and 200`,
    ),
    check(
      "compiled_sql_bytes_check",
      sql`octet_length(${table.sql}) <= 262144 and octet_length(${table.aql}) <= 65536 and (${table.input} is null or octet_length(${table.input}::text) <= 65536)`,
    ),
    check(
      "compiled_sql_run_check",
      sql`(${table.mac} is null or ${table.mac} ~ '^[0-9a-f]{64}$') and (${table.columns} is null or octet_length(${table.columns}) <= 65536) and (${table.dataSource} is null or char_length(${table.dataSource}) between 1 and 200)`,
    ),
  ],
);

// Kept query answers shared by api processes and kept across a restart
// (services/kept-answer-store.ts). A header row holds the SQL anfra ran and
// the columns it sent; a rows row holds one answer's rows, already masked for
// one mask set that unmasks no tag, under a MAC only the api can make. Only
// answers without row rules; out of backups, like compiled_sql.
export const keptAnswer = pgTable(
  "kept_answer",
  {
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    compiler: text("compiler").notNull(),
    runs: text("runs").notNull(),
    /** The header or rows as JSON text, exactly as the api wrote and MACs it. */
    body: text("body").notNull(),
    /** HMAC-SHA256 over the row, under a key derived from the masking key. */
    mac: text("mac").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    usedAt: timestamp("used_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.key, table.compiler] }),
    index("kept_answer_used_at_idx").on(table.usedAt),
    check(
      "kept_answer_shape_check",
      sql`${table.kind} in ('header', 'rows') and ${table.key} ~ '^[0-9a-f]{64}$' and char_length(${table.compiler}) between 1 and 200 and char_length(${table.runs}) <= 8192 and ${table.mac} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "kept_answer_bytes_check",
      sql`${table.bytes} >= 0 and ${table.bytes} <= 8388608 and octet_length(${table.body}) <= 8388608`,
    ),
  ],
);

// What each container said of its own secrets: their names, whether they are
// set, four characters where a reviewer allowed them, and dates. Never a value.
// Written only by secret_report_write (migration 0138), which takes the
// container from the login. api_rw reads all but the two marks; out of backups.
export const secretReport = pgTable(
  "secret_report",
  {
    container: text("container").primaryKey(),
    commit: text("commit").notNull(),
    /** A keyed 16-bit mark of the key behind every change mark. */
    keyMark: text("key_mark").notNull(),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "secret_report_shape_check",
      sql`${table.container} in ('api', 'jobs') and ${table.commit} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and ${table.keyMark} ~ '^[0-9a-f]{4}$'`,
    ),
  ],
);

export const secretReportItem = pgTable(
  "secret_report_item",
  {
    container: text("container")
      .notNull()
      .references(() => secretReport.container),
    name: text("name").notNull(),
    state: text("state").notNull(),
    hint: text("hint"),
    /** A keyed 16-bit mark of the value: it says only that a value changed.
     * A missing secret's is cleared when the key changes. */
    changeMark: text("change_mark"),
    /** When a report first carried this value; null for a value never seen. */
    since: timestamp("since", { withTimezone: true }),
    /** Whether a report saw the change; else the value may be older. */
    sinceExact: boolean("since_exact").notNull(),
    /** When the marks' key changed, so a change could not be seen. */
    maybeSince: timestamp("maybe_since", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.container, table.name] }),
    check(
      "secret_report_item_shape_check",
      sql`${table.name} ~ '^[A-Z][A-Z0-9_]*$' and char_length(${table.name}) <= 200 and ${table.state} in ('set', 'missing') and (${table.hint} is null or (${table.state} = 'set' and ${table.hint} ~ '^[A-Za-z0-9_-]{4}$')) and (${table.changeMark} is null or ${table.changeMark} ~ '^[0-9a-f]{4}$')`,
    ),
    check(
      "secret_report_item_dates_check",
      sql`(${table.changeMark} is null or ${table.since} is not null) and (${table.state} = 'missing' or ${table.changeMark} is not null or ${table.since} is null) and (${table.since} is not null or (not ${table.sinceExact} and ${table.maybeSince} is null))`,
    ),
  ],
);

export const syncVerification = pgTable(
  "sync_verification",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repository: text("repository").notNull(),
    branch: text("branch").notNull(),
    gitSha: text("git_sha").notNull(),
    definitionDigest: text("definition_digest").notNull(),
    ownershipDigest: text("ownership_digest").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    isCurrent: boolean("is_current").notNull(),
    auditId: bigint("audit_id", { mode: "number" })
      .notNull()
      .unique()
      .references(() => auditEvent.id),
  },
  (table) => [
    uniqueIndex("sync_verification_current_uidx")
      .on(table.isCurrent)
      .where(sql`${table.isCurrent}`),
    check(
      "sync_verification_binding_check",
      sql`${table.repository} ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' and ${table.branch} ~ '^[A-Za-z0-9_./-]{1,255}$' and ${table.gitSha} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' and ${table.definitionDigest} ~ '^[0-9a-f]{64}$' and ${table.ownershipDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "sync_verification_expiry_check",
      sql`isfinite(${table.verifiedAt}) and isfinite(${table.expiresAt}) and ${table.expiresAt} >= ${table.verifiedAt} and ${table.expiresAt} <= ${table.verifiedAt}+interval '300 seconds' and (not ${table.isCurrent} or ${table.expiresAt} > ${table.verifiedAt})`,
    ),
  ],
);

export const syncAdmission = pgTable(
  "sync_admission",
  {
    id: boolean("id").primaryKey().default(true),
    lastAdmittedAt: timestamp("last_admitted_at", { withTimezone: true }),
  },
  (table) => [check("sync_admission_id_check", sql`${table.id}`)],
);

export const syncAuthorizationRequest = pgTable(
  "sync_authorization_request",
  {
    id: uuid("id").primaryKey(),
    syncName: text("sync_name").notNull(),
    sourceRunId: uuid("source_run_id")
      .notNull()
      .references(() => run.id),
    invocationRunId: uuid("invocation_run_id")
      .notNull()
      .references(() => run.id),
    definitionDigest: text("definition_digest").notNull(),
    ordinal: integer("ordinal").notNull(),
    operation: text("operation").notNull(),
    rows: integer("rows").notNull(),
    bytes: integer("bytes").notNull(),
    requests: integer("requests").notNull(),
    callbackRequests: integer("callback_requests").notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** A refused request's policy tag refusal, which jobs reads through sync_refusal. */
    refusal: jsonb("refusal"),
  },
  (table) => [
    uniqueIndex("sync_request_active_uidx")
      .on(sql`(true)`)
      .where(sql`${table.completedAt} is null`),
    uniqueIndex("sync_grant_ordinal_uidx").on(
      table.invocationRunId,
      table.operation,
      table.ordinal,
    ),
    check(
      "sync_request_metadata_check",
      sql`${table.syncName} ~ '^[a-z][a-z0-9_]{0,62}$' and ${table.definitionDigest} ~ '^[0-9a-f]{64}$' and octet_length(${table.syncName})+octet_length(${table.definitionDigest})+128 <= 16384 and ${table.ordinal} between 0 and 1000000 and ${table.operation} in ('read','preview','send','discard') and ${table.rows} between 0 and 2000 and ${table.bytes} between 0 and 524288 and ${table.requests} between 0 and 32 and ${table.callbackRequests} between 0 and 32 and (${table.operation}!='send' or (${table.rows} <= 100 and ${table.bytes} <= 32768 and ${table.requests}=1 and ${table.callbackRequests}=1)) and (${table.operation}!='discard' or (${table.rows}=0 and ${table.bytes}=0 and ${table.requests}=0 and ${table.callbackRequests}=0))`,
    ),
    check(
      "sync_request_deadline_check",
      sql`isfinite(${table.admittedAt}) and ${table.deadline}=${table.admittedAt}+interval '2 seconds'`,
    ),
    check(
      "sync_request_refusal_check",
      sql`${table.refusal} is null or (${table.completedAt} is not null and jsonb_typeof(${table.refusal})='object' and ${table.refusal} - array['code','field','value'] = '{}'::jsonb and coalesce(${table.refusal}->>'code','') in ('sync.unmask_refused','sync.field_denied','sync.key_masked','policy_tags.lineage_untagged','sync.snapshot_unavailable') and jsonb_typeof(${table.refusal}->'field')='string' and length(${table.refusal}->>'field') <= 256 and jsonb_typeof(${table.refusal}->'value')='string' and length(${table.refusal}->>'value') <= 256)`,
    ),
  ],
);

export const syncGrant = pgTable(
  "sync_grant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id")
      .notNull()
      .unique()
      .references(() => syncAuthorizationRequest.id),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => syncVerification.id),
    auditId: bigint("audit_id", { mode: "number" })
      .notNull()
      .unique()
      .references((): AnyPgColumn => auditEvent.id),
    principal: text("principal").notNull(),
    fields: text("fields").array().notNull(),
    origin: text("origin").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    limits: jsonb("limits").notNull(),
    // Column to mask the sender applies; a column it does not name is sent
    // in the clear (sync_masks_valid, migration 0093).
    masks: jsonb("masks")
      .notNull()
      .default(sql`'{}'::jsonb`),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "sync_grant_scope_check",
      sql`${table.principal} ~ '^[a-z][a-z0-9_]{0,62}$' and ${table.manifestDigest} ~ '^[0-9a-f]{64}$' and case when array_ndims(${table.fields})=1 then cardinality(${table.fields}) >= 1 and cardinality(${table.fields}) <= 128 and array_position(${table.fields},null::text) is null and array_position(${table.fields},'') is null and octet_length(${table.fields}::text)<=8192 else false end and ${table.origin} ~ '^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?[.][a-z]{2,63}$'`,
    ),
    check(
      "sync_grant_limits_check",
      sql`public.sync_limits_valid(${table.limits})`,
    ),
    check(
      "sync_grant_masks_check",
      sql`public.sync_masks_valid(${table.masks},${table.fields})`,
    ),
    check(
      "sync_grant_expiry_check",
      sql`isfinite(${table.issuedAt}) and isfinite(${table.expiresAt}) and ${table.expiresAt} > ${table.issuedAt} and ${table.expiresAt} <= ${table.issuedAt}+interval '150 seconds'`,
    ),
    check(
      "sync_grant_consumption_check",
      sql`(${table.consumedAt} is null or (${table.consumedAt} >= ${table.issuedAt} and ${table.consumedAt} < ${table.expiresAt})) and (${table.releasedAt} is null or (${table.consumedAt} is not null and ${table.releasedAt} >= ${table.consumedAt} and ${table.releasedAt} < ${table.expiresAt}))`,
    ),
  ],
);

export const syncQuota = pgTable(
  "sync_quota",
  {
    invocationRunId: uuid("invocation_run_id")
      .primaryKey()
      .references(() => run.id),
    readGrantId: uuid("read_grant_id")
      .notNull()
      .unique()
      .references(() => syncGrant.id),
    syncName: text("sync_name").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    reservedBytes: integer("reserved_bytes").notNull(),
    attemptedBytes: integer("attempted_bytes").notNull().default(0),
    attemptedRequests: integer("attempted_requests").notNull().default(0),
  },
  (table) => [
    index("sync_quota_window_idx").on(table.syncName, table.startedAt),
    check(
      "sync_quota_bounds_check",
      sql`isfinite(${table.startedAt}) and ${table.deadline} > ${table.startedAt} and ${table.deadline} <= ${table.startedAt}+interval '600 seconds' and ${table.reservedBytes} between 0 and 524288 and ${table.attemptedBytes} between 0 and 1048576 and ${table.attemptedRequests} between 0 and 32`,
    ),
  ],
);

/**
 * The authenticated caller of a manual or preview sync, written only by
 * sync_enqueue_manual with its job request. requested_by stays display text.
 */
export const syncCaller = pgTable(
  "sync_caller",
  {
    jobRequestId: uuid("job_request_id")
      .primaryKey()
      .references(() => jobRequest.id),
    syncName: text("sync_name").notNull(),
    sourceRunId: uuid("source_run_id")
      .notNull()
      .references(() => run.id),
    mode: text("mode").notNull(),
    selection: text("selection").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    via: text("via").notNull(),
    connection: jsonb("connection").$type<Connection>().notNull(),
    address: text("address"),
    invocationRunId: uuid("invocation_run_id").references(() => run.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("sync_caller_invocation_uidx")
      .on(table.invocationRunId)
      .where(sql`${table.invocationRunId} is not null`),
    check(
      "sync_caller_binding_check",
      sql`${table.syncName} ~ '^[a-z][a-z0-9_]{0,62}$' and ${table.mode} in ('run','resume','preview','discard') and ${table.selection} in ('served','named') and ${table.via} in ('browser','api','cli') and octet_length(${table.principalId}) between 1 and 256 and (${table.address} is null or octet_length(${table.address}) <= 64) and (${table.mode} not in ('preview','discard') or ${table.principalKind}='person')`,
    ),
    check(
      "sync_caller_connection_check",
      sql`octet_length(${table.connection}::text) <= 1024 and coalesce(jsonb_typeof(${table.connection}->'id')='string' and ${table.connection}->>'id'<>'' and case ${table.connection}->>'kind' when 'session' then ${table.principalKind}='person' when 'api_key' then ${table.principalKind}='service_account' when 'oauth' then ${table.principalKind}='person' and jsonb_typeof(${table.connection}->'sessionId')='string' and jsonb_typeof(${table.connection}->'issuedAt')='number' and jsonb_typeof(${table.connection}->'expiresAt')='number' when 'key_pair' then ${table.principalKind}='service_account' and jsonb_typeof(${table.connection}->'expiresAt')='number' else false end,false)`,
    ),
    check(
      "sync_caller_expiry_check",
      sql`isfinite(${table.createdAt}) and ${table.expiresAt} > ${table.createdAt} and ${table.expiresAt} <= ${table.createdAt}+interval '20 minutes'`,
    ),
  ],
);

/**
 * Every record type the project declares, written by the migrator at deploy
 * from the pages catalog. The record_version trigger checks fields against
 * these declarations (rule 3). A type no longer declared is retired.
 */
export const recordType = pgTable(
  "record_type",
  {
    name: text("name").primaryKey(),
    entity: text("entity"),
    key: text("key"),
    attach: jsonb("attach"),
    fields: jsonb("fields").notNull(),
    edit: text("edit").notNull(),
    roles: text("roles")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    publish: boolean("publish").notNull().default(false),
    deployedAt: timestamp("deployed_at", { withTimezone: true }).notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "record_type_edit_check",
      sql`${table.edit} in ('own','role','none','owner')`,
    ),
    check(
      "record_type_target_check",
      sql`(${table.key} is null) <> (${table.attach} is null) and (${table.entity} is null) = (${table.key} is null)`,
    ),
    check(
      "record_type_fields_check",
      sql`jsonb_typeof(${table.fields}) = 'array'`,
    ),
  ],
);

/** One record of a declared type and what it is attached to. Its fields are versions. */
export const record = pgTable(
  "record",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type")
      .notNull()
      .references(() => recordType.name),
    entityKey: text("entity_key"),
    attachMetric: text("attach_metric"),
    attachFrom: date("attach_from"),
    attachTo: date("attach_to"),
    /** The grain of a period record: attach_from and attach_to are its first and last day. */
    attachGrain: text("attach_grain"),
    narrow: jsonb("narrow")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdBy: text("created_by").notNull(),
    createdByKind: text("created_by_kind").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** The transaction that wrote the row. A backfill reads it to tell its own batch from a closed target. */
    writtenXact: xid8("written_xact")
      .notNull()
      .default(sql`pg_catalog.pg_current_xact_id()`),
  },
  (table) => [
    index("record_type_entity_key_idx").on(table.type, table.entityKey),
    index("record_type_attach_idx").on(
      table.type,
      table.attachMetric,
      table.attachFrom,
    ),
    check(
      "record_grain_check",
      sql`${table.attachGrain} in ('day','week','month','quarter','year')`,
    ),
    check(
      "record_bounds_check",
      sql`length(${table.entityKey}) <= 1024 and length(${table.attachMetric}) <= 256 and jsonb_typeof(${table.narrow}) = 'object' and octet_length(${table.narrow}::text) <= 4096 and length(${table.createdBy}) between 1 and 256 and ${table.createdByKind} in ('person','service_account')`,
    ),
  ],
);

/** Every version of a record. The current one has the highest version. */
export const recordVersion = pgTable(
  "record_version",
  {
    recordId: uuid("record_id")
      .notNull()
      .references(() => record.id),
    version: integer("version").notNull(),
    fields: jsonb("fields").notNull(),
    hidden: boolean("hidden").notNull().default(false),
    author: text("author").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.recordId, table.version] }),
    check(
      "record_version_bounds_check",
      sql`${table.version} >= 1 and octet_length(${table.fields}::text) <= 65536 and length(${table.author}) between 1 and 256`,
    ),
  ],
);

/*
 * One row per published record type that changed since the stack started
 * counting. A trigger on record_version raises version in the writer's own
 * transaction; the build worker reads it and asks for one records_refresh run
 * once a type has been quiet for two seconds, then sets requested_version
 * (docs/decisions/budgets.md, "A saved target is served in minutes").
 */
export const recordPublishChange = pgTable(
  "record_publish_change",
  {
    type: text("type").primaryKey(),
    version: bigint("version", { mode: "number" }).notNull(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull(),
    requestedVersion: bigint("requested_version", { mode: "number" })
      .notNull()
      .default(0),
    servedVersion: bigint("served_version", { mode: "number" })
      .notNull()
      .default(0),
  },
  (table) => [
    check(
      "record_publish_change_version_check",
      sql`${table.version} >= 1 and ${table.requestedVersion} >= 0 and ${table.requestedVersion} <= ${table.version} and ${table.servedVersion} >= 0 and ${table.servedVersion} <= ${table.version} and length(${table.type}) <= 256`,
    ),
  ],
);

// The grant migration owns the security barrier and the filtered projection.
export const recordPublished = pgView("record_published", {
  id: uuid("id").notNull(),
  type: text("type").notNull(),
  entityKey: text("entity_key"),
  fields: jsonb("fields").notNull(),
  author: text("author").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  attachMetric: text("attach_metric"),
  periodStart: date("period_start"),
  periodEnd: date("period_end"),
  grain: text("grain"),
  splitDimension: text("split_dimension"),
  splitValue: text("split_value"),
}).existing();

export const pagePreview = pgTable(
  "page_preview",
  {
    pagePath: text("page_path").notNull(),
    role: text("role").notNull(),
    theme: text("theme").notNull(),
    png: bytea("png").notNull(),
    catalogDatasets: text("catalog_datasets").array(),
    sha256: text("sha256").notNull(),
    renderedAt: timestamp("rendered_at", { withTimezone: true }).notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id),
  },
  (table) => [
    primaryKey({ columns: [table.pagePath, table.role, table.theme] }),
    check(
      "page_preview_catalog_datasets_check",
      sql`cardinality(${table.catalogDatasets})<=4096 and octet_length(${table.catalogDatasets}::text)<=262144`,
    ),
    check("page_preview_theme_check", sql`${table.theme} in ('light', 'dark')`),
    check(
      "page_preview_path_check",
      sql`${table.pagePath} <> '' and strpos(${table.pagePath}, '..') = 0 and ${table.pagePath} !~ '[\\\\\\x01-\\x1f\\x7f-\\u009f]' and ${table.pagePath} !~ '(^|/)[.]?(/|$)'`,
    ),
    check("page_preview_role_check", sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`),
    check("page_preview_sha256_check", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "page_preview_digest_check",
      sql`${table.sha256} = encode(sha256(${table.png}), 'hex')`,
    ),
    check(
      "page_preview_signature_check",
      sql`substring(${table.png} from 1 for 8) = decode('89504e470d0a1a0a', 'hex')`,
    ),
    check(
      "page_preview_rendered_at_check",
      sql`isfinite(${table.renderedAt}) and ${table.renderedAt} >= timestamptz '0001-01-01 00:00:00+00' and ${table.renderedAt} <= now() + interval '1 hour'`,
    ),
    check(
      "page_preview_size_check",
      sql`octet_length(${table.png}) <= ${REPORT_PREVIEW_MAX_BYTES}`.inlineParams(),
    ),
  ],
);
export const pagePreviewCatalogScope = pgTable(
  "page_preview_catalog_scope",
  {
    tokenDigest: bytea("token_digest").primaryKey(),
    catalogDatasets: text("catalog_datasets").array().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "page_preview_catalog_scope_digest_check",
      sql`octet_length(${table.tokenDigest})=32`,
    ),
    check(
      "page_preview_catalog_scope_datasets_check",
      sql`cardinality(${table.catalogDatasets})<=4096 and octet_length(${table.catalogDatasets}::text)<=262144`,
    ),
    index("page_preview_catalog_scope_expiry").on(table.expiresAt),
  ],
);
// The street map tiles of the places the project's pages name, fetched by the
// map_tiles job (docs/decisions/map_tiles.md). One set at a time: the job
// replaces it in one transaction. Public OpenStreetMap data, out of backups: a
// restored database has none and the job fetches it again.
export const mapTileSet = pgTable(
  "map_tile_set",
  {
    version: text("version").primaryKey(),
    /** The places and format the set was cut for; another one asks for a new set. */
    placesDigest: text("places_digest").notNull(),
    /** The archive's day, YYYYMMDD. */
    build: text("build").notNull(),
    areas: jsonb("areas").notNull(),
    names: jsonb("names").notNull(),
    tiles: integer("tiles").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    runId: uuid("run_id")
      .notNull()
      .references(() => run.id),
  },
  (table) => [
    uniqueIndex("map_tile_set_one_uidx").on(sql`(true)`),
    check(
      "map_tile_set_shape_check",
      sql`${table.version} ~ '^[0-9a-f]{16,64}$' and ${table.placesDigest} ~ '^[0-9a-f]{64}$' and ${table.build} ~ '^[0-9]{8}$' and ${table.tiles} > 0 and ${table.bytes} > 0`,
    ),
    check(
      "map_tile_set_lists_check",
      sql`jsonb_typeof(${table.areas}) = 'array' and octet_length(${table.areas}::text) <= 1048576 and jsonb_typeof(${table.names}) = 'array' and octet_length(${table.names}::text) <= 1048576`,
    ),
  ],
);
export const mapTile = pgTable(
  "map_tile",
  {
    version: text("version")
      .notNull()
      .references(() => mapTileSet.version, { onDelete: "cascade" }),
    z: smallint("z").notNull(),
    x: integer("x").notNull(),
    y: integer("y").notNull(),
    /** The tile as the archive holds it, gzip; STORAGE EXTERNAL in the migration. */
    data: bytea("data").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.version, table.z, table.x, table.y] }),
    check(
      "map_tile_place_check",
      sql`${table.z} >= 0 and ${table.z} <= 15 and ${table.x} >= 0 and ${table.x} <= (1 << ${table.z}) - 1 and ${table.y} >= 0 and ${table.y} <= (1 << ${table.z}) - 1`,
    ),
    check(
      "map_tile_data_check",
      sql`octet_length(${table.data}) >= 1 and octet_length(${table.data}) <= 1048576 and substring(${table.data} from 1 for 2) = decode('1f8b', 'hex')`,
    ),
  ],
);
export const metricOwner = pgTable(
  "metric_owner",
  {
    metricKey: text("metric_key").primaryKey(),
    email: text("email").notNull(),
    assignedBy: text("assigned_by").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
  },
  (table) => [
    check(
      "metric_owner_key_check",
      sql`length(${table.metricKey}) <= 200 and ${table.metricKey} ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'`,
    ),
    check(
      "metric_owner_email_check",
      sql`${table.email} = public.access_fold(${table.email}) and public.access_valid_matcher(${table.email},null,null)`,
    ),
    check("metric_owner_revision_check", sql`${table.revision} > 0`),
  ],
);

export const metricFollower = pgTable(
  "metric_follower",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    metricKey: text("metric_key").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.metricKey] }),
    check(
      "metric_follower_key_check",
      sql`length(${table.metricKey}) <= 200 and ${table.metricKey} ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'`,
    ),
  ],
);

export const personTitle = pgTable(
  "person_title",
  {
    email: text("email").primaryKey(),
    title: text("title").notNull(),
    setBy: text("set_by").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
  },
  (table) => [
    check(
      "person_title_email_check",
      sql`${table.email} = public.access_fold(${table.email}) and public.access_valid_matcher(${table.email},null,null)`,
    ),
    check(
      "person_title_title_check",
      sql`public.curation_valid_heading(${table.title})`,
    ),
    check("person_title_revision_check", sql`${table.revision} > 0`),
  ],
);

/**
 * A stored alert condition: a change, or a threshold that may carry a second
 * bound. above and below exclude their value; at_most and at_least include
 * theirs. A far bound is only valid with its own key, as a number on the right
 * side of it, and the condition holds nothing else.
 */
const alertConditionCheck = (condition: SQL | AnyPgColumn) => {
  const band = (key: string, far: string, order: string) => sql`(
      jsonb_typeof(${condition}->${sql.raw(`'${key}'`)})='number' and (
        ${condition}=jsonb_build_object(${sql.raw(`'${key}'`)},${condition}->${sql.raw(`'${key}'`)}) or
        case when jsonb_typeof(${condition}->${sql.raw(`'${far}'`)})='number' then
          ${condition}=jsonb_build_object(${sql.raw(`'${key}'`)},${condition}->${sql.raw(`'${key}'`)},${sql.raw(`'${far}'`)},${condition}->${sql.raw(`'${far}'`)}) and
          (${condition}->>${sql.raw(`'${far}'`)})::numeric ${sql.raw(order)} (${condition}->>${sql.raw(`'${key}'`)})::numeric
        else false end))`;
  return sql`octet_length(${condition}::text)<=256 and (
      ${band("above", "at_most", ">")} or
      ${band("below", "at_least", "<")} or
      (jsonb_typeof(${condition}->'change')='string' and ${condition}->>'change' ~ '^[+±-][0-9]+([.][0-9]+)?%$' and
      ${condition}->>'against' in ('prior_period','prior_year') and
      ${condition}=jsonb_build_object('change',${condition}->'change','against',${condition}->'against'))
    ) is true`;
};

/**
 * A personal or team alert's filters: at most 5 entries of exactly `field`, a
 * `model.field` of at most 200 characters, named once, and `values`, 1 to 20
 * distinct scalars, strings of 1 to 200 characters with no control character.
 * `alert_filters_valid` (migration 0143) refuses every row the API cannot read.
 */
const alertFiltersCheck = (filters: AnyPgColumn) =>
  sql`public.alert_filters_valid(${filters})`;
/** A personal or team alert's one breakdown, a `model.field`, or none. */
const alertBreakdownCheck = (breakdown: AnyPgColumn) =>
  sql`${breakdown} is null or public.alert_field_valid(${breakdown})`;
/** At most `count` emails and Slack messages per day, week or month, or no limit. */
const alertMaxMessagesCheck = (limit: AnyPgColumn) =>
  sql`${limit} is null or public.alert_max_messages_valid(${limit})`;

export const personalAlertRule = pgTable(
  "personal_alert_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    metric: text("metric").notNull(),
    condition: jsonb("condition").notNull(),
    grain: text("grain").notNull(),
    severity: text("severity").notNull(),
    filters: jsonb("filters").notNull().default([]),
    breakdown: text("breakdown"),
    maxMessages: jsonb("max_messages"),
    enabled: boolean("enabled").notNull().default(true),
    revision: uuid("revision").notNull().defaultRandom(),
    // When it last started over. Only alert_rule_reset of 0149 sets it.
    resetAt: timestamp("reset_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("personal_alert_rule_owner").on(table.userId),
    check(
      "personal_alert_rule_label",
      sql`char_length(${table.label}) >= 1 and char_length(${table.label}) <= 120 and btrim(${table.label})=${table.label} and ${table.label} !~ '[[:cntrl:]]'`,
    ),
    check(
      "personal_alert_rule_metric",
      sql`${table.metric} ~ '^[A-Za-z_][A-Za-z0-9_]*[.][A-Za-z_][A-Za-z0-9_]*$' and octet_length(${table.metric})<=256`,
    ),
    check(
      "personal_alert_rule_grain",
      sql`${table.grain} in ('day','week','month')`,
    ),
    check(
      "personal_alert_rule_severity",
      sql`${table.severity} in ('info','warning','critical')`,
    ),
    check(
      "personal_alert_rule_condition",
      alertConditionCheck(table.condition),
    ),
    check("personal_alert_rule_filters", alertFiltersCheck(table.filters)),
    check(
      "personal_alert_rule_breakdown",
      alertBreakdownCheck(table.breakdown),
    ),
    check(
      "personal_alert_rule_max_messages",
      alertMaxMessagesCheck(table.maxMessages),
    ),
  ],
);

/**
 * A person's saved filters of one dashboard page, under a name. Only the owner
 * lists or deletes it; the constraints are the only validator of a view.
 */
export const savedView = pgTable(
  "saved_view",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    pagePath: text("page_path").notNull(),
    name: text("name").notNull(),
    searchParams: jsonb("search_params").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("saved_view_owner_page_name").on(
      table.userId,
      table.pagePath,
      table.name,
    ),
    check(
      "saved_view_name",
      sql`char_length(${table.name}) >= 1 and char_length(${table.name}) <= 60 and btrim(${table.name})=${table.name} and ${table.name} !~ '[[:cntrl:]]'`,
    ),
    check(
      "saved_view_page_path",
      sql`char_length(${table.pagePath}) >= 1 and char_length(${table.pagePath}) <= 512 and ${table.pagePath} !~ '[[:cntrl:]\\\\]' and ('/'||${table.pagePath}||'/') !~ '/([.]{1,2})?/'`,
    ),
    check(
      "saved_view_search_params",
      sql`jsonb_typeof(${table.searchParams})='object' and octet_length(${table.searchParams}::text)<=4096 and jsonb_path_exists(${table.searchParams},'strict $.*?(@.type() != "string" && @.type() != "array")'::jsonpath,'{}',true) is false and jsonb_path_exists(${table.searchParams},'strict $.*?(@.type() == "array")[*]?(@.type() != "string")'::jsonpath,'{}',true) is false`,
    ),
  ],
);

export const teamAlertRule = pgTable(
  "team_alert_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    role: text("role").notNull(),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    label: text("label").notNull(),
    metric: text("metric").notNull(),
    condition: jsonb("condition").notNull(),
    grain: text("grain").notNull(),
    severity: text("severity").notNull(),
    filters: jsonb("filters").notNull().default([]),
    breakdown: text("breakdown"),
    maxMessages: jsonb("max_messages"),
    enabled: boolean("enabled").notNull().default(true),
    revision: uuid("revision").notNull().defaultRandom(),
    // When it last started over. Only alert_rule_reset of 0149 sets it.
    resetAt: timestamp("reset_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("team_alert_rule_role").on(table.role),
    check("team_alert_rule_role", sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`),
    check(
      "team_alert_rule_label",
      sql`char_length(${table.label}) >= 1 and char_length(${table.label}) <= 120 and btrim(${table.label})=${table.label} and ${table.label} !~ '[[:cntrl:]]'`,
    ),
    check(
      "team_alert_rule_metric",
      sql`${table.metric} ~ '^[A-Za-z_][A-Za-z0-9_]*[.][A-Za-z_][A-Za-z0-9_]*$' and octet_length(${table.metric})<=256`,
    ),
    check(
      "team_alert_rule_grain",
      sql`${table.grain} in ('day','week','month')`,
    ),
    check(
      "team_alert_rule_severity",
      sql`${table.severity} in ('info','warning','critical')`,
    ),
    check("team_alert_rule_condition", alertConditionCheck(table.condition)),
    check("team_alert_rule_filters", alertFiltersCheck(table.filters)),
    check("team_alert_rule_breakdown", alertBreakdownCheck(table.breakdown)),
    check(
      "team_alert_rule_max_messages",
      alertMaxMessagesCheck(table.maxMessages),
    ),
  ],
);

export const teamAlertEditorSet = pgTable(
  "team_alert_editor_set",
  {
    role: text("role").primaryKey(),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "team_alert_editor_set_role",
      sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`,
    ),
    check("team_alert_editor_set_revision", sql`${table.revision}>0`),
  ],
);
export const teamAlertEditor = pgTable(
  "team_alert_editor",
  {
    role: text("role").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    addedBy: text("added_by").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.role, table.userId] }),
    check("team_alert_editor_role", sql`${table.role} ~ '^[a-z][a-z0-9_]*$'`),
  ],
);
export const teamAlertMute = pgTable(
  "team_alert_mute",
  {
    ruleId: uuid("rule_id")
      .notNull()
      .references(() => teamAlertRule.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    mutedAt: timestamp("muted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.ruleId, table.userId] })],
);
export const teamAlertChange = pgTable(
  "team_alert_change",
  {
    id: bigint("id", { mode: "bigint" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    ruleId: uuid("rule_id").notNull(),
    role: text("role").notNull(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("team_alert_change_rule").on(table.ruleId, table.id),
    check(
      "team_alert_change_action",
      sql`${table.action} in ('create','update','pause','resume','delete')`,
    ),
    check(
      "team_alert_change_snapshots",
      sql`(${table.before} is null or octet_length(${table.before}::text)<=8192) and (${table.after} is null or octet_length(${table.after}::text)<=8192)`,
    ),
  ],
);

/**
 * The one rule a saved, pinned, asked-about or counted target follows, per
 * kind: a qualified metric name, a page path, a report path, or a catalog
 * name (dataset, dbt model, term, source) without its `kind:` prefix. A view
 * pin's target is its saved view's id. Inlined into every CHECK that names a
 * target, and into usage_rollup's filter, so restore needs no extra function.
 */
function resourceTargetCheck(kind: AnyPgColumn, target: AnyPgColumn): SQL {
  return sql`char_length(${target}) >= 1 and char_length(${target}) <= 1024 and ${target} !~ '[[:cntrl:]\\\\]' and case ${kind}
    when 'metric' then char_length(${target}) <= 200 and ${target} ~ '^[A-Za-z0-9_.-]{1,128}[.][A-Za-z0-9_.-]{1,128}$'
    when 'page' then ${target} !~ '(^|/)([.]{1,2})?(/|$)'
    when 'report' then ${target} like '%.html' and strpos(${target}, '..') = 0 and ${target} !~ '(^|/)[.]?(/|$)'
    when 'dataset' then ${target} ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'model' then ${target} ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'term' then ${target} ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'source' then ${target} ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    when 'view' then ${target} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    else false end`;
}

/**
 * A person's pins on their home (docs/specs/2026-11-30-catalog-filters-and-home.md,
 * H2). The deferrable pin_position_key, the pin_limit cap and the
 * pin_view_owner rule are in 0103's hand-written SQL.
 */
export const pin = pgTable(
  "pin",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    position: integer("position").notNull(),
    savedViewId: uuid("saved_view_id").references(() => savedView.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "pin_pkey",
      columns: [table.userId, table.kind, table.target],
    }),
    check(
      "pin_kind_check",
      sql`${table.kind} in ('metric','page','report','dataset','model','term','source','view')`,
    ),
    check("pin_target_check", resourceTargetCheck(table.kind, table.target)),
    check("pin_position_check", sql`${table.position} >= 0`),
    check(
      "pin_view_check",
      sql`(${table.kind} = 'view') = (${table.savedViewId} is not null) and (${table.savedViewId} is null or ${table.target} = ${table.savedViewId}::text)`,
    ),
    index("pin_saved_view_idx")
      .on(table.savedViewId)
      .where(sql`${table.savedViewId} is not null`),
  ],
);

/**
 * What a person last opened, for the home's Recent (home spec H3): one row
 * per target, moved to now on each visit. The SPA records a visit when a
 * resource page settles; reads, previews, MCP and impersonation never write
 * one. The recent_visit_trim trigger in 0110's hand-written SQL keeps each
 * person's newest 30.
 */
export const recentVisit = pgTable(
  "recent_visit",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "recent_visit_pkey",
      columns: [table.userId, table.kind, table.target],
    }),
    check(
      "recent_visit_kind_check",
      sql`${table.kind} in ('metric','page','report','dataset','model','term','source')`,
    ),
    check(
      "recent_visit_target_check",
      resourceTargetCheck(table.kind, table.target),
    ),
    index("recent_visit_user_at_idx").on(table.userId, table.at),
  ],
);

/**
 * A person's choices for their home (home spec H1): which kinds Needs
 * attention holds. One row per person; no row means the default.
 */
export const homePreference = pgTable(
  "home_preference",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    attention: text("attention")
      .array()
      .notNull()
      .default(sql`'{alerts,data_health}'::text[]`),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "home_preference_attention_check",
      sql`${table.attention} <@ array['alerts','data_health','no_description','budget_missing']::text[] and cardinality(${table.attention}) <= 4 and array_position(${table.attention}, null) is null`,
    ),
  ],
);

/**
 * A person's folders of saved things, three deep. Names are unique within a
 * parent, the top level included. Deleting a folder that still holds folders
 * or items is refused: the service moves them to its parent first.
 */
export const savedFolder = pgTable(
  "saved_folder",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => savedFolder.id, {
      onDelete: "restrict",
    }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("saved_folder_name_key")
      .on(table.userId, table.parentId, table.name)
      .nullsNotDistinct(),
    check(
      "saved_folder_name_check",
      sql`char_length(${table.name}) >= 1 and char_length(${table.name}) <= 60 and btrim(${table.name})=${table.name} and ${table.name} !~ '[[:cntrl:]]'`,
    ),
    check("saved_folder_position_check", sql`${table.position} >= 0`),
    index("saved_folder_parent_idx").on(table.parentId),
  ],
);

/**
 * One saved thing of a person, at the top level or in one of their folders,
 * in the order they put it (docs/specs/2026-12-10-your-space.md, Y1 and Y4).
 * A block is one block of a page: its target is a UUID the api makes, and it
 * keeps the page, the place the person saw it at, the key that finds it again
 * and the page filters it reads with (null: the page's defaults).
 */
export const savedItem = pgTable(
  "saved_item",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    target: text("target").notNull(),
    folderId: uuid("folder_id").references(() => savedFolder.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    position: integer("position").notNull().default(0),
    name: text("name"),
    pagePath: text("page_path"),
    blockPlace: text("block_place"),
    blockKey: text("block_key"),
    filters: jsonb("filters"),
  },
  (table) => [
    primaryKey({
      name: "saved_item_pkey",
      columns: [table.userId, table.kind, table.target],
    }),
    check(
      "saved_item_kind_check",
      sql`${table.kind} in ('metric','page','report','dataset','model','term','source','block')`,
    ),
    check(
      "saved_item_target_check",
      sql`(${table.kind} = 'block' and ${table.target} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') or (${resourceTargetCheck(table.kind, table.target)})`,
    ),
    check("saved_item_position_check", sql`${table.position} >= 0`),
    check(
      "saved_item_name_check",
      sql`${table.name} is null or (char_length(${table.name}) >= 1 and char_length(${table.name}) <= 60 and btrim(${table.name})=${table.name} and ${table.name} !~ '[[:cntrl:]]')`,
    ),
    check(
      "saved_item_block_check",
      sql`(${table.kind} = 'block') = (${table.pagePath} is not null and ${table.blockPlace} is not null and ${table.blockKey} is not null)
        and (${table.kind} = 'block' or ${table.filters} is null)
        and (${table.pagePath} is null or (char_length(${table.pagePath}) >= 1 and char_length(${table.pagePath}) <= 512 and ${table.pagePath} !~ '[[:cntrl:]\\\\]' and ('/'||${table.pagePath}||'/') !~ '/([.]{1,2})?/'))
        and (${table.blockPlace} is null or ${table.blockPlace} ~ '^[0-9]{1,4}[.][0-9]{1,4}$')
        and (${table.blockKey} is null or ${table.blockKey} ~ '^[0-9a-f]{64}$')
        and (${table.filters} is null or (jsonb_typeof(${table.filters}) = 'object' and octet_length(${table.filters}::text) <= 8192))`,
    ),
    index("saved_item_folder_idx").on(table.folderId),
  ],
);

/**
 * A question on one resource, routed to a person, a team or the admins.
 * status follows the answers through the answer_status trigger; the api
 * holds no UPDATE on it.
 */
export const question = pgTable(
  "question",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    resourceKind: text("resource_kind").notNull(),
    resourceKey: text("resource_key").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    askedBy: text("asked_by").references(() => user.id, {
      onDelete: "set null",
    }),
    askedVia: text("asked_via").notNull(),
    askedClient: text("asked_client"),
    assigneeKind: text("assignee_kind").notNull(),
    assignee: text("assignee"),
    status: text("status").notNull().default("open"),
    docsState: text("docs_state").notNull().default("none"),
    docsClosedBy: text("docs_closed_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "question_resource_kind_check",
      sql`${table.resourceKind} in ('metric','dataset','page','report')`,
    ),
    check(
      "question_resource_key_check",
      resourceTargetCheck(table.resourceKind, table.resourceKey),
    ),
    check(
      "question_title_check",
      sql`char_length(${table.title}) >= 1 and char_length(${table.title}) <= 200 and btrim(${table.title})=${table.title} and ${table.title} !~ '[[:cntrl:]\\u202a-\\u202e\\u2066-\\u2069]'`,
    ),
    check(
      "question_body_check",
      sql`${table.body} is null or (char_length(${table.body}) >= 1 and char_length(${table.body}) <= 10000 and translate(${table.body}, chr(10) || chr(9), '') !~ '[[:cntrl:]\\u0080-\\u009f\\u202a-\\u202e\\u2066-\\u2069]')`,
    ),
    check(
      "question_asked_via_check",
      sql`${table.askedVia} in ('web','mcp','cli','api')`,
    ),
    check(
      "question_asked_client_check",
      sql`${table.askedClient} is null or (${table.askedVia} = 'mcp' and char_length(${table.askedClient}) >= 1 and char_length(${table.askedClient}) <= 80 and btrim(${table.askedClient})=${table.askedClient} and ${table.askedClient} !~ '[[:cntrl:]]')`,
    ),
    check(
      "question_assignee_check",
      sql`case ${table.assigneeKind}
    when 'person' then ${table.assignee} is not null and char_length(${table.assignee}) >= 1 and char_length(${table.assignee}) <= 128 and ${table.assignee} !~ '[[:cntrl:][:space:]]'
    when 'team' then ${table.assignee} is not null and ${table.assignee} ~ '^[a-z][a-z0-9_]{0,62}$'
    when 'admins' then ${table.assignee} is null
    else false end`,
    ),
    check(
      "question_status_check",
      sql`${table.status} in ('open','answered','verified')`,
    ),
    check(
      "question_docs_state_check",
      sql`${table.docsState} in ('none','requested','closed')`,
    ),
    check(
      "question_docs_closed_by_check",
      sql`(${table.docsState} = 'closed') = (${table.docsClosedBy} is not null) and (${table.docsClosedBy} is null or ${table.docsClosedBy} ~ '^commit:[0-9a-f]{7,64}$' or (${table.docsClosedBy} !~ '^commit:' and char_length(${table.docsClosedBy}) >= 1 and char_length(${table.docsClosedBy}) <= 128 and ${table.docsClosedBy} !~ '[[:cntrl:][:space:]]'))`,
    ),
    index("question_resource_idx").on(
      table.resourceKind,
      table.resourceKey,
      table.createdAt,
    ),
    index("question_asked_by_idx").on(table.askedBy, table.createdAt),
    index("question_assignee_idx").on(
      table.assigneeKind,
      table.assignee,
      table.status,
    ),
    index("question_status_idx").on(table.status, table.createdAt),
  ],
);

/** An answer to a question; at most one per question is the verified one. */
export const answer = pgTable(
  "answer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    questionId: uuid("question_id")
      .notNull()
      .references(() => question.id, { onDelete: "cascade" }),
    author: text("author").references(() => user.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: text("verified_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    check(
      "answer_body_check",
      sql`char_length(${table.body}) >= 1 and char_length(${table.body}) <= 10000 and translate(${table.body}, chr(10) || chr(9), '') !~ '[[:cntrl:]\\u0080-\\u009f\\u202a-\\u202e\\u2066-\\u2069]'`,
    ),
    check(
      "answer_verified_check",
      sql`${table.verifiedBy} is null or ${table.verifiedAt} is not null`,
    ),
    index("answer_question_idx").on(table.questionId, table.createdAt),
    uniqueIndex("answer_verified_uidx")
      .on(table.questionId)
      .where(sql`${table.verifiedAt} is not null`),
  ],
);

const USAGE_KINDS = sql.raw(
  `'metric','dataset','model','source','page','report'`,
);
const USAGE_DOORS = sql.raw(`'web','mcp','api','report','sync'`);

/**
 * Who read what, per day and door, rolled up from audit_event by
 * usage_rollup() and kept 90 days for distinct counts. principal_id is never
 * returned by any route or tool.
 */
export const usageRead = pgTable(
  "usage_read",
  {
    day: date("day").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceKey: text("resource_key").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    door: text("door").notNull(),
    team: text("team"),
    reads: integer("reads").notNull(),
  },
  (table) => [
    primaryKey({
      name: "usage_read_pkey",
      columns: [
        table.day,
        table.resourceKind,
        table.resourceKey,
        table.principalKind,
        table.principalId,
        table.door,
      ],
    }),
    check(
      "usage_read_resource_kind_check",
      sql`${table.resourceKind} in (${USAGE_KINDS})`,
    ),
    check(
      "usage_read_resource_key_check",
      resourceTargetCheck(table.resourceKind, table.resourceKey),
    ),
    check(
      "usage_read_principal_kind_check",
      sql`${table.principalKind} in ('person','agent')`,
    ),
    check(
      "usage_read_principal_id_check",
      sql`char_length(${table.principalId}) >= 1 and char_length(${table.principalId}) <= 200`,
    ),
    check("usage_read_door_check", sql`${table.door} in (${USAGE_DOORS})`),
    check(
      "usage_read_team_check",
      sql`${table.team} is null or ${table.team} ~ '^[a-z][a-z0-9_]*$'`,
    ),
    // Zero is a person who loaded a page whose visit the app did not record;
    // usage_day counts them as one read (usage_rollup).
    check("usage_read_reads_check", sql`${table.reads} >= 0`),
    index("usage_read_resource_idx").on(
      table.resourceKind,
      table.resourceKey,
      table.day,
    ),
  ],
);

/** Distinct people, agents and reads per resource, day and door; kept 400 days. */
export const usageDay = pgTable(
  "usage_day",
  {
    day: date("day").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceKey: text("resource_key").notNull(),
    door: text("door").notNull(),
    people: integer("people").notNull(),
    agents: integer("agents").notNull(),
    reads: integer("reads").notNull(),
  },
  (table) => [
    primaryKey({
      name: "usage_day_pkey",
      columns: [table.day, table.resourceKind, table.resourceKey, table.door],
    }),
    check(
      "usage_day_resource_kind_check",
      sql`${table.resourceKind} in (${USAGE_KINDS})`,
    ),
    check(
      "usage_day_resource_key_check",
      resourceTargetCheck(table.resourceKind, table.resourceKey),
    ),
    check("usage_day_door_check", sql`${table.door} in (${USAGE_DOORS})`),
    check(
      "usage_day_counts_check",
      sql`${table.people} >= 0 and ${table.agents} >= 0 and ${table.reads} > 0`,
    ),
    index("usage_day_resource_idx").on(
      table.resourceKind,
      table.resourceKey,
      table.day,
    ),
  ],
);

/** usage_rollup()'s one-row watermark; only that function writes it. */
export const usageRollupState = pgTable(
  "usage_rollup_state",
  {
    id: boolean("id").primaryKey().default(true),
    lastAuditId: bigint("last_audit_id", { mode: "number" })
      .notNull()
      .default(0),
    rolledAt: timestamp("rolled_at", { withTimezone: true }),
  },
  (table) => [
    check("usage_rollup_state_id_check", sql`${table.id}`),
    check(
      "usage_rollup_state_last_audit_id_check",
      sql`${table.lastAuditId} >= 0`,
    ),
  ],
);

/**
 * Searches that found nothing, per day, normalized query and door. No person
 * column; only the admin adoption service reads it. Kept 90 days.
 */
export const searchMiss = pgTable(
  "search_miss",
  {
    day: date("day").notNull(),
    query: text("query").notNull(),
    door: text("door").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({
      name: "search_miss_pkey",
      columns: [table.day, table.query, table.door],
    }),
    check(
      "search_miss_query_check",
      sql`char_length(${table.query}) >= 1 and char_length(${table.query}) <= 80 and ${table.query} = regexp_replace(lower(btrim(${table.query})), '[[:space:]]+', ' ', 'g') and ${table.query} !~ '[[:cntrl:]]'`,
    ),
    check("search_miss_door_check", sql`${table.door} in ('web','mcp','api')`),
    check("search_miss_count_check", sql`${table.count} > 0`),
  ],
);

export const alertCheck = pgTable(
  "alert_check",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .unique()
      .references(() => run.id, { onDelete: "cascade" }),
    personalRuleId: uuid("personal_rule_id")
      .unique()
      .references(() => personalAlertRule.id, { onDelete: "cascade" }),
    teamRuleId: uuid("team_rule_id")
      .unique()
      .references(() => teamAlertRule.id, { onDelete: "cascade" }),
    datasets: text("datasets").array().notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    status: text("status").notNull().default("pending"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    evaluated: integer("evaluated").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    /** Tries that met a failure that can pass; another waits until `not_before`. */
    attempts: integer("attempts").notNull().default(0),
    notBefore: timestamp("not_before", { withTimezone: true }),
  },
  (table) => [
    check(
      "alert_check_source",
      sql`num_nonnulls(${table.runId},${table.personalRuleId},${table.teamRuleId})=1`,
    ),
    check(
      "alert_check_status",
      sql`${table.status} in ('pending','passed','failed')`,
    ),
    check(
      "alert_check_finished",
      sql`(${table.status}='pending') = (${table.finishedAt} is null)`,
    ),
    check(
      "alert_check_counts",
      sql`${table.evaluated}>=0 and ${table.failures}>=0`,
    ),
    // Not that only a pending check waits: an api from before the wait ends a
    // check without clearing it, and must be able to after a rollback.
    check("alert_check_attempts", sql`${table.attempts} between 0 and 3`),
    check(
      "alert_check_datasets",
      sql`cardinality(${table.datasets}) <= 1000 and array_position(${table.datasets},null) is null`,
    ),
  ],
);
export const alertFollowUp = pgTable(
  "alert_follow_up",
  {
    rule: text("rule").notNull(),
    period: date("period").notNull(),
    group: jsonb("group").notNull(),
    recordId: uuid("record_id")
      .notNull()
      .references(() => record.id),
    annotationId: uuid("annotation_id").references(() => record.id),
  },
  (table) => [primaryKey({ columns: [table.rule, table.period, table.group] })],
);
export const notification = pgTable(
  "notification",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    recipientUserId: text("recipient_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * `alert`, `question` for an event on a question
     * (docs/decisions/saved_usage_questions.md), or `delivery` for an admin:
     * an alert did not reach its Slack channel. Its group says which and why,
     * never a value (docs/decisions/notification_delivery.md). `work` is one
     * message about a piece of an app's work: it is never in the inbox, where
     * the work itself is listed (services/app-work.ts).
     * `access` tells an app's owner that people gained a `sensitive` permission of
     * it: their ids, never an address. It is in the inbox alone, and
     * access_sensitive_tell alone writes it.
     */
    kind: text("kind").notNull().default("alert"),
    rule: text("rule").notNull(),
    severity: text("severity"),
    metric: text("metric"),
    period: date("period"),
    group: jsonb("group").notNull(),
    value: numeric("value"),
    change: numeric("change"),
    withheld: boolean("withheld").notNull(),
    link: text("link").notNull(),
    followUp: uuid("follow_up").references(() => record.id),
    catalogSyncId: uuid("catalog_sync_id"),
    semanticSourceDigest: text("semantic_source_digest"),
    personalRuleId: uuid("personal_rule_id"),
    teamRuleId: uuid("team_rule_id"),
    teamAlertLabel: text("team_alert_label"),
    teamAlertRevision: uuid("team_alert_revision"),
    teamRole: text("team_role"),
    personalAlertLabel: text("personal_alert_label"),
    personalAlertRevision: uuid("personal_alert_revision"),
    /** The policy tags the notification shows in the clear, decided again on every read. */
    unmaskedTags: text("unmasked_tags")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    inboxVisible: boolean("inbox_visible").notNull().default(true),
    questionId: uuid("question_id").references(() => question.id, {
      onDelete: "cascade",
    }),
    questionEvent: text("question_event"),
    /** The resource's label when the event happened, never the question or answer body. */
    questionLabel: text("question_label"),
    /** Who the question went to, as its page names them. */
    questionRoutedTo: text("question_routed_to"),
    /** The piece a `work` message is about; its title is read when it is sent. */
    workId: uuid("work_id").references(() => appWork.id, {
      onDelete: "cascade",
    }),
    /** The app's label and its work's, as the app's file had them. */
    workLabel: text("work_label"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "notification_kind",
      sql`(${table.kind}='alert' and ${table.severity} is not null and ${table.metric} is not null and ${table.period} is not null
      and ${table.questionId} is null and ${table.questionEvent} is null and ${table.questionLabel} is null and ${table.questionRoutedTo} is null)
      or (${table.kind}='question' and ${table.questionId} is not null and ${table.questionEvent} in ('asked','answered','verified')
      and ${table.rule}='question:'||${table.questionEvent} and ${table.severity} is null and ${table.metric} is null and ${table.period} is null
      and ${table.value} is null and ${table.change} is null and ${table.group}='{}'::jsonb and not ${table.withheld} and ${table.followUp} is null
      and ${table.catalogSyncId} is null and ${table.semanticSourceDigest} is null and ${table.personalRuleId} is null
      and cardinality(${table.unmaskedTags})=0
      and char_length(${table.questionLabel}) >= 1 and char_length(${table.questionLabel}) <= 200 and ${table.questionLabel} !~ '[[:cntrl:]]'
      and char_length(${table.questionRoutedTo}) >= 1 and char_length(${table.questionRoutedTo}) <= 200 and ${table.questionRoutedTo} !~ '[[:cntrl:]]')
      or (${table.kind}='delivery' and ${table.group} ?& array['alert','channel','reason'] and ${table.group} - array['alert','channel','reason']='{}'::jsonb
      and ${table.rule}='delivery:'||(${table.group}->>'alert') and ${table.metric} is not null and ${table.period} is not null and ${table.severity} is null
      and ${table.value} is null and ${table.change} is null and not ${table.withheld} and ${table.followUp} is null
      and ${table.catalogSyncId} is null and ${table.semanticSourceDigest} is null and ${table.personalRuleId} is null and ${table.teamRuleId} is null
      and ${table.questionId} is null and ${table.questionEvent} is null and ${table.questionLabel} is null and ${table.questionRoutedTo} is null
      and cardinality(${table.unmaskedTags})=0)
      or (${table.kind}='work' and ${table.rule} ~ '^work:[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}$' and not ${table.inboxVisible}
      and ${table.severity} is null and ${table.metric} is null and ${table.period} is null
      and ${table.value} is null and ${table.change} is null and ${table.group}='{}'::jsonb and not ${table.withheld} and ${table.followUp} is null
      and ${table.catalogSyncId} is null and ${table.semanticSourceDigest} is null and ${table.personalRuleId} is null and ${table.teamRuleId} is null
      and ${table.questionId} is null and ${table.questionEvent} is null and ${table.questionLabel} is null and ${table.questionRoutedTo} is null
      and cardinality(${table.unmaskedTags})=0)
      or (${table.kind}='access' and ${table.rule} ~ '^access:[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}$'
      and ${table.group} ?& array['app','permission','app_label','permission_label','people','count','by','cause','suspended','suspended_count']
      and ${table.group} - array['app','permission','app_label','permission_label','people','count','by','cause','suspended','suspended_count']='{}'::jsonb
      and ${table.severity} is null and ${table.metric} is null and ${table.period} is null
      and ${table.value} is null and ${table.change} is null and not ${table.withheld} and ${table.followUp} is null
      and ${table.catalogSyncId} is null and ${table.semanticSourceDigest} is null and ${table.personalRuleId} is null and ${table.teamRuleId} is null
      and ${table.questionId} is null and ${table.questionEvent} is null and ${table.questionLabel} is null and ${table.questionRoutedTo} is null
      and cardinality(${table.unmaskedTags})=0)`,
    ),
    check(
      "notification_work",
      sql`(${table.kind}='work')=(${table.workId} is not null) and (${table.kind}='work')=(${table.workLabel} is not null)
      and (${table.workLabel} is null or (char_length(${table.workLabel}) >= 1 and char_length(${table.workLabel}) <= 200 and ${table.workLabel} !~ '[[:cntrl:]]'))`,
    ),
    index("notification_question_idx").on(table.questionId),
    index("notification_work_idx").on(table.workId),
    unique("notification_once").on(
      table.recipientUserId,
      table.rule,
      table.period,
      table.group,
    ),
    check(
      "notification_team_scope",
      sql`(${table.teamRuleId} is null and ${table.teamAlertLabel} is null and ${table.teamAlertRevision} is null and ${table.teamRole} is null) or (${table.teamRuleId} is not null and ${table.teamAlertLabel} is not null and ${table.teamAlertRevision} is not null and ${table.teamRole} is not null and ${table.personalRuleId} is null and ${table.rule}='team_'||replace(${table.teamRuleId}::text,'-','') and char_length(${table.teamAlertLabel}) >= 1 and char_length(${table.teamAlertLabel}) <= 120 and ${table.followUp} is null)`,
    ),
    check(
      "notification_personal_scope",
      sql`(${table.personalRuleId} is null and ${table.personalAlertLabel} is null and ${table.personalAlertRevision} is null) or (
      ${table.personalRuleId} is not null and ${table.personalAlertLabel} is not null and ${table.personalAlertRevision} is not null and
      ${table.rule}='personal_'||replace(${table.personalRuleId}::text,'-','') and
      char_length(${table.personalAlertLabel}) between 1 and 120 and ${table.followUp} is null)`,
    ),
    check(
      "notification_source_proof",
      sql`${table.catalogSyncId} is null or (${table.semanticSourceDigest} is not null and ${table.semanticSourceDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    check(
      "notification_severity",
      sql`${table.severity} in ('info','warning','critical')`,
    ),
    check(
      "notification_group",
      sql`jsonb_typeof(${table.group})='object' and octet_length(${table.group}::text)<=65536`,
    ),
    check(
      "notification_withheld",
      sql`not ${table.withheld} or (${table.value} is null and ${table.change} is null and ${table.group}='{}'::jsonb and ${table.followUp} is null)`,
    ),
    check(
      "notification_link",
      sql`(${table.kind} in ('alert','delivery') and ${table.link} ~ '^/catalog/metrics/[A-Za-z0-9_]+/[A-Za-z0-9_]+$') or (${table.kind}='question' and ${table.link}='/questions/'||${table.questionId}::text)
      or (${table.kind}='work' and octet_length(${table.link}) <= 800 and ${table.link} ~ '^/apps/[a-z][a-z0-9_]{0,62}(/[A-Za-z0-9._~%-]+)*([?][A-Za-z0-9._~%=&-]*)?$'
      and ${table.link} !~ '/[.][.]?([/?]|$)')
      or (${table.kind}='access' and ${table.link}='/inbox')`,
    ),
  ],
);

export const actionSend = pgTable(
  "action_send",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    action: text("action").notNull(),
    connection: text("connection").notNull(),
    operation: text("operation").notNull(),
    /** Null for a send that starts from no row. */
    entityKey: text("entity_key"),
    fields: jsonb("fields").notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedByKind: text("requested_by_kind").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    bodyDigest: text("body_digest").notNull(),
    operationDigest: text("operation_digest").notNull(),
    actionEntity: text("action_entity"),
    keyDimension: text("key_dimension"),
    requiredDatasets: text("required_datasets").array(),
    /** The id of the press that asked: one press queues one send. */
    pressId: uuid("press_id"),
    /** How long a handler may run, so a run is not taken for abandoned. */
    runSeconds: integer("run_seconds"),
    /** Whether it leaves only after the api asked again and released it. */
    needsRelease: boolean("needs_release").notNull().default(false),
    /** When the sender last asked for the release. Empty once it was given. */
    releaseWantedAt: timestamp("release_wanted_at", { withTimezone: true }),
    releasedUntil: timestamp("released_until", { withTimezone: true }),
    /** What the person was assigned when they pressed, for action_send_take. */
    requestedAttributes: jsonb("requested_attributes"),
    /** What each number the policy decided on counted at the press, by field. */
    decidedUnits: jsonb("decided_units"),
    /** The digest of the row's values the person confirmed (`from_row`). */
    rowDigest: text("row_digest"),
    /**
     * The row was not in our data at the press, and the person was shown so. No name
     * was known then, and none is given afterwards.
     */
    rowNotInData: boolean("row_not_in_data").notNull().default(false),
    /** The steps of the action's file as it was queued. Null where it names none. */
    stepNames: text("step_names").array(),
    /** How often the handler named each of them. */
    stepCounts: integer("step_counts").array(),
    /** The one it named last, by its place from 1, and the one before that. */
    stepNow: integer("step_now"),
    stepBefore: integer("step_before"),
    /** How often its handler has ended a run with "look again later". */
    waits: integer("waits").notNull().default(0),
    /** When it is woken, and after that its place in the queue. */
    wakesAt: timestamp("wakes_at", { withTimezone: true }),
    /** The end of the time its action gives the whole of it. */
    waitsUntil: timestamp("waits_until", { withTimezone: true }),
    /** When the run of the last wake began. `started_at` is the first run's. */
    wokenAt: timestamp("woken_at", { withTimezone: true }),
    /**
     * A call of an earlier run may have changed something at a service. However it
     * ends, it is then never one that surely did nothing.
     */
    wrote: boolean("wrote").notNull().default(false),
    /** The app or connection whose pause ended it. */
    pausedName: text("paused_name"),
    /**
     * The send this one goes on from, where a person pressed Continue. Each send is
     * gone on from once.
     */
    continues: uuid("continues"),
    /** The first send of the chain it goes on with. Null for one that is a first. */
    chainId: uuid("chain_id"),
    /** How often its chain was continued up to this one. */
    continued: integer("continued").notNull().default(0),
    /**
     * Until when a send that stopped may be continued. Null where its handler did not
     * ask for that, or where the action has changed since. What it kept for it is in
     * `action_send_wait` and `action_send_row`, and is gone by then.
     */
    continueUntil: timestamp("continue_until", { withTimezone: true }),
    /**
     * What it did at the service, kept once it ended: the record it is read from
     * goes after a day. Null before that, and where nothing was left to read.
     */
    effect: text("effect"),
    /**
     * Only a guest's send has one: a digest, under a key the api holds, of the
     * address it came from, which the hour's cap counts by. The api cannot read it.
     */
    guestAddress: text("guest_address"),
    /**
     * The door a person's assistant asked through, where the person approved this send
     * for it (assistant_request). Such a send leaves only once all that an assistant is
     * asked about was asked again. Null for a press of somebody's own.
     */
    askedVia: text("asked_via"),
  },
  (t) => [
    check(
      "action_send_scope_check",
      sql`(${t.actionEntity} is null and ${t.keyDimension} is null and ${t.requiredDatasets} is null) or (${t.actionEntity} is null and ${t.keyDimension} is null and ${t.requiredDatasets} is not null and cardinality(${t.requiredDatasets}) = 0) or (${t.actionEntity} is not null and length(${t.actionEntity}) > 0 and (${t.keyDimension} is null or length(${t.keyDimension}) > 0) and ${t.requiredDatasets} is not null and cardinality(${t.requiredDatasets}) > 0 and array_position(${t.requiredDatasets}, null) is null and array_position(${t.requiredDatasets}, '') is null)`,
    ),
    check(
      "action_send_names_check",
      sql`${t.action} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.connection} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.operation} ~ '^[a-z][a-z0-9_]{0,62}$'`,
    ),
    check(
      "action_send_body_check",
      sql`(${t.entityKey} is null or (length(${t.entityKey}) >= 1 and length(${t.entityKey}) <= 1024)) and jsonb_typeof(${t.fields}) = 'object' and octet_length(jsonb_build_object('action', ${t.action}, 'entity_key', ${t.entityKey}, 'fields', ${t.fields})::text) <= 32768`,
    ),
    check(
      "action_send_requester_check",
      sql`length(${t.requestedBy}) >= 1 and length(${t.requestedBy}) <= 256 and (${t.requestedByKind} in ('person','service_account') or (${t.requestedByKind} = 'anonymous' and ${t.requestedBy} ~ '^guest:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))`,
    ),
    // One step, asked once, of nothing in the warehouse: a guest's send never waits
    // for a wake or a release, and nobody goes on with it.
    check(
      "action_send_guest_check",
      sql`case when ${t.requestedByKind} = 'anonymous' then ${t.waits} = 0 and ${t.continues} is null and ${t.stepNames} is null and ${t.actionEntity} is null and (${t.guestAddress} is null or ${t.guestAddress} ~ '^[a-f0-9]{64}$') else ${t.guestAddress} is null end`,
    ),
    check(
      "action_send_state_check",
      sql`(${t.status} = 'pending' and ${t.reason} is null and (${t.startedAt} is null or ${t.waits} > 0) and ${t.finishedAt} is null) or (${t.status} = 'waiting' and ${t.reason} is null and ${t.waits} > 0 and ${t.finishedAt} is null) or (${t.status} = 'sending' and ${t.reason} is null and ${t.startedAt} is not null and ${t.finishedAt} is null) or (${t.status} = 'done' and ${t.reason} is null and ${t.startedAt} is not null and ${t.finishedAt} is not null) or (${t.status} = 'failed' and ${t.reason} is not null and ${t.finishedAt} is not null)`,
    ),
    check(
      "action_send_reason_check",
      sql`${t.reason} is null or ${t.reason} in ('grant_expired','access_changed','connection_changed','destination_refused','destination_unavailable','request_refused','response_too_large','sender_failed','answer_refused','token_refused','token_changes','handler_failed','paused','wait_over')`,
    ),
    check(
      "action_send_times_check",
      sql`isfinite(${t.requestedAt}) and (${t.startedAt} is null or (isfinite(${t.startedAt}) and ${t.startedAt} >= ${t.requestedAt})) and (${t.finishedAt} is null or (isfinite(${t.finishedAt}) and ${t.finishedAt} >= coalesce(${t.startedAt}, ${t.requestedAt})))`,
    ),
    check(
      "action_send_digest_check",
      sql`${t.bodyDigest} = encode(sha256(convert_to(jsonb_build_object('action', ${t.action}, 'entity_key', ${t.entityKey}, 'fields', ${t.fields})::text, 'UTF8')), 'hex')`,
    ),
    check(
      "action_send_operation_digest_check",
      sql`${t.operationDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "action_send_run_seconds_check",
      sql`${t.runSeconds} is null or (${t.runSeconds} >= 0 and ${t.runSeconds} <= 3600)`,
    ),
    check(
      "action_send_decided_units_check",
      sql`${t.decidedUnits} is null or jsonb_typeof(${t.decidedUnits}) = 'object'`,
    ),
    check(
      "action_send_effect_check",
      sql`${t.effect} is null or (${t.effect} in ('none','part','all','unknown') and ${t.status} in ('done','failed') and (${t.effect} <> 'all' or ${t.status} = 'done') and (${t.effect} <> 'none' or (${t.status} = 'failed' and ${t.reason} is distinct from 'sender_failed' and not ${t.wrote})))`,
    ),
    check(
      "action_send_waits_check",
      sql`(${t.waits} = 0 and ${t.wakesAt} is null and ${t.waitsUntil} is null and ${t.wokenAt} is null) or (${t.waits} >= 1 and ${t.waits} <= 60 and ${t.startedAt} is not null and ${t.wakesAt} is not null and ${t.waitsUntil} is not null and ${t.wakesAt} > ${t.startedAt} and ${t.wakesAt} <= ${t.waitsUntil} and ${t.waitsUntil} <= ${t.startedAt} + interval '1 hour' and (${t.wokenAt} is null or (isfinite(${t.wokenAt}) and ${t.wokenAt} >= ${t.startedAt})))`,
    ),
    check(
      "action_send_asked_via_check",
      sql`${t.askedVia} is null or (${t.askedVia} in ('assistant','cli','api') and ${t.requestedByKind} = 'person' and ${t.needsRelease})`,
    ),
    check(
      "action_send_paused_name_check",
      sql`${t.pausedName} is null or (${t.reason} is not null and ${t.reason} = 'paused')`,
    ),
    check(
      "action_send_steps_check",
      sql`(${t.stepNames} is null and ${t.stepCounts} is null and ${t.stepNow} is null and ${t.stepBefore} is null) or (${t.stepNames} is not null and ${t.stepCounts} is not null and cardinality(${t.stepNames}) between 1 and 20 and array_position(${t.stepNames}, null) is null and array_position(${t.stepNames}, '') is null and length(array_to_string(${t.stepNames}, '')) <= 1200 and cardinality(${t.stepCounts}) = cardinality(${t.stepNames}) and array_position(${t.stepCounts}, null) is null and 0 <= all(${t.stepCounts}) and 1000 * (${t.continued} + 1) >= all(${t.stepCounts}) and (${t.stepNow} is null or (${t.stepNow} >= 1 and ${t.stepNow} <= cardinality(${t.stepNames}))) and (${t.stepBefore} is null or ((${t.stepNow} is not null or ${t.continues} is not null) and ${t.stepBefore} >= 1 and ${t.stepBefore} <= cardinality(${t.stepNames}))))`,
    ),
    check(
      "action_send_continues_check",
      sql`(${t.continues} is null and ${t.chainId} is null and ${t.continued} = 0) or (${t.continues} is not null and ${t.chainId} is not null and ${t.continues} <> ${t.id} and ${t.chainId} <> ${t.id} and ${t.continued} >= 1 and ${t.continued} <= 5 and ${t.requestedByKind} = 'person')`,
    ),
    check(
      "action_send_continue_until_check",
      sql`${t.continueUntil} is null or (${t.status} = 'failed' and ${t.reason} = 'destination_refused' and ${t.startedAt} is not null and ${t.continued} < 5 and ${t.requestedByKind} = 'person' and ${t.continueUntil} > ${t.finishedAt} and ${t.continueUntil} <= ${t.finishedAt} + interval '24 hours')`,
    ),
    foreignKey({
      name: "action_send_continues_fk",
      columns: [t.continues],
      foreignColumns: [t.id],
    }),
    foreignKey({
      name: "action_send_chain_id_fk",
      columns: [t.chainId],
      foreignColumns: [t.id],
    }),
    uniqueIndex("action_send_continues_idx")
      .on(t.continues)
      .where(sql`${t.continues} is not null`),
    index("action_send_continue_until_idx")
      .on(t.continueUntil)
      .where(sql`${t.continueUntil} is not null`),
    uniqueIndex("action_send_press_idx")
      .on(t.requestedByKind, t.requestedBy, t.pressId)
      .where(sql`${t.pressId} is not null`),
    unique("action_send_binding_unique").on(
      t.id,
      t.connection,
      t.operation,
      t.bodyDigest,
      t.operationDigest,
    ),
    index("action_send_requested_idx").on(t.requestedAt, t.id),
    index("action_send_requester_idx").on(
      t.requestedByKind,
      t.requestedBy,
      t.requestedAt,
      t.id,
    ),
    index("action_send_effect_idx")
      .on(t.status, t.finishedAt, t.id)
      .where(sql`${t.effect} is null and ${t.finishedAt} is not null`),
    index("action_send_pending_idx")
      .on(t.requestedAt)
      .where(sql`${t.status} = 'pending'`),
    index("action_send_waiting_idx")
      .on(t.wakesAt)
      .where(sql`${t.status} = 'waiting'`),
    index("action_send_guest_idx")
      .on(t.requestedAt)
      .where(sql`${t.requestedByKind} = 'anonymous'`),
  ],
);
export const actionSendGrant = pgTable(
  "action_send_grant",
  {
    sendId: uuid("send_id").primaryKey(),
    connection: text("connection").notNull(),
    operation: text("operation").notNull(),
    bodyDigest: text("body_digest").notNull(),
    operationDigest: text("operation_digest").notNull(),
    auditId: bigint("audit_id", { mode: "number" })
      .notNull()
      .references(() => auditEvent.id),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    /** What action_send_take compares: when the request came, a person's row attributes then, or an account's key. */
    askedAt: timestamp("asked_at", { withTimezone: true }),
    callerAttributes: jsonb("caller_attributes"),
    callerKey: text("caller_key"),
  },
  (t) => [
    foreignKey({
      name: "action_send_grant_binding_fk",
      columns: [
        t.sendId,
        t.connection,
        t.operation,
        t.bodyDigest,
        t.operationDigest,
      ],
      foreignColumns: [
        actionSend.id,
        actionSend.connection,
        actionSend.operation,
        actionSend.bodyDigest,
        actionSend.operationDigest,
      ],
    }),
    check(
      "action_send_grant_expiry_check",
      sql`isfinite(${t.issuedAt}) and ${t.expiresAt} > ${t.issuedAt} and ${t.expiresAt} <= ${t.issuedAt} + interval '600 seconds' and (${t.consumedAt} is null or (${t.consumedAt} >= ${t.issuedAt} and ${t.consumedAt} < ${t.expiresAt}))`,
    ),
  ],
);

/**
 * What a send gave back, for 24 hours and only for whoever asked. Backups leave
 * its rows out: nothing from a destination is kept longer.
 */
export const actionSendResult = pgTable(
  "action_send_result",
  {
    sendId: uuid("send_id")
      .primaryKey()
      .references(() => actionSend.id, { onDelete: "cascade" }),
    result: jsonb("result"),
    run: jsonb("run"),
    keptAt: timestamp("kept_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      "action_send_result_shape_check",
      sql`(${t.result} is null or (jsonb_typeof(${t.result}) = 'object' and octet_length(${t.result}::text) <= 2097152)) and (${t.run} is null or (jsonb_typeof(${t.run}) = 'object' and octet_length(${t.run}::text) <= 524288))`,
    ),
  ],
);

/**
 * What the api read of the row for an action with `from_row`, by column, for its
 * handler. A trigger deletes it when the send ends, whatever its end, and backups
 * leave its rows out. One that may be continued has its row until then, so that the
 * person is told which value changed.
 */
export const actionSendRow = pgTable(
  "action_send_row",
  {
    sendId: uuid("send_id")
      .primaryKey()
      .references(() => actionSend.id, { onDelete: "cascade" }),
    columns: jsonb("columns").notNull(),
  },
  (t) => [
    check(
      "action_send_row_columns_check",
      sql`jsonb_typeof(${t.columns}) = 'object' and ${t.columns} <> '{}'::jsonb and octet_length(${t.columns}::text) <= 32768`,
    ),
  ],
);

/**
 * What a run left for the next one, where its handler asked to be woken: its own
 * state, and what the whole send has used of its limits. The state is text and never
 * read here. A trigger deletes it when the send ends, whatever its end, and backups
 * leave its rows out. One that ended and may be continued has its row until then, for
 * 24 hours at most.
 */
export const actionSendWait = pgTable(
  "action_send_wait",
  {
    sendId: uuid("send_id")
      .primaryKey()
      .references(() => actionSend.id, { onDelete: "cascade" }),
    state: text("state").notNull(),
    /** The calls that went out, and for how long its runs have worked. */
    calls: integer("calls").notNull(),
    ranMs: integer("ran_ms").notNull(),
  },
  (t) => [
    check(
      "action_send_wait_state_check",
      sql`${t.state} is json object and octet_length(${t.state}) <= 8192`,
    ),
    check(
      "action_send_wait_used_check",
      sql`${t.calls} >= 0 and ${t.calls} <= 1000 and ${t.ranMs} >= 0 and ${t.ranMs} <= 3600000`,
    ),
  ],
);

/**
 * What a press adds to a running total of its action. It is reserved before the
 * action's policy is asked, and settled with the send or the record it was for.
 * One never settled stops counting when it expires. It has no foreign key to the
 * send: one whose send is gone still counts.
 */
export const actionTotal = pgTable(
  "action_total",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    action: text("action").notNull(),
    total: text("total").notNull(),
    /** What a sum counts, such as EUR: no two are added up. Empty for a count. */
    unit: text("unit").notNull().default(""),
    /** What it adds: a sum's amount, or how many for a count. */
    amount: numeric("amount").notNull(),
    /** Which lock orders its presses: one per person, or one for everyone. */
    onePerson: boolean("one_person").notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedByKind: text("requested_by_kind").notNull(),
    pressId: uuid("press_id").notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** Null for a record, which is written as it is settled. */
    sendId: uuid("send_id"),
  },
  (t) => [
    check(
      "action_total_names_check",
      sql`${t.action} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.total} ~ '^[a-z][a-z0-9_]{0,62}$'`,
    ),
    // NaN sorts above infinity, so this refuses it too.
    check(
      "action_total_amount_check",
      sql`${t.amount} >= 0 and ${t.amount} < 'Infinity'::numeric`,
    ),
    check(
      "action_total_requester_check",
      sql`length(${t.requestedBy}) >= 1 and length(${t.requestedBy}) <= 256 and ${t.requestedByKind} in ('person','service_account')`,
    ),
    check(
      "action_total_times_check",
      sql`isfinite(${t.reservedAt}) and isfinite(${t.expiresAt}) and ${t.expiresAt} > ${t.reservedAt} and (${t.settledAt} is null or isfinite(${t.settledAt})) and (${t.sendId} is null or ${t.settledAt} is not null)`,
    ),
    uniqueIndex("action_total_press_idx").on(
      t.requestedByKind,
      t.requestedBy,
      t.pressId,
      t.action,
      t.total,
      t.unit,
    ),
    index("action_total_window_idx").on(t.action, t.total, t.reservedAt),
    index("action_total_send_idx").on(t.sendId),
  ],
);

/**
 * Something that waits for people in an app of the project
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D9), set by the app's own
 * service account. It is for the people named, or for everyone who holds a
 * permission and whose assigned values match `where_values`; who that is, is
 * worked out when someone looks. An ended row stays for 30 days, and the
 * messages about it with it. Only the functions of 0165 read or write it.
 */
export const appWork = pgTable(
  "app_work",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    app: text("app").notNull(),
    work: text("work").notNull(),
    /** The app's own name for the piece, such as an order's number. */
    key: text("key").notNull(),
    /** As the app named them: an id nobody has is kept and matches nobody. */
    forPeople: text("for_people").array(),
    forPermission: text("for_permission"),
    whereValues: jsonb("where_values")
      .$type<Record<string, string[]>>()
      .notNull()
      .default({}),
    title: text("title").notNull(),
    /** An entry of the app's `opens`, never an address. */
    openName: text("open_name").notNull(),
    openKey: text("open_key"),
    due: date("due"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "app_work_names_check",
      sql`${t.app} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.work} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.openName} ~ '^[a-z][a-z0-9_]{0,62}$'`,
    ),
    check(
      "app_work_key_check",
      sql`char_length(${t.key}) >= 1 and char_length(${t.key}) <= 200 and ${t.key} !~ '[[:cntrl:]]'`,
    ),
    check(
      "app_work_title_check",
      sql`char_length(${t.title}) >= 1 and char_length(${t.title}) <= 140 and ${t.title} !~ '[[:cntrl:]]' and ${t.title} !~* '://|www[.]'`,
    ),
    check(
      "app_work_open_key_check",
      sql`${t.openKey} is null or (char_length(${t.openKey}) >= 1 and char_length(${t.openKey}) <= 200 and ${t.openKey} !~ '[[:cntrl:]]')`,
    ),
    check(
      "app_work_for_check",
      sql`(${t.forPeople} is null) <> (${t.forPermission} is null)`,
    ),
    check(
      "app_work_people_check",
      sql`${t.forPeople} is null or (cardinality(${t.forPeople}) >= 1 and cardinality(${t.forPeople}) <= 50 and array_position(${t.forPeople}, null) is null)`,
    ),
    check(
      "app_work_where_check",
      sql`jsonb_typeof(${t.whereValues}) = 'object' and octet_length(${t.whereValues}::text) <= 2048 and (${t.forPermission} is not null or ${t.whereValues} = '{}'::jsonb)`,
    ),
    check("app_work_due_check", sql`${t.due} is null or isfinite(${t.due})`),
    uniqueIndex("app_work_open_idx")
      .on(t.app, t.work, t.key)
      .where(sql`${t.endedAt} is null`),
    index("app_work_permission_idx")
      .on(t.app, t.forPermission)
      .where(sql`${t.endedAt} is null`),
    index("app_work_people_idx")
      .using("gin", t.forPeople)
      .where(sql`${t.endedAt} is null`),
    index("app_work_ended_idx")
      .on(t.endedAt)
      .where(sql`${t.endedAt} is not null`),
  ],
);

/**
 * Which roles give a `sensitive` permission of an app, as the api last read it from
 * Cerbos (services/access-sensitive.ts), which the database cannot ask. `sure` says
 * that the role alone gives it, whoever holds it. Only access_sensitive_set writes it.
 */
export const sensitiveRole = pgTable(
  "sensitive_role",
  {
    app: text("app").notNull(),
    permission: text("permission").notNull(),
    role: text("role").notNull(),
    sure: boolean("sure").notNull(),
    appLabel: text("app_label").notNull(),
    permissionLabel: text("permission_label").notNull(),
    /** The address the app's file names, who is told. */
    owner: text("owner").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.permission, t.role] }),
    check(
      "sensitive_role_names",
      sql`${t.app} ~ '^[a-z][a-z0-9_]{0,62}$' and ${t.permission} ~ '^[a-z][a-z0-9_]{0,62}$' and length(${t.role}) >= 1`,
    ),
    check(
      "sensitive_role_labels",
      sql`char_length(${t.appLabel}) >= 1 and char_length(${t.appLabel}) <= 1000 and char_length(${t.permissionLabel}) >= 1 and char_length(${t.permissionLabel}) <= 1000 and length(${t.owner}) >= 1`,
    ),
  ],
);

/**
 * Who holds a `sensitive` permission now, so that a gain is what was not here before
 * and is told once. Where the role alone does not decide it, `basis` is a digest of the
 * person's roles and values: another one counts as a gain. Only
 * access_sensitive_record writes it.
 */
export const sensitiveHolder = pgTable(
  "sensitive_holder",
  {
    personId: text("person_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    app: text("app").notNull(),
    permission: text("permission").notNull(),
    sure: boolean("sure").notNull(),
    basis: text("basis").notNull(),
    since: timestamp("since", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [primaryKey({ columns: [t.personId, t.app, t.permission] })],
);

/**
 * One person's opening of an app, or of one part or view of it, until the first night over
 * a day later (docs/specs/2026-12-23-apps-and-their-contracts.md, D3). It is what makes the
 * audit one row an opening and one a change of what the person holds, and not one a
 * token. Only app_visit_record reads or writes it, and app_visit_prune deletes from it.
 */
export const appVisit = pgTable(
  "app_visit",
  {
    personId: text("person_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    app: text("app").notNull(),
    /** The shell makes it, so it counts beside the person and never alone. */
    id: uuid("id").notNull(),
    /** The part or view its tokens are for; empty for the app's own screen. */
    part: text("part").notNull(),
    permissionsDigest: bytea("permissions_digest").notNull(),
    /** The session that opened it: the same id from another one is another opening. */
    sessionId: text("session_id"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: "app_visit_pk",
      columns: [t.personId, t.app, t.id, t.part],
    }),
    check("app_visit_app_check", sql`${t.app} ~ '^[a-z][a-z0-9_]{0,62}$'`),
    check("app_visit_part_check", sql`${t.part} ~ '^([a-z][a-z0-9_]{0,62})?$'`),
    check(
      "app_visit_digest_check",
      sql`octet_length(${t.permissionsDigest}) = 32`,
    ),
    check("app_visit_opened_check", sql`isfinite(${t.openedAt})`),
    index("app_visit_opened_idx").on(t.openedAt),
  ],
);

/**
 * What a person lets one connected assistant do in one app, on one outside service or
 * with our own records (docs/specs/2026-12-23-what-an-assistant-may-do.md). No row is
 * Off. It hangs on the consent, which is one person and one client, so whatever ends the
 * connection ends its choices in the same transaction and a new one starts from none.
 * Only services/assistant-choices.ts writes it, from the person's own browser session.
 */
export const assistantChoice = pgTable(
  "assistant_choice",
  {
    consentId: text("consent_id")
      .notNull()
      .references(() => oauthConsent.id, { onDelete: "cascade" }),
    /** An app, a connection, which share one namespace, or `@records`. */
    app: text("app").notNull(),
    level: text("level").notNull(),
    chosenAt: timestamp("chosen_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ name: "assistant_choice_pk", columns: [t.consentId, t.app] }),
    check(
      "assistant_choice_app_check",
      sql`${t.app} ~ '^(@records|[a-z][a-z0-9_]{0,126})$'`,
    ),
    check("assistant_choice_level_check", sql`${t.level} in ('look','ask')`),
  ],
);

/**
 * A change a person's assistant asked for, which waits until the person answers it in
 * their own browser (docs/specs/2026-12-23-what-an-assistant-may-do.md, M3). `body` is
 * the whole press and `shown` what the person would have seen when it was asked. Both
 * go the moment it is answered or over. An approval is an ordinary send or record of the
 * person's, which the row names. Only the functions of migration 0179 write it.
 */
export const assistantRequest = pgTable(
  "assistant_request",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: text("person_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The OAuth client it came from. A client's name is read when it is shown. */
    clientId: text("client_id").notNull(),
    /** The door it came through, which stays what a policy reads as `asked_via`. */
    door: text("door").notNull(),
    action: text("action").notNull(),
    /** What the action's file gave an assistant then; null for one that is no tool. */
    level: text("level"),
    /** The key of its row or, for a record on a metric, the metric. */
    entityKey: text("entity_key"),
    body: jsonb("body"),
    bodyDigest: text("body_digest").notNull(),
    shown: jsonb("shown"),
    /** The press the assistant named: sent again it answers with this request. */
    pressId: uuid("press_id"),
    /** The api request it was asked with, for its rows in audit_event. */
    requestId: uuid("request_id").notNull(),
    state: text("state").notNull().default("waiting"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    sendId: uuid("send_id").references(() => actionSend.id),
    recordId: uuid("record_id"),
  },
  (t) => [
    check(
      "assistant_request_names_check",
      sql`${t.action} ~ '^[a-z][a-z0-9_]{0,62}$' and length(${t.clientId}) >= 1 and length(${t.clientId}) <= 2048 and ${t.door} in ('assistant','cli','api') and (${t.level} is null or ${t.level} = 'ask') and (${t.entityKey} is null or (length(${t.entityKey}) >= 1 and length(${t.entityKey}) <= 1024))`,
    ),
    check(
      "assistant_request_state_check",
      sql`(${t.state} = 'waiting' and ${t.body} is not null and ${t.shown} is not null and ${t.answeredAt} is null) or (${t.state} in ('approved','declined','expired','gone') and ${t.body} is null and ${t.shown} is null and ${t.answeredAt} is not null)`,
    ),
    check(
      "assistant_request_became_check",
      sql`(${t.state} = 'approved' or (${t.sendId} is null and ${t.recordId} is null)) and (${t.sendId} is null or ${t.recordId} is null)`,
    ),
    check(
      "assistant_request_size_check",
      sql`octet_length(${t.body}::text) <= 262144 and octet_length(${t.shown}::text) <= 524288`,
    ),
    check(
      "assistant_request_digest_check",
      sql`${t.bodyDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "assistant_request_times_check",
      sql`isfinite(${t.createdAt}) and isfinite(${t.expiresAt}) and ${t.expiresAt} > ${t.createdAt}`,
    ),
    uniqueIndex("assistant_request_waiting_idx")
      .on(t.personId, t.clientId, t.action, t.bodyDigest)
      .where(sql`${t.state} = 'waiting'`),
    uniqueIndex("assistant_request_press_idx")
      .on(t.personId, t.clientId, t.pressId)
      .where(sql`${t.pressId} is not null`),
    uniqueIndex("assistant_request_send_idx")
      .on(t.sendId)
      .where(sql`${t.sendId} is not null`),
    index("assistant_request_expires_idx")
      .on(t.expiresAt)
      .where(sql`${t.state} = 'waiting'`),
    index("assistant_request_client_idx").on(
      t.personId,
      t.clientId,
      t.createdAt,
    ),
  ],
);

/**
 * An app or a connection that a person paused at once, in Access or with `mb`
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D2). Both share one namespace, so
 * the name alone says what is held. Git still says what exists: a name that is gone from
 * the project holds nothing. Only access_pause writes it.
 */
export const paused = pgTable(
  "paused",
  {
    name: text("name").primaryKey(),
    /** The person's id. No foreign key: what they paused stays paused without them. */
    pausedBy: text("paused_by").notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    /** Why, for those who read Access or the audit log: never told to who only meets the pause. */
    reason: text("reason"),
  },
  (t) => [
    check("paused_name_check", sql`${t.name} ~ '^[a-z][a-z0-9_]{0,62}$'`),
    check(
      "paused_by_check",
      sql`length(${t.pausedBy}) >= 1 and length(${t.pausedBy}) <= 256`,
    ),
    check("paused_at_check", sql`isfinite(${t.pausedAt})`),
    check(
      "paused_reason_check",
      // Not `between`: first in a longer rule, a restored database writes it without the
      // brackets a new one has, and the restore test compares the two.
      sql`${t.reason} is null or (char_length(${t.reason}) >= 1 and char_length(${t.reason}) <= 200 and btrim(${t.reason})=${t.reason} and ${t.reason} !~ '[[:cntrl:]\\u0080-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]')`,
    ),
  ],
);

export const pageExport = pgTable(
  "page_export",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    page: text("page").notNull(),
    format: text("format").notNull(),
    /** A picture's one block, by its place `<section>.<block>`; only a PNG has one. */
    block: text("block"),
    /** A picture's width in pixels, the block's own on the reader's screen; only a PNG has one. */
    width: integer("width"),
    /** The width of the window a picture's reader has it in, which lays it out for a phone or a desktop; only a PNG has one. */
    windowWidth: integer("window_width"),
    filters: jsonb("filters").notNull(),
    parameter: text("parameter"),
    theme: text("theme").notNull(),
    requestedBy: text("requested_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    connection: jsonb("connection").$type<Connection>().notNull(),
    datasets: text("datasets").array().notNull(),
    requiredFilters: jsonb("required_filters").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    file: bytea("file"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '24 hours'`),
    grantExpiresAt: timestamp("grant_expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '5 minutes'`),
    grantDigest: bytea("grant_digest"),
    bearerDigest: bytea("bearer_digest"),
    bearerExpiresAt: timestamp("bearer_expires_at", { withTimezone: true }),
    /**
     * The masking decision of every answer the render stored, combined by the
     * database as each is stored: {unmasked, masked, catalog}. Null until the
     * first answer; the catalog is empty when the answers' digests differ.
     */
    masking: jsonb("masking").$type<{
      unmasked: string[];
      masked: string[];
      catalog: string;
    }>(),
    /** Every answer the render stored, so a release refuses when one is gone. */
    answers: uuid("answers")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
  },
  (table) => [
    check("page_export_format", sql`${table.format} in ('pdf','pptx','png')`),
    check(
      "page_export_block",
      sql`(${table.format}='png') = (${table.block} is not null) and (${table.block} is null or ${table.block} ~ '^(0|[1-9][0-9]{0,3})[.](0|[1-9][0-9]{0,3})$')`,
    ),
    // A second check of the bounds packages/charts/src/block-view.ts sets.
    check(
      "page_export_width",
      sql`(${table.format}='png') = (${table.width} is not null) and (${table.width} is null or ${table.width} between 160 and 2000)`,
    ),
    check(
      "page_export_window_width",
      sql`(${table.format}='png') = (${table.windowWidth} is not null) and (${table.windowWidth} is null or ${table.windowWidth} between 320 and 4000)`,
    ),
    check("page_export_theme", sql`${table.theme} in ('light','dark')`),
    check(
      "page_export_status",
      sql`${table.status} in ('pending','running','done','failed')`,
    ),
    check(
      "page_export_reason",
      sql`${table.reason} is null or ${table.reason} in ('render_failed','grant_expired','invalid_pdf','too_large')`,
    ),
    check(
      "page_export_finished",
      sql`(${table.status}='done') = (${table.file} is not null) and (${table.status}='failed') = (${table.reason} is not null)`,
    ),
    check(
      "page_export_file",
      sql`${table.file} is null or (${table.format}='pdf' and octet_length(${table.file}) between 5 and 20971520 and substring(${table.file} from 1 for 5)=decode('255044462d','hex')) or (${table.format}='pptx' and octet_length(${table.file}) between 4 and 52428800 and substring(${table.file} from 1 for 4)=decode('504b0304','hex')) or (${table.format}='png' and octet_length(${table.file}) between 8 and 20971520 and substring(${table.file} from 1 for 8)=decode('89504e470d0a1a0a','hex'))`,
    ),
    check(
      "page_export_filters",
      sql`jsonb_typeof(${table.filters})='object' and octet_length(${table.filters}::text)<=65536 and jsonb_typeof(${table.requiredFilters})='array'`,
    ),
    check(
      "page_export_expiry",
      sql`${table.expiresAt} <= ${table.createdAt} + interval '24 hours' and ${table.grantExpiresAt} <= ${table.createdAt} + interval '5 minutes'`,
    ),
    check(
      "page_export_masking",
      sql`(cardinality(${table.answers}) = 0 or ${table.masking} is not null) and (${table.masking} is null or (jsonb_typeof(${table.masking}) = 'object' and jsonb_typeof(${table.masking}->'unmasked') = 'array' and jsonb_typeof(${table.masking}->'masked') = 'array' and not jsonb_path_exists(${table.masking}, '$."unmasked"[*]?(@.type() != "string")'::jsonpath) and not jsonb_path_exists(${table.masking}, '$."masked"[*]?(@.type() != "string")'::jsonpath) and coalesce(${table.masking}->>'catalog', '') ~ '^([a-f0-9]{64})?$'))`,
    ),
    check(
      "page_export_digests",
      sql`(${table.grantDigest} is null or octet_length(${table.grantDigest})=32) and (${table.bearerDigest} is null or octet_length(${table.bearerDigest})=32)`,
    ),
  ],
);

export const notificationSetting = pgTable(
  "notification_setting",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    channels: text("channels")
      .array()
      .notNull()
      .default(sql`'{inbox}'::text[]`),
    ruleChannels: jsonb("rule_channels")
      .notNull()
      .default(sql`'{}'::jsonb`),
    timezone: text("timezone").notNull().default("UTC"),
    quietStart: text("quiet_start"),
    quietEnd: text("quiet_end"),
    digest: text("digest").notNull().default("off"),
    digestHour: integer("digest_hour").notNull().default(8),
  },
  (table) => [
    check(
      "notification_setting_channels",
      sql`${table.channels} <@ array['inbox','email','slack']::text[] and array_position(${table.channels},null) is null and cardinality(${table.channels})<=3`,
    ),
    check(
      "notification_setting_rule_channels",
      sql`jsonb_typeof(${table.ruleChannels})='object' and octet_length(${table.ruleChannels}::text)<=65536 and not jsonb_path_exists(${table.ruleChannels}, 'strict $.keyvalue()?(((@."key" == "" || @."value".type() != "array") || @."value".size() > 3) || exists (@."value"[*]?(@.type() != "string" || (@ != "inbox" && @ != "email") && @ != "slack")))'::jsonpath)`,
    ),
    check(
      "notification_setting_timezone",
      sql`public.notification_timezone_valid(${table.timezone})`,
    ),
    check(
      "notification_setting_quiet",
      sql`(${table.quietStart} is null and ${table.quietEnd} is null) or (${table.quietStart} is not null and ${table.quietEnd} is not null and ${table.quietStart} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and ${table.quietEnd} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and ${table.quietStart}<>${table.quietEnd})`,
    ),
    check(
      "notification_setting_digest",
      sql`${table.digest} in ('off','daily') and ${table.digestHour} between 0 and 23`,
    ),
  ],
);
export const notificationDelivery = pgTable(
  "notification_delivery",
  {
    notificationId: uuid("notification_id")
      .notNull()
      .references(() => notification.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    batchKey: text("batch_key").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    batchId: uuid("batch_id"),
    reviewPending: boolean("review_pending").notNull().default(false),
    allowedIds: uuid("allowed_ids").array(),
    accessRevision: bigint("access_revision", { mode: "bigint" }),
  },
  (table) => [
    primaryKey({ columns: [table.notificationId, table.channel] }),
    check(
      "notification_delivery_channel",
      sql`${table.channel} in ('inbox','email','slack')`,
    ),
    check(
      "notification_delivery_status",
      sql`${table.status} in ('pending','sending','done','failed')`,
    ),
    check(
      "notification_delivery_reason",
      sql`${table.reason} is null or ${table.reason} in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed')`,
    ),
    check(
      "notification_delivery_state",
      sql`(${table.status}='pending' and ${table.reason} is null and ${table.attemptedAt} is null) or (${table.status}='sending' and ${table.reason} is null and ${table.attemptedAt} is not null) or (${table.status}='done' and ${table.reason}='ok' and ${table.attemptedAt} is not null) or (${table.status}='failed' and ${table.reason} is not null and ${table.reason}<>'ok')`,
    ),
    check(
      "notification_delivery_allowed_ids",
      sql`cardinality(${table.allowedIds}) <= 16`,
    ),
    index("notification_delivery_batch")
      .on(table.batchId, table.notificationId)
      .where(sql`${table.status}='sending'`),
    index("notification_delivery_review")
      .on(table.attemptedAt)
      .where(sql`${table.reviewPending}`),
    index("notification_delivery_due")
      .on(table.dueAt)
      .where(sql`${table.status}='pending'`),
  ],
);

/**
 * One message per person, channel, alert rule and period. `state` is the last
 * state a send was acknowledged for; the functions of 0144 and 0146 alone write it.
 */
export const alertMessage = pgTable(
  "alert_message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    recipientUserId: text("recipient_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(),
    rule: text("rule").notNull(),
    period: date("period").notNull(),
    slackChannel: text("slack_channel"),
    slackTs: text("slack_ts"),
    /** The Slack account that conversation is with: a reply goes to it alone. */
    slackUser: text("slack_user"),
    emailId: text("email_id"),
    sequence: integer("sequence").notNull().default(0),
    state: jsonb("state"),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("alert_message_target").on(
      table.recipientUserId,
      table.channel,
      table.rule,
      table.period,
    ),
    unique("alert_message_scope").on(
      table.id,
      table.recipientUserId,
      table.channel,
      table.rule,
    ),
    check("alert_message_channel", sql`${table.channel} in ('email','slack')`),
    check(
      "alert_message_rule",
      sql`char_length(${table.rule}) between 1 and 200`,
    ),
    check("alert_message_sequence", sql`${table.sequence} >= 0`),
    check(
      "alert_message_slack_reference",
      sql`(${table.slackChannel} is null) = (${table.slackTs} is null) and (${table.slackUser} is null) = (${table.slackTs} is null) and (${table.slackUser} is null or ${table.slackUser} ~ '^[UW][A-Z0-9]{2,63}$') and (${table.slackChannel} is null or (${table.channel}='slack' and ${table.slackChannel} ~ '^[DCG][A-Z0-9]{2,20}$' and ${table.slackTs} ~ '^[0-9]{10}\\.[0-9]{6}$'))`,
    ),
    check(
      "alert_message_email_reference",
      sql`${table.emailId} is null or (${table.channel}='email' and ${table.emailId} ~ '^[A-Za-z0-9-]{1,64}$')`,
    ),
    check(
      "alert_message_state",
      sql`${table.state} is null or (jsonb_typeof(${table.state})='object' and octet_length(${table.state}::text) <= 262144)`,
    ),
    index("alert_message_period").on(table.period),
  ],
);

/**
 * One send of an alert message: its first, or a change after it. `payload` is
 * the rendered text, and exists only while the send is under way.
 */
export const alertMessageEvent = pgTable(
  "alert_message_event",
  {
    messageId: uuid("message_id").notNull(),
    sequence: integer("sequence").notNull(),
    recipientUserId: text("recipient_user_id").notNull(),
    channel: text("channel").notNull(),
    rule: text("rule").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    handle: uuid("handle"),
    reviewPending: boolean("review_pending").notNull().default(false),
    accessRevision: bigint("access_revision", { mode: "bigint" }),
    outcome: text("outcome"),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    state: jsonb("state").notNull(),
    payload: jsonb("payload"),
    emailDay: date("email_day"),
    /** The message said it is the last its limit allows: `within` the limit, or the one `extra` over it. */
    lastLine: text("last_line"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "alert_message_event_message_id_sequence_pk",
      columns: [table.messageId, table.sequence],
    }),
    foreignKey({
      name: "alert_message_event_message_fk",
      columns: [
        table.messageId,
        table.recipientUserId,
        table.channel,
        table.rule,
      ],
      foreignColumns: [
        alertMessage.id,
        alertMessage.recipientUserId,
        alertMessage.channel,
        alertMessage.rule,
      ],
    }).onDelete("cascade"),
    check("alert_message_event_sequence", sql`${table.sequence} >= 1`),
    check(
      "alert_message_event_kind",
      sql`${table.kind} in ('fired','changed')`,
    ),
    check(
      "alert_message_event_status",
      sql`${table.status} in ('pending','sending','done','failed','cancelled')`,
    ),
    check(
      "alert_message_event_reason",
      sql`${table.reason} is null or ${table.reason} in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','slack_user_not_found','provider_refused','channel_disabled','recipient_unavailable','sender_failed','no_longer_allowed','slack_user_changed','message_limit')`,
    ),
    check(
      "alert_message_event_last_line",
      sql`${table.lastLine} is null or ${table.lastLine} in ('within','extra')`,
    ),
    check(
      "alert_message_event_lifecycle",
      sql`(${table.status}='pending' and ${table.reason} is null and ${table.attemptedAt} is null and ${table.handle} is null) or (${table.status}='sending' and ${table.reason} is null and ${table.attemptedAt} is not null and ${table.handle} is not null) or (${table.status}='done' and ${table.reason}='ok' and ${table.attemptedAt} is not null) or (${table.status}='failed' and ${table.reason} is not null and ${table.reason}<>'ok') or (${table.status}='cancelled' and ${table.reason} is null)`,
    ),
    check(
      "alert_message_event_outcome",
      sql`${table.outcome} is null or ${table.outcome} in ('send','withheld')`,
    ),
    check(
      "alert_message_event_state",
      sql`jsonb_typeof(${table.state})='object' and octet_length(${table.state}::text) <= 262144`,
    ),
    check(
      "alert_message_event_payload",
      sql`${table.payload} is null or (${table.status}='sending' and ${table.outcome} is not null and ${table.outcome}='send' and jsonb_typeof(${table.payload})='object' and octet_length(${table.payload}::text) <= 24000 and ((${table.channel}='slack' and ${table.payload} ?& array['message','reply'] and ${table.payload} - array['message','reply'] = '{}'::jsonb and jsonb_typeof(${table.payload}->'message') in ('array','null') and jsonb_typeof(${table.payload}->'reply') in ('array','null')) or (${table.channel}='email' and ${table.payload} ?& array['subject','text','html'] and ${table.payload} - array['subject','text','html'] = '{}'::jsonb and jsonb_typeof(${table.payload}->'subject')='string' and jsonb_typeof(${table.payload}->'text')='string' and jsonb_typeof(${table.payload}->'html')='string')))`,
    ),
    check(
      "alert_message_event_email_day",
      sql`(${table.emailDay} is not null) = (${table.channel}='email' and ${table.kind}='changed')`,
    ),
    index("alert_message_event_due")
      .on(table.dueAt)
      .where(sql`${table.status}='pending'`),
    index("alert_message_event_review")
      .on(table.attemptedAt)
      .where(sql`${table.reviewPending}`),
    uniqueIndex("alert_message_event_handle")
      .on(table.handle)
      .where(sql`${table.handle} is not null`),
    uniqueIndex("alert_message_event_pending")
      .on(table.messageId)
      .where(sql`${table.status}='pending'`),
    uniqueIndex("alert_message_event_fired")
      .on(table.messageId)
      .where(
        sql`${table.kind}='fired' and ${table.status} in ('pending','sending')`,
      ),
    uniqueIndex("alert_message_event_email_day_once")
      .on(table.recipientUserId, table.rule, table.emailDay)
      .where(
        sql`${table.channel}='email' and ${table.kind}='changed' and (${table.status} in ('pending','sending') or ${table.releasedAt} is not null)`,
      ),
  ],
);

/**
 * One send of a project alert to a Slack channel of stack.yml, by the name the
 * project gives it: its first message of a period, or a later value in its
 * thread. The sender alone knows the channel's Slack id from stack.yml, and
 * stores where the message went. The functions of 0148 are the only writers.
 */
export const alertChannelEvent = pgTable(
  "alert_channel_event",
  {
    channel: text("channel").notNull(),
    rule: text("rule").notNull(),
    period: date("period").notNull(),
    sequence: integer("sequence").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    /** Sends that surely never left; the next waits until `not_before`. */
    tries: integer("tries").notNull().default(0),
    notBefore: timestamp("not_before", { withTimezone: true }),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    handle: uuid("handle"),
    reviewPending: boolean("review_pending").notNull().default(false),
    accessRevision: bigint("access_revision", { mode: "bigint" }),
    approved: boolean("approved").notNull().default(false),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    state: jsonb("state").notNull(),
    payload: jsonb("payload"),
    slackChannel: text("slack_channel"),
    slackTs: text("slack_ts"),
    /** The message said it is the last its limit allows: `within` the limit, or the one `extra` over it. */
    lastLine: text("last_line"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "alert_channel_event_pk",
      columns: [table.channel, table.rule, table.period, table.sequence],
    }),
    check(
      "alert_channel_event_channel",
      sql`${table.channel} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      "alert_channel_event_rule",
      sql`${table.rule} ~ '^[a-z][a-z0-9_]{0,249}$'`,
    ),
    check("alert_channel_event_sequence", sql`${table.sequence} >= 1`),
    check(
      "alert_channel_event_kind",
      sql`${table.kind} in ('fired','changed')`,
    ),
    check(
      "alert_channel_event_reason",
      sql`${table.reason} is null or ${table.reason} in ('ok','invalid','address','network','timeout','too_large','redirect','http','callback','channel_disabled','expired','sender_failed','superseded','not_reviewed','no_longer_allowed','slack_channel_unlisted','slack_channel_missing','slack_channel_not_member','slack_channel_archived','slack_channel_shared','slack_channel_unchecked','slack_rights_missing','slack_token_refused','slack_refused','slack_busy','message_limit')`,
    ),
    check(
      "alert_channel_event_last_line",
      sql`${table.lastLine} is null or ${table.lastLine} in ('within','extra')`,
    ),
    check(
      "alert_channel_event_lifecycle",
      sql`(${table.status}='pending' and ${table.reason} is null and ${table.attemptedAt} is null and ${table.handle} is null) or (${table.status}='sending' and ${table.reason} is null and ${table.attemptedAt} is not null and ${table.handle} is not null) or (${table.status}='done' and ${table.reason}='ok' and ${table.attemptedAt} is not null) or (${table.status}='failed' and ${table.reason} is not null and ${table.reason}<>'ok')`,
    ),
    check(
      "alert_channel_event_tries",
      // Not `between`: its dump has brackets that a restored database drops, and the
      // restore test compares the two.
      sql`${table.tries} >= 0 and ${table.tries} <= 3 and (${table.notBefore} is null or ${table.status}='pending')`,
    ),
    check(
      "alert_channel_event_state",
      sql`jsonb_typeof(${table.state})='object' and octet_length(${table.state}::text) <= 262144`,
    ),
    check(
      "alert_channel_event_payload",
      sql`(${table.payload} is null and not ${table.approved}) or (${table.payload} is null and ${table.status} in ('done','failed')) or (${table.status}='sending' and ${table.approved} and jsonb_typeof(${table.payload})='object' and octet_length(${table.payload}::text) <= 24000 and ${table.payload} ?& array['message','reply'] and ${table.payload} - array['message','reply'] = '{}'::jsonb and jsonb_typeof(${table.payload}->'message') in ('array','null') and jsonb_typeof(${table.payload}->'reply') in ('array','null'))`,
    ),
    check(
      "alert_channel_event_thread",
      sql`(${table.slackChannel} is null) = (${table.slackTs} is null) and (${table.slackChannel} is null or (${table.kind}='fired' and ${table.status}='done' and ${table.slackChannel} ~ '^[CG][A-Z0-9]{2,20}$' and ${table.slackTs} ~ '^[0-9]{10}\\.[0-9]{6}$'))`,
    ),
    index("alert_channel_event_due")
      .on(table.createdAt)
      .where(sql`${table.status}='pending'`),
    uniqueIndex("alert_channel_event_handle")
      .on(table.handle)
      .where(sql`${table.handle} is not null`),
    uniqueIndex("alert_channel_event_open")
      .on(table.channel, table.rule, table.period)
      .where(sql`${table.status} in ('pending','sending')`),
  ],
);

/**
 * Why the last check of a project alert sent nothing to a channel it names:
 * one row per channel and alert, gone once a check could read it again. It
 * holds no period, value or group. The functions of 0148 are the only writers.
 */
export const alertChannelRefusal = pgTable(
  "alert_channel_refusal",
  {
    channel: text("channel").notNull(),
    rule: text("rule").notNull(),
    reason: text("reason").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "alert_channel_refusal_pk",
      columns: [table.channel, table.rule],
    }),
    check(
      "alert_channel_refusal_channel",
      sql`${table.channel} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      "alert_channel_refusal_rule",
      sql`${table.rule} ~ '^[a-z][a-z0-9_]{0,249}$'`,
    ),
    check(
      "alert_channel_refusal_reason",
      sql`${table.reason} in ('dataset_closed','row_rule','policy_tag','unavailable','too_many_groups')`,
    ),
  ],
);

/** Migrator-owned deployment identity for bounded delivery reconciliation. */
export const deliveryConfiguration = pgTable(
  "delivery_configuration",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    projectName: text("project_name").notNull(),
    digest: text("digest").notNull(),
    actionBindings: text("action_bindings").array().notNull(),
    channels: text("channels").array().notNull(),
    /**
     * The bindings a guest of an open demo may send: empty where anonymous access is
     * off. The take asks here too, so a deploy without one ends what still waits.
     */
    guestActions: text("guest_actions")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (table) => [
    check(
      "delivery_configuration_guest_actions",
      sql`array_position(${table.guestActions},null) is null`,
    ),
    check("delivery_configuration_singleton", sql`${table.singleton}`),
    check(
      "delivery_configuration_project",
      sql`${table.projectName} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      "delivery_configuration_digest",
      sql`${table.digest} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "delivery_configuration_actions",
      sql`array_position(${table.actionBindings},null) is null and (cardinality(${table.actionBindings})=0 or array_to_string(${table.actionBindings},',') ~ '^([a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-f0-9]{64})(,[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-z][a-z0-9_]{0,62}/[a-f0-9]{64})*$')`,
    ),
    check(
      "delivery_configuration_channels",
      sql`${table.channels} <@ array['inbox','email','slack']::text[] and array_position(${table.channels},null) is null and cardinality(${table.channels})<=3`,
    ),
  ],
);

const METERED_WAREHOUSES = resourceWarehouses.filter(warehouseIsMetered);

// CHECK definitions need escaped literals from the shipped descriptor.
const warehouseLiterals = (warehouses: readonly string[]) =>
  sql.join(
    warehouses.map((warehouse) => sql`${warehouse}`.inlineParams()),
    sql`,`,
  );
const policyWarehouseLiterals = warehouseLiterals(resourceWarehouses);
const meteredWarehouseLiterals = warehouseLiterals(METERED_WAREHOUSES);

function warehouseProfileTimeoutLimit(warehouseColumn: AnyPgColumn): SQL {
  const maximum = resourceLimits.profile_timeout_seconds.max;
  const overrides = resourceWarehouses.flatMap((warehouse) => {
    const limit =
      warehouseResourceMetadata(warehouse).profile_timeout_max_seconds;
    return limit === null
      ? []
      : [sql`when ${warehouseColumn} = ${warehouse} then ${limit}`];
  });
  return overrides.length === 0
    ? sql`${maximum}`.inlineParams()
    : sql`case ${sql.join(overrides, sql` `)} else ${maximum} end`.inlineParams();
}

const maximumResourceUnitsSql =
  sql`${String(maximumResourceUnits)}::bigint`.inlineParams();

export const warehouseResourcePolicy = pgTable(
  "warehouse_resource_policy",
  {
    warehouse: text("warehouse").primaryKey(),
    configured: boolean("configured").notNull(),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    profileMemoryMib: integer("profile_memory_mib").notNull(),
    profileTimeoutSeconds: integer("profile_timeout_seconds").notNull(),
    profileThreads: integer("profile_threads").notNull(),
    profileMaxBytes: bigint("profile_max_bytes", { mode: "number" }).notNull(),
    overallDailyLimit: bigint("overall_daily_limit", {
      mode: "number",
    }).notNull(),
    profileDailyLimit: bigint("profile_daily_limit", {
      mode: "number",
    }).notNull(),
    softPercent: integer("soft_percent").notNull(),
  },
  (table) => [
    check("warehouse_resource_policy_revision", sql`${table.revision} > 0`),
    check(
      "warehouse_resource_policy_engine",
      sql`${table.warehouse} in (${policyWarehouseLiterals})`,
    ),
    check(
      "warehouse_resource_policy_local",
      sql`(${table.profileMemoryMib} >= ${resourceLimits.profile_memory_mib.min} and ${table.profileMemoryMib} <= ${resourceLimits.profile_memory_mib.max}) and (${table.profileTimeoutSeconds} >= ${resourceLimits.profile_timeout_seconds.min} and ${table.profileTimeoutSeconds} <= ${warehouseProfileTimeoutLimit(table.warehouse)}) and (${table.profileThreads} >= ${resourceLimits.profile_threads.min} and ${table.profileThreads} <= ${resourceLimits.profile_threads.max})`.inlineParams(),
    ),
    check(
      "warehouse_resource_policy_daily",
      sql`${table.overallDailyLimit} >= 0 and ${table.overallDailyLimit} <= ${maximumResourceUnitsSql} and ${table.profileDailyLimit} >= 0 and ${table.profileDailyLimit} <= ${table.overallDailyLimit} and ${table.profileMaxBytes} >= 0 and ${table.profileMaxBytes} <= ${maximumResourceUnitsSql}`,
    ),
    check(
      "warehouse_resource_policy_soft",
      sql`${table.softPercent} >= ${resourceLimits.soft_percent.min} and ${table.softPercent} <= ${resourceLimits.soft_percent.max}`.inlineParams(),
    ),
  ],
);

export const warehouseResourceUsage = pgTable(
  "warehouse_resource_usage",
  {
    warehouse: text("warehouse").notNull(),
    day: date("day").notNull(),
    overall: bigint("overall", { mode: "number" }).notNull(),
    profiling: bigint("profiling", { mode: "number" }).notNull(),
    overallWarned: boolean("overall_warned").notNull(),
    profilingWarned: boolean("profiling_warned").notNull(),
  },
  (table) => [
    primaryKey({
      name: "warehouse_resource_usage_pkey",
      columns: [table.warehouse, table.day],
    }),
    check(
      "warehouse_resource_usage_engine",
      sql`${table.warehouse} in (${meteredWarehouseLiterals})`,
    ),
    check(
      "warehouse_resource_usage_counts",
      sql`${table.overall} >= 0 and ${table.profiling} >= 0 and ${table.profiling} <= ${table.overall}`,
    ),
  ],
);

export const warehouseResourceReservation = pgTable(
  "warehouse_resource_reservation",
  {
    warehouse: text("warehouse").notNull(),
    reservationId: uuid("reservation_id").notNull(),
    day: date("day").notNull(),
    profiling: boolean("profiling").notNull(),
    units: bigint("units", { mode: "number" }).notNull(),
  },
  (table) => [
    index("warehouse_resource_reservation_day_idx").on(
      table.warehouse,
      table.day,
    ),
    primaryKey({
      name: "warehouse_resource_reservation_pkey",
      columns: [table.warehouse, table.reservationId],
    }),
    check(
      "warehouse_resource_reservation_engine",
      sql`${table.warehouse} in (${meteredWarehouseLiterals})`,
    ),
    check(
      "warehouse_resource_reservation_units",
      sql`${table.units} >= 0 and ${table.units} <= ${maximumResourceUnitsSql}`,
    ),
  ],
);

export const warehouseResourcePipeline = pgTable(
  "warehouse_resource_pipeline",
  {
    warehouse: text("warehouse").notNull(),
    invocationId: uuid("invocation_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    day: date("day").notNull(),
    observedUnits: bigint("observed_units", { mode: "bigint" }).notNull(),
    stopRequired: boolean("stop_required").notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({
      name: "warehouse_resource_pipeline_pkey",
      columns: [table.warehouse, table.invocationId],
    }),
    check(
      "warehouse_resource_pipeline_engine",
      sql`${table.warehouse} in (${meteredWarehouseLiterals})`,
    ),
    check(
      "warehouse_resource_pipeline_units",
      sql`${table.observedUnits} >= 0 and ${table.observedUnits} <= ${maximumResourceUnitsSql}`,
    ),
    check(
      "warehouse_resource_pipeline_finished",
      sql`${table.finishedAt} is null or ${table.finishedAt} >= ${table.startedAt}`,
    ),
    uniqueIndex("warehouse_resource_pipeline_pending_idx")
      .on(table.warehouse)
      .where(sql`${table.finishedAt} is null`),
    index("warehouse_resource_pipeline_day_idx").on(table.warehouse, table.day),
  ],
);

export const warehouseResourcePipelineReceipt = pgTable(
  "warehouse_resource_pipeline_receipt",
  {
    warehouse: text("warehouse").notNull(),
    invocationId: uuid("invocation_id").notNull(),
    submissionId: text("submission_id").notNull(),
    project: text("project").notNull(),
    location: text("location").notNull(),
    queryId: text("query_id"),
  },
  (table) => [
    primaryKey({
      name: "warehouse_resource_pipeline_receipt_pkey",
      columns: [table.warehouse, table.invocationId, table.submissionId],
    }),
    foreignKey({
      name: "warehouse_resource_pipeline_receipt_invocation_fk",
      columns: [table.warehouse, table.invocationId],
      foreignColumns: [
        warehouseResourcePipeline.warehouse,
        warehouseResourcePipeline.invocationId,
      ],
    }).onDelete("cascade"),
  ],
);

/*
 * The quality score (docs/specs/2026-11-30-quality-score.md, Q5). The runner's
 * quality job writes all three tables through jobs_rw after every chain run
 * and catalog publish; the api reads them through api_rw and writes nothing.
 * resource_key is the resource's catalog node id without its kind prefix:
 * a metric's '<dataset>.<metric>', a dataset's name, a dbt model's name, a
 * raw table's '<schema>.<table>'. The api finds the node as metric:,
 * dataset:, dbt_model: or raw_table: plus the key, and shows a row only to a
 * reader the catalog shows that node to. A page's key is its path: it is no
 * catalog node, and the api shows its row to a reader who may view the page.
 */
const QUALITY_KINDS = sql.raw(
  `('metric', 'dataset', 'model', 'source', 'page')`,
);
const SHA = sql.raw(`'^([0-9a-f]{40}|[0-9a-f]{64})$'`);
/*
 * Each jsonpath below finds an element that breaks the shape; its CHECK holds
 * when it finds none. They are written as Postgres prints a jsonpath (keys
 * quoted, each `||` and `!` in parentheses), so the migration checker can
 * compare the constraint with the schema.
 */
const key = (name: string) => `@."${name}"`;
const anyOf = (...conditions: string[]) =>
  conditions.reduce((left, right) => `(${left} || ${right})`);
const not = (condition: string) =>
  condition.startsWith("(") ? `!${condition}` : `!(${condition})`;
const typed = (name: string, type: string) => [
  `!(exists (${key(name)}))`,
  `${key(name)}.type() != "${type}"`,
];
const oneOf = (name: string, values: readonly string[]) => [
  ...typed(name, "string"),
  not(anyOf(...values.map((value) => `${key(name)} == "${value}"`))),
];
const numberIn = (name: string, low: number, high?: number) => [
  ...typed(name, "number"),
  `${key(name)} < ${String(low)}`,
  ...(high === undefined ? [] : [`${key(name)} > ${String(high)}`]),
];
const textOrNull = (name: string) => [
  `!(exists (${key(name)}))`,
  not(
    anyOf(`${key(name)}.type() == "string"`, `${key(name)}.type() == "null"`),
  ),
];
/*
 * A string longer than max characters, max a multiple of 100: Postgres caps
 * one regex repeat count at 255. A null is no string and passes.
 */
const longerThan = (name: string, max: number) =>
  `${key(name)} like_regex "^(.{100}){${String(max / 100)}}." flag "s"`;
const finds = (path: string, conditions: string[]) =>
  sql.raw(`'${path}?${anyOf(`@.type() != "object"`, ...conditions)}'`);
const DIMENSIONS = ["documentation", "ownership", "tests", "freshness"];
const QUALITY_DIMENSION_ITEM = finds("$[*]", [
  ...oneOf("name", DIMENSIONS),
  ...numberIn("points", 0, 100),
  ...numberIn("max", 0, 100),
  `${key("points")} > ${key("max")}`,
]);
const QUALITY_CHECK_ITEM = finds("$[*]", [
  ...oneOf("dimension", DIMENSIONS),
  ...typed("check", "string"),
  `${key("check")} == ""`,
  ...numberIn("points", 0, 100),
  ...numberIn("earned", 0, 1),
  ...oneOf("who", ["git", "app", "measured"]),
  ...typed("required", "boolean"),
  // Bounded so a check cannot carry data: the job writes fixed phrasing.
  ...textOrNull("file"),
  longerThan("file", 300),
  ...textOrNull("detail"),
  longerThan("detail", 500),
  ...textOrNull("origin"),
  longerThan("origin", 300),
]);
const QUALITY_TYPE_ITEM = finds("$.*", [
  ...numberIn("score", 0, 100),
  ...numberIn("documentation_score", 0, 100),
  ...numberIn("count", 0),
  `${key("count")}.floor() != ${key("count")}`,
  ...numberIn("poor", 0),
  `${key("poor")}.floor() != ${key("poor")}`,
  `${key("poor")} > ${key("count")}`,
]);
const qualityResourceChecks = (
  name: string,
  table: {
    resourceKind: AnyPgColumn;
    resourceKey: AnyPgColumn;
    weight: AnyPgColumn;
    score: AnyPgColumn;
    documentationScore: AnyPgColumn;
  },
) => [
  check(
    `${name}_resource_kind_check`,
    sql`${table.resourceKind} in ${QUALITY_KINDS}`,
  ),
  // One path segment of the per-resource route: no space, control character or
  // slash. A page's key is its path, which may hold a slash and a space.
  check(
    `${name}_resource_key_check`,
    sql`char_length(${table.resourceKey}) >= 1 and char_length(${table.resourceKey}) <= 300 and ${table.resourceKey} !~ '[[:cntrl:]]' and (${table.resourceKind} = 'page' or ${table.resourceKey} !~ '[[:space:]/]')`,
  ),
  check(
    `${name}_weight_check`,
    sql`${table.weight} > 0 and ${table.weight} <= 10000`,
  ),
  check(
    `${name}_score_check`,
    sql`${table.score} >= 0 and ${table.score} <= 100`,
  ),
  check(
    `${name}_documentation_score_check`,
    sql`${table.documentationScore} >= 0 and ${table.documentationScore} <= 100`,
  ),
];

export const qualityScore = pgTable(
  "quality_score",
  {
    resourceKind: text("resource_kind").notNull(),
    resourceKey: text("resource_key").notNull(),
    label: text("label").notNull(),
    area: text("area"),
    weight: numeric("weight").notNull(),
    score: smallint("score").notNull(),
    documentationScore: smallint("documentation_score").notNull(),
    // [{name, points, max}], one per dimension.
    dimensions: jsonb("dimensions").notNull(),
    // [{dimension, check, points, earned (0..1), who, file, detail, required, origin}].
    checks: jsonb("checks").notNull(),
    templateFile: text("template_file"),
    buildSha: text("build_sha").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "quality_score_pkey",
      columns: [table.resourceKind, table.resourceKey],
    }),
    ...qualityResourceChecks("quality_score", table),
    check(
      "quality_score_label_check",
      sql`char_length(${table.label}) >= 1 and char_length(${table.label}) <= 300 and ${table.label} !~ '[[:cntrl:]]'`,
    ),
    check(
      "quality_score_area_check",
      sql`char_length(${table.area}) >= 1 and char_length(${table.area}) <= 100 and ${table.area} !~ '[[:cntrl:]]'`,
    ),
    check(
      "quality_score_dimensions_check",
      sql`jsonb_typeof(${table.dimensions}) = 'array' and jsonb_array_length(${table.dimensions}) <= 4 and jsonb_path_exists(${table.dimensions}, ${QUALITY_DIMENSION_ITEM}::jsonpath, '{}', true) is false`,
    ),
    check(
      "quality_score_checks_check",
      sql`jsonb_typeof(${table.checks}) = 'array' and jsonb_array_length(${table.checks}) <= 200 and octet_length(${table.checks}::text) <= 131072 and jsonb_path_exists(${table.checks}, ${QUALITY_CHECK_ITEM}::jsonpath, '{}', true) is false`,
    ),
    check(
      "quality_score_template_file_check",
      sql`char_length(${table.templateFile}) >= 1 and char_length(${table.templateFile}) <= 512 and ${table.templateFile} !~ '[[:cntrl:]]'`,
    ),
    check("quality_score_build_sha_check", sql`${table.buildSha} ~ ${SHA}`),
  ],
);

/* One row per resource per day, which the runner keeps 400 days. */
export const qualityScoreDay = pgTable(
  "quality_score_day",
  {
    day: date("day").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceKey: text("resource_key").notNull(),
    score: smallint("score").notNull(),
    documentationScore: smallint("documentation_score").notNull(),
    weight: numeric("weight").notNull(),
  },
  (table) => [
    primaryKey({
      name: "quality_score_day_pkey",
      columns: [table.day, table.resourceKind, table.resourceKey],
    }),
    // One resource's history, which the per-resource route reads.
    index("quality_score_day_resource_idx").on(
      table.resourceKind,
      table.resourceKey,
      table.day,
    ),
    ...qualityResourceChecks("quality_score_day", table),
  ],
);

/* The project's and each type's score per day. */
export const qualityProjectDay = pgTable(
  "quality_project_day",
  {
    day: date("day").primaryKey(),
    score: smallint("score").notNull(),
    documentationScore: smallint("documentation_score").notNull(),
    // {metric: {score, documentation_score, count, poor}, ...}; a type with no resources is left out.
    typeScores: jsonb("type_scores").notNull(),
    buildSha: text("build_sha").notNull(),
  },
  (table) => [
    check(
      "quality_project_day_score_check",
      sql`${table.score} >= 0 and ${table.score} <= 100`,
    ),
    check(
      "quality_project_day_documentation_score_check",
      sql`${table.documentationScore} >= 0 and ${table.documentationScore} <= 100`,
    ),
    check(
      "quality_project_day_type_scores_check",
      sql`jsonb_typeof(${table.typeScores}) = 'object' and (${table.typeScores} - array['metric', 'model', 'dataset', 'source', 'page']) = '{}'::jsonb and jsonb_path_exists(${table.typeScores}, ${QUALITY_TYPE_ITEM}::jsonpath, '{}', true) is false`,
    ),
    check(
      "quality_project_day_build_sha_check",
      sql`${table.buildSha} ~ ${SHA}`,
    ),
  ],
);

/**
 * One-time set-password links an admin issues for password sign-in
 * (docs/decisions/password_sign_in.md). Only the SHA-256 digest of the
 * 32-byte token is kept. A link lives at most 24 hours, is used once, and a
 * newer link for the same address revokes the older: the partial unique index
 * allows one live link per address. api_rw has no grant on the table; the
 * password_link_* functions read and write it. Backups exclude its rows.
 */
export const passwordLink = pgTable(
  "password_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    tokenDigest: bytea("token_digest").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** The grant it was made with: a revocation of it ends the link (password_link_live). */
    clientId: text("client_id"),
    sessionId: text("session_id"),
  },
  (table) => [
    uniqueIndex("password_link_token_digest_key").on(table.tokenDigest),
    uniqueIndex("password_link_live_email_key")
      .on(table.email)
      .where(sql`${table.usedAt} is null and ${table.revokedAt} is null`),
    check(
      "password_link_token_digest_check",
      sql`octet_length(${table.tokenDigest}) = 32`,
    ),
    check(
      "password_link_email_check",
      sql`${table.email} = public.access_fold(${table.email}) and char_length(${table.email}) between 3 and 254 and ${table.email} ~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+$'`,
    ),
    check(
      "password_link_created_by_check",
      sql`char_length(${table.createdBy}) between 1 and 256`,
    ),
    check(
      "password_link_expiry_check",
      sql`isfinite(${table.createdAt}) and ${table.expiresAt} > ${table.createdAt} and ${table.expiresAt} <= ${table.createdAt} + interval '24 hours'`,
    ),
    check(
      "password_link_state_check",
      sql`(${table.usedAt} is null or ${table.revokedAt} is null) and (${table.usedAt} is null or ${table.usedAt} >= ${table.createdAt}) and (${table.revokedAt} is null or ${table.revokedAt} >= ${table.createdAt})`,
    ),
  ],
);

/**
 * A password person's scrypt hash, in Better Auth's format: a 16-byte salt
 * and a 64-byte key, both hex. Never in Better Auth's account.password, which
 * account_no_provider_tokens_check keeps empty and backups copy. Written only
 * by password_link_redeem, read only through password_hash_of. Backups
 * exclude its rows: after a restore, an admin issues new links.
 */
export const passwordCredential = pgTable(
  "password_credential",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    passwordHash: text("password_hash").notNull(),
    setAt: timestamp("set_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check(
      "password_credential_hash_check",
      sql`${table.passwordHash} ~ '^[0-9a-f]{32}:[0-9a-f]{128}$'`,
    ),
  ],
);

/*
 * Ask AI in search (docs/specs/2026-12-23-ask-in-search.md, decision 10):
 * what each call cost, and the limits it is held to. api_rw reads both and
 * writes neither: ask_in_search_reserve, _settle and _limit_apply do
 * (drizzle/0157_ask_limits.sql), so a limit is checked and held in one
 * transaction and a change is in the audit.
 */
export const askUse = pgTable(
  "ask_in_search_use",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    at: timestamp("at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    // No foreign key: what was spent stays when a person is removed.
    personId: text("person_id").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    purpose: text("purpose").notNull().default("ask"),
    requestId: uuid("request_id").notNull(),
    /** The most the call could cost; it counts until the real cost is known. */
    holdMicroUsd: bigint("hold_micro_usd", { mode: "number" }).notNull(),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }),
    inputTokens: integer("input_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    outputTokens: integer("output_tokens"),
    outcome: text("outcome"),
    whole: boolean("whole"),
    markedRight: boolean("marked_right"),
    durationMs: integer("duration_ms"),
  },
  (table) => [
    check(
      "ask_in_search_use_provider_check",
      sql`${table.provider} in ('anthropic', 'openai', 'gemini')`,
    ),
    check("ask_in_search_use_purpose_check", sql`${table.purpose} = 'ask'`),
    check(
      "ask_in_search_use_money_check",
      sql`${table.holdMicroUsd} >= 0 and ${table.costMicroUsd} >= 0`,
    ),
    check(
      "ask_in_search_use_tokens_check",
      sql`${table.inputTokens} >= 0 and ${table.cacheWriteTokens} >= 0 and ${table.cacheReadTokens} >= 0 and ${table.outputTokens} >= 0 and ${table.durationMs} >= 0`,
    ),
    check(
      "ask_in_search_use_outcome_check",
      sql`${table.outcome} in ('found', 'made', 'none', 'refused', 'cut_off', 'unreadable', 'unavailable')`,
    ),
    index("ask_in_search_use_at_idx").on(table.at),
    index("ask_in_search_use_person_at_idx").on(table.personId, table.at),
  ],
);

export const askLimit = pgTable(
  "ask_in_search_limit",
  {
    scope: text("scope").notNull(),
    /** A named person's own line; null is the project's, or everyone's. */
    personId: text("person_id").references(() => user.id, {
      onDelete: "cascade",
    }),
    /** Null is no limit; 0 is off. */
    microUsd: bigint("micro_usd", { mode: "number" }),
    setBy: text("set_by"),
    setAt: timestamp("set_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "ask_in_search_limit_scope_check",
      sql`${table.scope} in ('project_day', 'project_month', 'person_month')`,
    ),
    check(
      "ask_in_search_limit_person_check",
      sql`${table.personId} is null or ${table.scope} = 'person_month'`,
    ),
    check(
      "ask_in_search_limit_amount_check",
      sql`${table.microUsd} >= 0 and ${table.microUsd} <= '10000000000'::bigint`,
    ),
    uniqueIndex("ask_in_search_limit_default_key")
      .on(table.scope)
      .where(sql`${table.personId} is null`),
    uniqueIndex("ask_in_search_limit_person_key")
      .on(table.personId)
      .where(sql`${table.personId} is not null`),
  ],
);
