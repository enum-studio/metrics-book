import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { CURRENT_CATALOG } from "./alert-source.js";
import type { ReadPool } from "./catalog.js";
import { servedRun, type Queryable } from "./freshness.js";
import {
  authorizeModelPreviewDatasets,
  mayReadModelData,
  readModelPreviewMetadata,
  requireModelReadLock,
} from "./model-preview-access.js";
import {
  type ColumnView,
  decideColumns,
  maskedFields,
  withheldLineageFields,
  readColumnNodes,
} from "./model-column-masking.js";
import { catalogNames } from "./catalog-names.js";
import { withheldFields } from "./lineage-untagged.js";
import { visibleDatasets } from "./visibility.js";
import { MASKS } from "./masking.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import { modelPreviewName } from "./model-previews.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import { z } from "zod";

const rowLimit = 10_000;
const demoColumnLimit = 128;
type ProfileKind = "dbt_model" | "raw_table";
export const rawProfileName = z
  .string()
  .regex(/^raw_sample_ecommerce\.[a-z_][a-z0-9_]{0,127}$/u);
const demoColumns = z.array(modelPreviewName).min(1).max(demoColumnLimit);
const count = z.number().int().min(0).max(rowLimit);
const classification = z.strictObject({
  role: z.enum([
    "boolean",
    "category",
    "text",
    "structured_text",
    "identifier",
    "integer",
    "decimal",
    "float",
    "date",
    "timestamp",
    "unknown",
  ]),
  reason: z.enum([
    "physical_type",
    "low_cardinality",
    "id_shape",
    "structured_shape",
    "code_shape",
    "text_shape",
    "insufficient_sample",
    "unsupported_type",
    "declared_role",
  ]),
  version: z.union([z.literal(1), z.literal(2)]),
});
const metrics = z.strictObject({
  true_count: count.optional(),
  false_count: count.optional(),
  zero_count: count.optional(),
  negative_count: count.optional(),
  positive_count: count.optional(),
  non_finite_count: count.optional(),
  future_count: count.optional(),
  blank_count: count.optional(),
  whitespace_count: count.optional(),
  short_count: count.optional(),
  multiword_count: count.optional(),
  format_match_count: count.optional(),
  duplicate_key_count: count.optional(),
  unique_key_count: count.optional(),
  length_1_to_8_count: count.optional(),
  length_9_to_32_count: count.optional(),
  length_33_to_128_count: count.optional(),
  length_over_128_count: count.optional(),
});
const categoryLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ./_-]{0,23}$/u);
const categoryFrequencies = z.strictObject({
  buckets: z
    .array(
      z.strictObject({
        label: categoryLabel.optional(),
        count: count.min(1),
      }),
    )
    .min(1)
    .max(8),
  other_count: count,
});
const declaredCategories = z.array(categoryLabel).min(1).max(8);
const numberText = z
  .string()
  .max(128)
  .regex(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u);
const timeText = z
  .string()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z?)?$/u);
const numericDistribution = z.strictObject({
  min: numberText,
  p25: numberText,
  median: numberText,
  p75: numberText,
  max: numberText,
  buckets: z
    .array(z.strictObject({ upper: numberText, count }))
    .min(1)
    .max(5),
});
const temporalDistribution = z.strictObject({
  min: timeText,
  max: timeText,
  grain: z.enum([
    "hour",
    "day",
    "week",
    "month",
    "quarter",
    "year",
    "decade",
    "century",
    "millennium",
  ]),
  buckets: z
    .array(z.strictObject({ start: timeText, count }))
    .min(1)
    .max(12),
});
const profileColumn = z.strictObject({
  name: modelPreviewName,
  null_count: count,
  non_null_count: count,
  distinct_count: count,
  classification: classification.optional(),
  metrics: metrics.optional(),
  category_frequencies: categoryFrequencies.optional(),
  numeric_distribution: numericDistribution.optional(),
  temporal_distribution: temporalDistribution.optional(),
});
const profileStats = z.strictObject({
  row_count: count,
  sampled: z.boolean(),
  sample_limit: z.literal(rowLimit),
  columns: z.array(profileColumn).min(1).max(demoColumnLimit),
});
const observationColumn = profileColumn.extend({
  statistics_suppressed: z.literal(true).optional(),
  data_type: z.string().min(1).max(128).optional(),
});
const observation = profileStats.extend({
  columns: z.array(observationColumn).min(1).max(demoColumnLimit),
  measured_at: z.iso.datetime(),
  publication_run_id: z.uuid().optional(),
});
export const modelProfileAnswer = z.strictObject({
  can_request: z.boolean(),
  pending: z.boolean(),
  status: z.enum(["never", "pending", "passed", "failed"]),
  profile: observation.nullable(),
  masked_fields: z
    .array(
      z.strictObject({
        field: modelPreviewName,
        tag: z.string(),
        mask: z.enum(MASKS).exclude(["deny"]),
      }),
    )
    .optional()
    .describe(
      "Columns this caller sees as counts only, one entry per masked policy tag. Absent when nothing is masked.",
    ),
  withheld_fields: withheldFields,
  comparison: z
    .strictObject({
      status: z.enum([
        "comparable",
        "no_baseline",
        "incomparable",
        "awaiting_current",
      ]),
      previous: observation.nullable(),
    })
    .optional(),
});
export const modelProfileAccepted = z.strictObject({
  pending: z.literal(true),
});

