import { z } from "zod";
import type {
  OpsScalar,
  OpsItem,
  OpsCheck,
  OpsReport,
  OpsRunReport,
  OpsRequest,
  OpsWhoami,
  OpsJob,
} from "../services/ops-contracts.js";

export const opsScalar = z
  .union([
    z.string(),
    z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    z.boolean(),
    z.null(),
  ])
  .meta({ id: "OpsScalar" }) satisfies z.ZodType<OpsScalar>;
export const opsItem = z
  .strictObject({
    kind: z.string(),
    name: z.string(),
    values: z.record(z.string(), opsScalar),
  })
  .meta({ id: "OpsItem" }) satisfies z.ZodType<OpsItem>;
const checkFields = {
  code: z.string(),
  field: z.string(),
  rule: z.string(),
  suggestion: z.string(),
};
export const opsCheck = z
  .union([
    z.strictObject({
      ...checkFields,
      evidence: z.literal("measured"),
      value: opsScalar,
      passed: z.boolean(),
    }),
    z.strictObject({
      ...checkFields,
      evidence: z.literal("no_evidence"),
      value: z.null(),
      passed: z.literal(true),
    }),
    z.strictObject({
      ...checkFields,
      evidence: z.enum(["missing", "stale", "failed"]),
      value: opsScalar,
      passed: z.literal(false),
    }),
  ])
  .meta({ id: "OpsCheck" }) satisfies z.ZodType<OpsCheck>;
export const opsReport = z
  .strictObject({
    as_of: z.iso.datetime(),
    git_sha: z.string(),
    items: z.array(opsItem).max(100),
    checks: z.array(opsCheck),
    next_cursor: z.string().nullable(),
  })
  .meta({ id: "OpsReport" }) satisfies z.ZodType<OpsReport>;
export const opsWhoami = z
  .strictObject({
    id: z.string(),
    kind: z.enum(["person", "service_account", "anonymous"]),
    roles: z.array(z.string()),
  })
  .meta({ id: "OpsWhoami" }) satisfies z.ZodType<OpsWhoami>;
export const opsTopReport = opsReport
  .extend({ items: z.array(opsItem).max(200) })
  .meta({ id: "OpsTopReport" }) satisfies z.ZodType<OpsReport>;
// The run's own start, from the database: what orders two runs for mb verify.
export const opsRunReport = opsReport
  .extend({ started_at: z.iso.datetime() })
  .meta({ id: "OpsRunReport" }) satisfies z.ZodType<OpsRunReport>;
export const opsRequest = z
  .strictObject({
    request_id: z.uuid(),
    run_id: z.uuid().nullable(),
    status: z.enum(["queued", "running", "passed", "failed", "skipped"]),
    result: opsReport.nullable(),
  })
  .meta({ id: "OpsRequest" }) satisfies z.ZodType<OpsRequest>;

export const opsQueriesReport = opsReport
  .extend({
    window: z.object({
      count: z.number().int().nonnegative(),
      p95_ms: z.number().nullable(),
    }),
  })
  .meta({ id: "OpsQueriesReport" });

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const target = z
  .string()
  .max(256)
  .regex(
    new RegExp(
      `^(?:query:${UUID}|model:model\\.[A-Za-z_][A-Za-z0-9_]*\\.[A-Za-z_][A-Za-z0-9_]*(?:\\.v[0-9]+)?)(?![\\s\\S])`,
    ),
  );
// The backup writer uses compact UTC ids; encode calendar validity in OpenAPI too.
const UTC_DATE =
  "(?:[0-9]{4}(?:(?:0[13578]|1[02])(?:0[1-9]|[12][0-9]|3[01])|" +
  "(?:0[469]|11)(?:0[1-9]|[12][0-9]|30)|02(?:0[1-9]|1[0-9]|2[0-8]))|" +
  "(?:[0-9]{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)0229)";
const UTC_TIMESTAMP = `${UTC_DATE}T(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]Z`;
const backupId = z
  .string()
  .max(80)
  .regex(new RegExp(`^(?:latest|${UTC_TIMESTAMP}-${UUID})(?![\\s\\S])`));
// One pattern preserves both guards without generating unknown intersections.
const rollbackRunId = z
  .string()
  .regex(
    new RegExp(
      `^(?=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$)(?!00000000-0000-0000-0000-000000000000$)${z.regexes.uuid().source.slice(1)}`,
    ),
  );
export const opsJobBodies = {
  ops_explain: z.strictObject({ target }),
  ops_disk: z.strictObject({}),
  bench: z.strictObject({ scale: z.number().gt(0).max(10) }),
  rollback: z.strictObject({
    expected_run_id: rollbackRunId,
  }),
  restore_test: z.strictObject({ backup_id: backupId }),
} satisfies Record<OpsJob, z.ZodType>;
// The path selects a schema from opsJobBodies after authentication; the union
// alone cannot distinguish the jobs whose public bodies overlap.
export const opsEnqueueBody = z
  .union([
    opsJobBodies.ops_explain,
    opsJobBodies.ops_disk,
    opsJobBodies.bench,
    opsJobBodies.rollback,
    opsJobBodies.restore_test,
  ])
  .meta({ id: "OpsEnqueueBody" });

/** What a person saw and agreed to when they start a run. */
export const chainStartBody = z
  .strictObject({
    confirm: z
      .strictObject({
        /** The planned run this one takes the place of. */
        replaces: z.iso.datetime({ offset: true }).optional(),
        /** The run a served rollback went back to, which this run publishes over. */
        rollback_run: z.uuid().optional(),
      })
      .optional(),
  })
  .meta({ id: "ChainStartBody" });
const effects = {
  /** Alert rules the publish checks, and syncs it starts: counts, since a rule or sync can be one the caller may not read. */
  alert_rules: z.number().int().nonnegative(),
  syncs: z.number().int().nonnegative(),
};
export const chainStarted = z
  .strictObject({
    request_id: z.uuid(),
    /** The planned run that will not start, because this one takes its place. */
    replaces: z.string().nullable(),
    ...effects,
  })
  .meta({ id: "ChainStarted" });
export const chainStatus = z
  .strictObject({
    request: z
      .strictObject({
        /** The request's id, or the run's for a chain started on the host. */
        id: z.uuid(),
        /** `stopped` is a run whose runner is gone, until its request is closed. */
        state: z.enum([
          "requested",
          "running",
          "stopped",
          "passed",
          "failed",
          "skipped",
        ]),
        requested_at: z.string(),
        started_at: z.string().nullable(),
        finished_at: z.string().nullable(),
      })
      .nullable(),
    /** What a start would need confirmed now, and what it would set off. */
    start: z.strictObject({
      replaces: z.string().nullable(),
      rollback_run: z.uuid().nullable(),
      /** The median of the last ten whole chains that passed, null with fewer than three. */
      usual_seconds: z.number().int().nonnegative().nullable(),
      ...effects,
      /** Why a start would be refused now, whatever it confirms; null when nothing is in its way. */
      blocked: z
        .strictObject({
          error: z.enum([
            "ops_busy",
            "rollback_pending",
            "chain_limit",
            "chain_limit_unset",
          ]),
          message: z.string(),
          suggestion: z.string(),
        })
        .nullable(),
    }),
  })
  .meta({ id: "ChainStatus" });