type Deps = {
  pool: ReadPool;
  audit: AuditLog;
  catalog: DatasetCatalog;
  authorizer: Authorizer;
  gitSha: string;
  allowAnonymous: boolean;
};
type Scope = {
  synthetic: boolean;
  datasets: string[];
  columns: string[];
  publication: string;
  sync: string;
  categories: ReadonlyMap<string, ReadonlySet<string>>;
  distributionRoles: ReadonlyMap<string, string>;
  columnTypes: ReadonlyMap<string, string>;
  /** How each column's tags decide it for this reader: clear, masked (counts only) or withheld (left out). */
  views: ReadonlyMap<string, ColumnView>;
  masking: MaskingAudit | undefined;
};
type ProfileAnswer = z.infer<typeof modelProfileAnswer>;

const profileNotFound = () => notFound("model_profile_not_found");
const canRequest = (principal: Principal) =>
  principal.kind === "person" && principal.impersonation === undefined;

const STATUS = `select case when q.completed_at is null then 'pending'
           when r.status = 'passed' then 'passed' else 'failed' end as status
      from job_request q left join run r on r.id=q.run_id
     where q.job='model_profiles' and q.args->>'model_name'=$1 and q.args->>'sync_id'=$2
       and q.args->>'publication_run_id'=$3
     order by q.requested_at desc,q.id desc limit 1`;
// Order generations by the original publish, never by when they were profiled
// or rolled back to. The same publication stays eligible after rollback.
const RESULT = `with observations as materialized (
       select h.body,h.measured_at,h.publication_run_id,h.synthetic,r.git_sha
       from catalog_model_profile_history h join run r on r.id=h.publication_run_id
       where h.model_id=$1 and h.datasets=$2::text[] and h.columns=$3::text[]
         and h.synthetic=$4 and r.trigger<>'bench'
     ), published as materialized (
       select coalesce(s.detail->>'run_id',s.run_id::text) as publication_run_id,
              min(s.started_at) as published_at
       from run_step s join run r on r.id=s.run_id
       where s.kind='publish' and s.status='passed' and r.trigger<>'bench'
         and coalesce(s.detail->>'run_id',s.run_id::text) in (
           select publication_run_id::text from observations union all select $5::text
         )
       group by 1
     )
     select o.*
     from observations o
     left join published original on original.publication_run_id=o.publication_run_id::text
     left join published current on current.publication_run_id=$5::text
     where o.publication_run_id=$5::uuid or original.published_at<current.published_at
     order by (o.publication_run_id=$5::uuid) desc, original.published_at desc,
       o.publication_run_id desc limit 20`;
type ObservationRow = {
  body: unknown;
  measured_at: Date;
  publication_run_id: string;
  synthetic: boolean;
  git_sha: string;
};

const smallBucket = (size: number) => size > 0 && size < 5;

function allowedFrequency(
  column: z.infer<typeof profileColumn>,
  approved: ReadonlySet<string> | undefined,
  synthetic: boolean,
) {
  const frequencies = column.category_frequencies;
  if (frequencies === undefined || column.classification?.role !== "category")
    return false;
  const labels = frequencies.buckets.flatMap(({ label }) =>
    label === undefined ? [] : [label],
  );
  const total = frequencies.buckets.reduce(
    (sum, bucket) => sum + bucket.count,
    frequencies.other_count,
  );
  if (
    total !== column.non_null_count ||
    labels.length !== new Set(labels).size ||
    labels.some((label) => approved?.has(label) !== true) ||
    frequencies.buckets.length > column.distinct_count ||
    (frequencies.other_count === 0) !==
      (frequencies.buckets.length === column.distinct_count)
  )
    return false;
  if (synthetic) return true;
  const population = column.non_null_count + column.null_count;
  return (
    !smallBucket(column.null_count) &&
    !smallBucket(column.non_null_count) &&
    ![
      frequencies.other_count,
      ...frequencies.buckets.map((bucket) => bucket.count),
    ].some(
      (value) =>
        smallBucket(value) ||
        smallBucket(column.non_null_count - value) ||
        smallBucket(population - value),
    )
  );
}

// Historical observations must still match the current, visible catalog column.
function currentDistributionRole(type: string | null, declared: string | null) {
  if (!type) return;
  const physical = type.trim().toLowerCase();
  let role: string | undefined;
  if (
    /^(?:(?:u?(?:tiny|small|big|huge)?int)(?:eger|[248])?|int64)$/u.test(
      physical,
    )
  )
    role = "integer";
  else if (/^(?:numeric|decimal|number)(?:\(.*\))?$/u.test(physical))
    role = "decimal";
  else if (/^(?:float(?:[48]|64)?|double(?: precision)?|real)$/u.test(physical))
    role = "float";
  else if (physical === "date") role = "date";
  else if (physical.startsWith("timestamp") || physical === "datetime")
    role = "timestamp";
  if (declared === null || declared === role) return role;
}

function visibleDistribution(
  column: z.infer<typeof profileColumn>,
  currentRole: string | undefined,
  synthetic: boolean,
) {
  const role = column.classification?.role;
  if (
    role !== currentRole ||
    (!synthetic && column.classification?.reason !== "declared_role") ||
    /(?:^|_)(?:id|key|uuid)$/u.test(column.name)
  )
    return {};
  const numeric = role === "float" || role === "decimal" || role === "integer";
  const temporal = role === "timestamp" || role === "date";
  const distribution = numeric
    ? column.numeric_distribution
    : temporal
      ? column.temporal_distribution
      : undefined;
  if (!distribution) return {};
  const finite =
    column.non_null_count - (column.metrics?.non_finite_count ?? 0);
  const total = distribution.buckets.reduce((n, bucket) => n + bucket.count, 0);
  if (finite <= 0 || total !== finite) return {};
  if (
    !synthetic &&
    (smallBucket(finite) ||
      smallBucket(column.null_count) ||
      smallBucket(column.non_null_count - finite) ||
      distribution.buckets.some(
        ({ count }) => smallBucket(count) || smallBucket(finite - count),
      ))
  )
    return {};
  return numeric
    ? { numeric_distribution: column.numeric_distribution }
    : { temporal_distribution: column.temporal_distribution };
}

function disclosureSafeColumn(
  column: z.infer<typeof profileColumn>,
  synthetic: boolean,
  approved: ReadonlySet<string> | undefined,
  currentRole: string | undefined,
): z.infer<typeof observationColumn> {
  const {
    numeric_distribution: numeric,
    temporal_distribution: temporal,
    category_frequencies: frequencies,
    classification: role,
    metrics: breakdown,
    ...base
  } = column;
  const showFrequency =
    frequencies !== undefined && allowedFrequency(column, approved, synthetic);
  const distribution = visibleDistribution(column, currentRole, synthetic);
  const hiddenDistribution =
    (numeric !== undefined || temporal !== undefined) &&
    Object.keys(distribution).length === 0;
  if (synthetic)
    return {
      ...distribution,
      ...base,
      ...(role === undefined ? {} : { classification: role }),
      ...(breakdown === undefined ? {} : { metrics: breakdown }),
      ...(showFrequency ? { category_frequencies: frequencies } : {}),
    };
  const formatMatches = breakdown?.format_match_count;
  const formatMinority =
    formatMatches !== undefined &&
    smallBucket(column.non_null_count - formatMatches);
  const smallPopulation = smallBucket(column.non_null_count);
  const hideRole =
    role !== undefined &&
    role.reason !== "physical_type" &&
    role.reason !== "declared_role" &&
    (smallPopulation || formatMinority);
  const hideMetrics =
    breakdown !== undefined &&
    (smallPopulation ||
      Object.values(breakdown).some(
        (value) =>
          smallBucket(value) || smallBucket(column.non_null_count - value),
      ));
  return {
    ...base,
    ...(!hideRole && !hideMetrics ? distribution : {}),
    ...(!hideRole && role !== undefined ? { classification: role } : {}),
    ...(!hideRole && !hideMetrics && breakdown !== undefined
      ? { metrics: breakdown }
      : {}),
    ...(!hideRole && showFrequency
      ? { category_frequencies: frequencies }
      : {}),
    ...(hideMetrics ||
    hideRole ||
    hiddenDistribution ||
    (frequencies !== undefined && !showFrequency)
      ? { statistics_suppressed: true }
      : {}),
  };
}

/**
 * A column a reader sees masked shows its null, non-null and distinct counts
 * and nothing else: no top values, distribution, minimum, maximum, metric or
 * classification, which can each carry a sample of the real values.
 */
function countsOnly(
  column: z.infer<typeof profileColumn>,
): z.infer<typeof observationColumn> {
  return {
    name: column.name,
    null_count: column.null_count,
    non_null_count: column.non_null_count,
    distinct_count: column.distinct_count,
    statistics_suppressed: true,
  };
}

/** `decided` false reads every column as profiled, for comparing runs, never for an answer. */
function decodeObservation(row: ObservationRow, scope: Scope, decided = true) {
  const approvedColumns = scope.columns;
  const parsed = profileStats.safeParse(row.body);
  if (
    !parsed.success ||
    parsed.data.columns.length !== approvedColumns.length ||
    parsed.data.columns.some(
      (column, index) => column.name !== approvedColumns[index],
    )
  ) {
    throw unavailable();
  }
  const profile = parsed.data;
  return {
    ...profile,
    columns: profile.columns.flatMap((column) => {
      const view = decided ? scope.views.get(column.name) : undefined;
      // A withheld column (deny, unfit, undeclared, an uncovered pii flag or no
      // catalog node) is left out, even of a profile stored before it was.
      if (view?.access === "withheld") return [];
      const dataType = scope.columnTypes.get(column.name);
      return [
        {
          // A masked column shows counts alone.
          ...(view !== undefined && view.access !== "clear"
            ? countsOnly(column)
            : disclosureSafeColumn(
                column,
                row.synthetic,
                scope.categories.get(column.name),
                scope.distributionRoles.get(column.name),
              )),
          ...(dataType === undefined ? {} : { data_type: dataType }),
        },
      ];
    }),
    measured_at: row.measured_at.toISOString(),
    publication_run_id: row.publication_run_id,
  };
}

function compareObservations(
  latest: ObservationRow,
  current: ReturnType<typeof decodeObservation>,
  baseline: ObservationRow | undefined,
  scope: Scope,
): NonNullable<ProfileAnswer["comparison"]> {
  if (latest.publication_run_id !== scope.publication)
    return { status: "awaiting_current", previous: null };
  if (baseline === undefined) return { status: "no_baseline", previous: null };
  // Comparability reads every column as profiled, whoever asks.
  const earlier = decodeObservation(baseline, scope, false);
  const previous = decodeObservation(baseline, scope);
  // The current LIMIT sample has no stable sampling method. Compare complete
  // runs from the same definitions and column classifications. The observation
  // classifier versions must match.
  const comparable =
    latest.git_sha === baseline.git_sha &&
    !current.sampled &&
    !earlier.sampled &&
    current.columns.every((column, index) => {
      const prior = earlier.columns[index];
      return (
        column.name === prior?.name &&
        column.classification !== undefined &&
        column.classification.role === prior.classification?.role &&
        column.classification.version === prior.classification.version
      );
    });
  return { status: comparable ? "comparable" : "incomparable", previous };
}

const REQUEST = `insert into job_request(job,args,trigger,requested_by)
     values ('model_profiles', jsonb_build_object(
       'model_name',$1::text,'publication_run_id',$2::text,'sync_id',$3::text
     ), 'manual', $4)
     on conflict do nothing returning id`;

async function readDemoBinding(
  db: Queryable,
  id: string,
  kind: ProfileKind,
  sha: string,
  publication: string,
) {
  const { rows } = await db.query<{
    sync_id: string;
    columns: string[];
    datasets: string[];
  }>(
    `select binding.sync_id,binding.columns,binding.datasets
       from catalog_demo_profile_binding binding
       join (${CURRENT_CATALOG}) published_catalog on published_catalog.id=binding.sync_id
         and published_catalog.git_sha=$3
       join run source on source.id=binding.publication_run_id
         and source.git_sha=published_catalog.git_sha and source.trigger<>'bench'
       join catalog_node node on node.id=binding.model_id and node.kind=$2
       where binding.model_id=$1 and binding.publication_run_id=$4
         and not(node.attrs @> '{"hidden":true}'::jsonb or node.attrs @> '{"pii":true}'::jsonb)`,
    [id, kind, sha, publication],
  );
  const binding = rows[0];
  if (!binding) return null;
  const columns = demoColumns.safeParse(binding.columns);
  if (!columns.success || new Set(columns.data).size !== columns.data.length)
    return null;
  return { ...binding, synthetic: true };
}

export function createModelProfiles(deps: Deps) {
  async function policy(
    db: Queryable,
    principal: Principal,
    name: string,
    kind: ProfileKind,
    decide = true,
  ): Promise<Scope | null> {
    if (
      (kind === "raw_table" && !rawProfileName.safeParse(name).success) ||
      !mayReadModelData(principal, deps.allowAnonymous)
    )
      return null;
    // The publish ledger and the warehouse pointer are switched by the build lane.
    await requireModelReadLock(db);
    const served = await servedRun(db);
    if (!served?.run_id) return null;
    const demo = deps.allowAnonymous
      ? await readDemoBinding(
          db,
          `${kind}:${name}`,
          kind,
          deps.gitSha,
          served.run_id,
        )
      : null;
    const metadata =
      demo ??
      (kind === "dbt_model"
        ? await readModelPreviewMetadata(
            db,
            name,
            deps.gitSha,
            served.run_id,
            principal.kind === "anonymous",
          )
        : null);
    if (
      metadata === null ||
      !(await authorizeModelPreviewDatasets(
        deps,
        db,
        principal,
        metadata.datasets,
      ))
    )
      return null;
    const columnKind = kind === "dbt_model" ? "dbt_column" : "raw_column";
    const declarations = await db.query<{
      name: string;
      categories: unknown;
      role: string | null;
      physical: string | null;
    }>(
      `select name,attrs->'profile_categories' as categories,
              attrs->>'profile_role' as role,
              case when kind='raw_column' then attrs->>'dlt_type'
                else attrs->>'data_type' end as physical
       from catalog_node
       where kind=$2 and id=any($1::text[])
         and not(attrs @> '{"hidden":true}'::jsonb)`,
      [
        metadata.columns.map((column) => `${columnKind}:${name}.${column}`),
        columnKind,
      ],
    );
    if (demo && declarations.rows.length !== metadata.columns.length)
      return null;
    // The tags of the columns shown decide what each shows: real statistics,
    // counts only, or nothing. Stored statistics are never masked.
    const { views, masking } = decide
      ? await decideColumns(
          deps,
          db,
          principal,
          metadata.columns,
          await readColumnNodes(db, kind, name, metadata.columns),
        )
      : { views: new Map<string, ColumnView>(), masking: undefined };
    // A demo binding names only columns fit for every visitor.
    if (demo && [...views.values()].some((view) => view.access === "withheld"))
      return null;
    const categories = new Map<string, ReadonlySet<string>>();
    const distributionRoles = new Map<string, string>();
    const columnTypes = new Map<string, string>();
    for (const row of declarations.rows) {
      if (demo && row.physical && row.physical.length <= 128)
        columnTypes.set(row.name, row.physical);
      const role = currentDistributionRole(row.physical, row.role);
      if (role && (metadata.synthetic || role === row.role))
        distributionRoles.set(row.name, role);
      if (row.role !== "category") continue;
      const result = declaredCategories.safeParse(row.categories);
      if (result.success && new Set(result.data).size === result.data.length) {
        categories.set(row.name, new Set(result.data));
      }
    }
    return {
      categories,
      columnTypes,
      distributionRoles,
      synthetic: metadata.synthetic,
      datasets: metadata.datasets,
      columns: metadata.columns,
      publication: served.run_id,
      sync: metadata.sync_id,
      views,
      masking,
    };
  }

  async function within<T>(
    write: boolean,
    handler: (db: Queryable) => Promise<T>,
  ) {
    const db = await deps.pool.connect().catch((cause: unknown) => {
      throw unavailable(cause);
    });
    let releaseError: Error | undefined;
    try {
      await db.query(
        write ? "begin" : "begin isolation level repeatable read read only",
      );
      const value = await handler(db);
      await db.query(write ? "commit" : "rollback");
      return value;
    } catch (cause) {
      try {
        await db.query("rollback");
      } catch (error) {
        releaseError =
          error instanceof Error ? error : new Error(String(error));
      }
      if (cause instanceof ServiceError) throw cause;
      throw unavailable(cause);
    } finally {
      db.release(releaseError);
    }
  }

  async function record(
    principal: Principal,
    modelId: string,
    requestId: string,
    allowed: boolean,
    status: string,
    reason = "not_found",
    masking?: MaskingAudit,
  ) {
    await deps.audit.record({
      principal,
      requestId,
      action: "query",
      resource: { kind: "catalog", id: `${modelId}:profile` },
      decision: allowed ? "allow" : "deny",
      status,
      ...(!allowed ? { reason } : {}),
      ...(masking && { masking }),
    });
  }

  return {
    async get(
      principal: Principal,
      name: string,
      requestId: string,
      kind: ProfileKind = "dbt_model",
    ): Promise<ProfileAnswer> {
      const modelId = `${kind}:${name}`;
      return within(false, async (db) => {
        const scope = await policy(db, principal, name, kind);
        if (scope === null) {
          await record(principal, modelId, requestId, false, "denied");
          throw profileNotFound();
        }
        const result = await db.query<ObservationRow>(RESULT, [
          modelId,
          scope.datasets,
          scope.columns,
          scope.synthetic,
          scope.publication,
        ]);
        const attempt = await db.query<{ status: ProfileAnswer["status"] }>(
          STATUS,
          [name, scope.sync, scope.publication],
        );
        const [latest, ...older] = result.rows;
        const publication =
          latest === undefined ? null : decodeObservation(latest, scope);
        const comparison =
          latest === undefined || publication === null
            ? undefined
            : compareObservations(
                latest,
                decodeObservation(latest, scope, false),
                older.find((entry) => entry.synthetic === latest.synthetic),
                scope,
              );
        const status =
          attempt.rows[0]?.status ??
          (publication === null ? "never" : "passed");
        const withheld = await withheldLineageFields(scope.views, async () =>
          catalogNames(db, [
            await visibleDatasets(deps.authorizer, deps.catalog, principal),
            [],
          ]),
        );
        await record(
          principal,
          modelId,
          requestId,
          true,
          status,
          undefined,
          scope.masking,
        );
        const masked = maskedFields(scope.views);
        return {
          can_request: kind === "dbt_model" && canRequest(principal),
          pending: status === "pending",
          status,
          profile: publication,
          ...(masked.length > 0 && { masked_fields: masked }),
          ...(withheld.length > 0 && { withheld_fields: withheld }),
          ...(comparison === undefined ? {} : { comparison }),
        };
      });
    },
    async request(principal: Principal, name: string, requestId: string) {
      const modelId = `dbt_model:${name}`;
      return within(true, async (db) => {
        const scope = canRequest(principal)
          ? await policy(db, principal, name, "dbt_model", false)
          : null;
        if (scope === null) {
          await record(principal, modelId, requestId, false, "denied");
          throw profileNotFound();
        }
        const request = await db.query(REQUEST, [
          name,
          scope.publication,
          scope.sync,
          principal.id,
        ]);
        if (request.rowCount !== 1) {
          const conflicting = await db.query<{ name: string | null }>(
            "select args->>'model_name' as name from job_request where job='model_profiles' and completed_at is null limit 1",
          );
          if (conflicting.rows[0]?.name !== name) {
            await record(principal, modelId, requestId, false, "busy", "busy");
            throw new ServiceError(
              409,
              "model_profile_busy",
              "Wait for the current profile to finish, then try again.",
            );
          }
        }
        await record(principal, modelId, requestId, true, "queued");
        return { pending: true as const };
      });
    },
  };
}
