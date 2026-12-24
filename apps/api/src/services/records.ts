import { hiddenFromAssistant } from "./assistant-alerts.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { Pool } from "pg";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  recordTypeResource,
  type CatalogRecordType,
  type ProjectApp,
} from "../access/page-catalog.js";
import { mayNamePeople, nameFor, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { openApps } from "./apps.js";
import { invalidName } from "./audit-name.js";
import type { ReadPool } from "./catalog.js";
import { auditedRead } from "./audited-read.js";
import {
  type DatasetCatalog,
  notFound,
  type QueryService,
  readsInBrowser,
  ServiceError,
} from "./query.js";
import {
  createRateLimiter,
  RECORD_READ_LIMIT,
  type RateLimiter,
} from "./rate-limit.js";
import { unavailable } from "./service-error.js";
import { narrowFields, narrowMasking } from "./narrow-masking.js";
import { keysMayLeave } from "./part-keys.js";
import { refusePausedApp } from "./pauses.js";
import {
  catalogTagPolicies,
  type MaskedField,
  type TagPolicies,
} from "./query-masking.js";
import type { RecordStore, StoredRecord } from "./record-store.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import {
  createTargetAccess,
  holdsTargets,
  joinedMasking,
  targetReadRefusal,
} from "./target-access.js";
import {
  type NarrowRowRule,
  narrowMeetsRules,
  publishedRowPolicies,
  recordNarrowRules,
  rowScopeFingerprint,
  visibleEntityKeys,
} from "./row-scope.js";

/** Most keys one read takes: a page shows far fewer rows. */
export const MAX_KEYS = 200;

export type RecordAnswer = {
  id: string;
  key: string | null;
  fields: StoredRecord["fields"];
  author: string;
  author_name: string | null;
  version: number;
  hidden: boolean;
  metric: string | null;
  from: string | null;
  to: string | null;
  attach_grain: string | null;
  narrow: Record<string, string>;
  /**
   * The narrow keys a policy tag masks for the reader, one entry per masked
   * tag, as a query answer lists its masked columns; absent when none is.
   */
  masked_fields?: MaskedField[];
  created_at: string;
  updated_at: string;
};

export type RecordDeps = {
  store: RecordStore;
  authorizer: Authorizer;
  /** The datasets whose `query` decision the read follows. */
  catalog: DatasetCatalog;
  recordTypes: readonly CatalogRecordType[];
  /** The project's apps: whose page may be told records, and of which types. */
  apps?: readonly ProjectApp[];
  /** api_rw reads the catalog's semantic memberships; narrow masking reads one snapshot. */
  pool: Pick<Pool, "query"> & ReadPool;
  queries?: Pick<QueryService, "queryDataset" | "metricReading">;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  /** The HMAC key of sha256 masks, the query service's; without it a keyed narrow mask is unavailable. */
  maskingKey?: Buffer;
  /** The published policies of policy tags; the catalog's by default. */
  tagPolicies?: TagPolicies;
  /** How many records a find checks per round and how many rounds it may take for a row-scoped reader. */
  findScan?: { batch: number; rounds: number };
};

export type AttachmentQuery = {
  metric: string;
  from: string;
  to: string;
  narrow?: Record<string, string>;
  /** Also answer records narrowed on a dimension the narrowing does not name. */
  narrower?: boolean;
  /** The newest dates first, so a limit keeps the latest records. */
  newest?: boolean;
  status?: "open";
  limit?: number;
  /** A caller that shows no author sends false, and no name is looked up. */
  names?: false;
};

/** A page of a find: how many records it answers by default and at most. */
export const FIND_PAGE_DEFAULT = 50;
export const FIND_PAGE_MAX = 200;
/** Where filters one find takes. */
export const FIND_WHERE_MAX = 4;
/** Records checked per round, and rounds, to fill a page for a row-scoped reader. */
const FIND_SCAN_BATCH = 200;
const FIND_SCAN_BATCHES = 5;
/** Most metrics an attach type may hold for a find without `metric`. */
const FIND_METRICS_MAX = 100;

export type FindQuery = {
  /** Field name to one declared option; every choice field named must hold it. */
  where: Record<string, string>;
  metric?: string;
  from?: string;
  to?: string;
  key?: string;
  pageSize: number;
  /** The `next_cursor` of the page before, unchanged. */
  cursor?: string;
  /** The app whose page is told the answer. */
  app?: string;
};

const PLAIN_CURSOR =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
/** A key for sealed cursors when the service has no masking key: this process's own. */
const processKey = randomBytes(32);

/** The conventional attach type whose records are a metric's notes: trend markers, get_metric and values. */
export const ANNOTATION_TYPE = "annotation";
/** Most notes get_metric, a values answer and my_metrics return per metric; the rest are counted. */
export const ANNOTATION_LIMIT = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const answerOf = (record: StoredRecord): RecordAnswer => ({
  id: record.id,
  key: record.entity_key,
  fields: record.fields,
  author: record.author,
  author_name: null,
  version: record.version,
  hidden: record.hidden,
  metric: record.attach_metric,
  from: record.attach_from,
  to: record.attach_to,
  attach_grain: record.attach_grain,
  narrow: record.narrow,
  created_at: record.created_at.toISOString(),
  updated_at: record.at.toISOString(),
});

const refuse = (
  code:
    | "records.too_many_keys"
    | "records.metric_qualified"
    | "records.filter_form"
    | "records.filter_not_choice"
    | "records.filter_value"
    | "records.find_period_type"
    | "records.find_needs_metric"
    | "records.cursor_invalid",
  field: string,
  value: string,
  rule: string,
  suggestion: string,
) =>
  new ServiceError(400, code, `${field}: ${rule}`, undefined, {
    field,
    value,
    rule,
    suggestion,
  });

/**
 * The refusal of a list for an app's page where the type's key is tagged. Its reader is
 * the app's developer: it names no column and no tag, and is the same whoever is signed in.
 */
const keysStay = () =>
  new ServiceError(
    403,
    "forbidden",
    "The keys of these records may not leave Metrics Book, so an app's page cannot list them. Pass the key of a record your app already has.",
    undefined,
    {
      field: "key",
      rule: "A list gives an app the key of each record. A protected key stays here, whoever is signed in.",
      suggestion:
        "Read the records on keys your app holds: mb.records(type, keys), or mb.recordList(type, {key}).",
    },
  );

/** What a read for an app's page may be refused with in its own words. */
const saidToApp = ({ code }: ServiceError) =>
  code.startsWith("records.") ||
  [
    "app_not_found",
    "apps.paused",
    "record_type_not_found",
    "not_found",
    "forbidden",
    "rate_limited",
  ].includes(code);

/**
 * The answer of a read for an app's page. A row rule on a masked column is refused by the
 * query or by the narrow's masking, in words that name the column and its tag: those are
 * for the audit row and the person's own screens, and the page is told only that the
 * records cannot be read. Without an app the answer and every refusal stay as they are.
 */
export async function wordedForApp<T>(
  app: string | undefined,
  answer: Promise<T>,
): Promise<T> {
  if (app === undefined) return answer;
  try {
    return await answer;
  } catch (error) {
    if (!(error instanceof ServiceError) || saidToApp(error)) throw error;
    if (error.status !== 403) throw unavailable(error);
    throw new ServiceError(
      403,
      "forbidden",
      "These records cannot be read for this person in an app.",
      undefined,
      {
        field: "type",
        rule: "A value that is hidden from the person decides which of these records they may see.",
        suggestion: "Leave the records out of the page where they are refused.",
      },
    );
  }
}

/**
 * Records attach to a metric's bare name. A name with a dot is a qualified
 * `dataset.metric`, refused on its shape alone, so the refusal tells nothing
 * about the catalog or the type.
 */
export function refuseQualifiedMetric(metric: string, field = "metric") {
  if (!metric.includes(".")) return;
  const bare = metric.slice(metric.lastIndexOf(".") + 1);
  throw refuse(
    "records.metric_qualified",
    field,
    metric,
    "Records attach to a metric's bare name, without its dataset.",
    `Send ${field} ${bare}.`,
  );
}

/** The same dataset boundary for reading a record and running an action that writes it. */
export async function recordDatasets(
  pool: Pick<Pool, "query">,
  type: Pick<CatalogRecordType, "name" | "entity" | "attach"> | undefined,
  target: { metric?: string | null; record_id?: string } = {},
): Promise<string[]> {
  if (type?.entity !== undefined) {
    const prefix = type.entity.split(".")[0] ?? type.entity;
    const { rows } = await pool.query<{ dataset: string }>(
      `with entity as (
        select datasets from catalog_node where id=$1 and kind='dimension' and layer='semantic'
      )
      select unnest(datasets) as dataset from entity where cardinality(datasets)>0
      union select $2::text as dataset
      where exists (select 1 from entity where cardinality(datasets)=0)
        and not exists (
          select 1 from catalog_edge e join catalog_node model on model.id=e.parent_id and model.kind='model'
          where e.child_id=$1 and e.edge_type='contains'
        )
        and exists (select 1 from catalog_node where id=$3 and kind='dataset' and layer='semantic')
      order by dataset`,
      [`dimension:${type.entity}`, prefix, `dataset:${prefix}`],
    );
    return rows.map((row) => row.dataset);
  }
  if (type?.attach === undefined) return [];
  let metric = target.metric;
  if (metric === undefined && target.record_id !== undefined) {
    const { rows } = await pool.query<{ attach_metric: string | null }>(
      "select r.attach_metric from record r where r.type=$1 and r.id::text=$2 and not (select v.hidden from record_version v where v.record_id=r.id order by v.version desc limit 1)",
      [type.name, target.record_id],
    );
    metric = rows[0]?.attach_metric;
  }
  if (metric === undefined || metric === null) return [];
  const { rows } = await pool.query<{ dataset: string }>(
    `select distinct src.dataset from catalog_node n
       cross join lateral unnest(array_prepend(n.dataset,n.datasets)) src(dataset)
       where n.kind='metric' and n.layer='semantic' and n.name=$1 and n.dataset is not null
         and src.dataset is not null order by src.dataset`,
    [metric],
  );
  return rows.map((row) => row.dataset);
}

/** A period record splits by its metric's breakdown names; other records narrow by qualified fields. */
const splitOf = (
  type: Pick<CatalogRecordType, "attach" | "split_by"> | undefined,
  metric: string | null | undefined,
) =>
  type?.attach?.date === "period"
    ? {
        metric,
        keys:
          metric === null || metric === undefined
            ? []
            : (type.split_by?.[metric] ?? []),
      }
    : null;

type ReadType = Pick<CatalogRecordType, "name" | "entity" | "edit">;

/** Record and ops reads share one batch and the same fail-closed boundary. */
export async function recordReadDecisions(
  pool: Pick<Pool, "query">,
  authorizer: Authorizer,
  catalog: DatasetCatalog,
  principal: Principal,
  checks: readonly { type: ReadType | undefined; datasets: string[] }[],
) {
  const types = new Map(
    checks.map(({ type }) => [
      type?.name ?? "(unknown)",
      recordTypeResource(type),
    ]),
  );
  const names = [...new Set(checks.flatMap((check) => check.datasets))];
  const datasets = await Promise.all(
    names.map(async (id): Promise<AccessResource | null> => {
      const attr = await catalog.attributes(id);
      return attr === null ? null : { kind: "dataset", id, attr };
    }),
  );
  const resources = [
    ...types.values(),
    ...datasets.filter((each) => each !== null),
  ];
  const results = resources.length
    ? await authorizer.authorize(
        principal,
        { record_type: ["read"], dataset: ["query"] },
        resources,
      )
    : [];
  const policies = await publishedRowPolicies(pool, catalog, names);
  const decisions = resources.map((resource, index) => ({
    resource,
    allowed:
      results[index] === true &&
      (resource.kind !== "dataset" ||
        policies.get(resource.id)?.matches === true),
  }));
  const allowed = new Set(
    decisions
      .filter((each) => each.allowed)
      .map(({ resource }) => `${resource.kind}:${resource.id}`),
  );
  return {
    decisions,
    policies,
    allowed: checks.map(
      ({ type, datasets }) =>
        type !== undefined &&
        datasets.length > 0 &&
        allowed.has(`record_type:${type.name}`) &&
        datasets.every((name) => allowed.has(`dataset:${name}`)),
    ),
  };
}

/** Refuses a filter this type cannot answer, naming what it can. */
function checkFind(type: CatalogRecordType, query: FindQuery) {
  const entity = type.entity !== undefined;
  const wrong = entity
    ? (["metric", "from", "to"] as const).find((n) => query[n] !== undefined)
    : query.key === undefined
      ? undefined
      : "key";
  if (wrong !== undefined)
    throw refuse(
      "records.filter_form",
      wrong,
      String(query[wrong]),
      entity
        ? "An entity type is filtered by key, not by metric or dates."
        : "An attach type is filtered by metric and dates, not by key.",
      entity
        ? "Drop metric, from and to, or send key."
        : "Drop key, or send metric, from and to.",
    );
  const choices = type.fields.filter((each) => each.type === "choice");
  for (const [name, value] of Object.entries(query.where)) {
    const field = choices.find((each) => each.name === name);
    if (field === undefined)
      throw refuse(
        "records.filter_not_choice",
        `where.${name}`,
        value,
        "A list is filtered by the fields declared as choices.",
        choices.length === 0
          ? "This type has no choice field to filter by."
          : `Filter by ${choices.map((each) => each.name).join(", ")}.`,
      );
    if (!(field.options ?? []).includes(value))
      throw refuse(
        "records.filter_value",
        `where.${name}`,
        value,
        "A choice filter is one of the field's declared options.",
        `Use ${(field.options ?? []).join(", ")}.`,
      );
  }
}

/**
 * Reads of records. A record is read when Cerbos allows `read` on its type and
 * the person may `query` every catalog dataset containing its entity model
 * (for an attach type, its metric). A period record, a target, is read only by
 * a person who may see its metric's own value (target-access.ts). Row policies also restrict entity keys and
 * the stored scope of attachments.
 * A type or dataset the person may not read answers like a type that is missing.
 */
export function createRecordService({
  store,
  authorizer,
  catalog,
  recordTypes,
  apps = [],
  pool,
  queries,
  audit,
  maskingKey,
  tagPolicies = catalogTagPolicies(pool),
  findScan = { batch: FIND_SCAN_BATCH, rounds: FIND_SCAN_BATCHES },
}: RecordDeps) {
  const sealKey = createHash("sha256")
    .update("records.find.cursor")
    .update(maskingKey ?? processKey)
    .digest();
  /**
   * Every cursor is sealed to the reader, the type and the filters and page
   * size it was made for, so it can be neither read nor made by hand, and a
   * position is only ever used as it was given: a reader cannot choose where a
   * scan starts or ends, and so cannot find where records they may not see lie.
   */
  const scopeOf = (type: string, query: FindQuery) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          type,
          Object.entries(query.where).sort(([a], [b]) => a.localeCompare(b)),
          query.metric ?? null,
          query.from ?? null,
          query.to ?? null,
          query.key ?? null,
          query.pageSize,
        ]),
      )
      .digest("hex");
  const aad = (principal: Principal, scope: string) =>
    Buffer.from(`${principal.id}|${scope}`);
  const sealCursor = (principal: Principal, scope: string, plain: string) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", sealKey, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(aad(principal, scope));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `s1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  };
  const openCursor = (principal: Principal, scope: string, cursor: string) => {
    let plain: string | null = null;
    if (cursor.startsWith("s1.")) {
      try {
        const raw = Buffer.from(cursor.slice(3), "base64url");
        const decipher = createDecipheriv(
          "aes-256-gcm",
          sealKey,
          raw.subarray(0, 12),
          { authTagLength: 16 },
        );
        decipher.setAAD(aad(principal, scope));
        decipher.setAuthTag(raw.subarray(12, 28));
        plain = Buffer.concat([
          decipher.update(raw.subarray(28)),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        plain = null;
      }
    }
    const parsed = plain === null ? null : PLAIN_CURSOR.exec(plain);
    if (parsed === null)
      throw refuse(
        "records.cursor_invalid",
        "cursor",
        cursor.slice(0, 40),
        "A cursor is the next_cursor of the page before, with the same filters and page_size, read by the same caller.",
        "Send next_cursor unchanged with the same filters, or start again without a cursor.",
      );
    return { at: parsed[1] ?? "", id: parsed[2] ?? "" };
  };
  const byName = new Map(recordTypes.map((type) => [type.name, type]));
  const targetAccess = createTargetAccess({
    pool,
    authorizer,
    tagPolicies,
    ...(queries && { queries }),
  });

  /**
   * Refuses a read for the page of an app this person may not open, one that is
   * paused, or one whose file does not list the type, which answers like a type that
   * does not exist. The web app names the app, so the answer goes to that app's
   * origin. Asked at every read: an open page keeps asking after any of it changed.
   */
  async function admitApp(principal: Principal, name: string, type: string) {
    const found = (await openApps(authorizer, principal, apps)).find(
      ({ app }) => app.name === name,
    );
    if (found === undefined) throw notFound("app_not_found");
    await refusePausedApp(pool, found.app);
    if (found.app.records?.includes(type) !== true)
      throw notFound("record_type_not_found");
  }

  /**
   * Says who wrote each record, by the rule every name follows (nameFor).
   * An id two kinds of account share names nobody.
   */
  async function named(
    principal: Principal,
    records: RecordAnswer[],
  ): Promise<RecordAnswer[]> {
    if (records.length === 0 || !mayNamePeople(principal)) return records;
    // Versions have no author kind. Two credential types can identify the
    // same service account, but different kinds with one ID are ambiguous.
    const { rows } = await pool.query<{ id: string; name: string }>(
      `select id,min(name) as name from (
         select id,name,'person' as kind from "user" where id=any($1::text[])
         union select name,name,'service_account' from service_account where name=any($1::text[])
         union select substr(client_id,4),substr(client_id,4),'service_account' from service_account_key
         where client_id=any(select 'sa:' || wanted from unnest($1::text[]) as wanted)
         union select 'alerts','Alerts','system' where 'alerts'=any($1::text[])
       ) candidates group by id having count(*)=1`,
      [[...new Set(records.map((record) => record.author))]],
    );
    const names = new Map(rows.map(({ id, name }) => [id, name]));
    return records.map((record) => ({
      ...record,
      author_name: nameFor(principal, names.get(record.author)),
    }));
  }

  /** A page export's release is rechecked for the tags its records show in the clear. */
  const foldIntoExport = async (principal: Principal, audit: MaskingAudit) => {
    if (principal.page_export)
      await pool.query(
        "select public.page_export_note_masking($1::uuid,$2::jsonb)",
        [principal.page_export.id, JSON.stringify(audit)],
      );
  };

  /**
   * Refuses the targets of a metric whose own value this reader may not see,
   * with the value's refusal, and answers the decision for the audit row
   * otherwise. Records that are no targets are not asked about.
   */
  async function readTargets(
    principal: Principal,
    type: CatalogRecordType,
    metric: string | null | undefined,
    keepMasking: (audit: MaskingAudit) => void,
  ): Promise<MaskingAudit | undefined> {
    if (!holdsTargets(type)) return undefined;
    if (metric === null || metric === undefined)
      throw notFound("record_type_not_found");
    const { refusal, masking } = await targetAccess(principal, metric);
    if (masking) keepMasking(masking);
    if (refusal !== null) throw targetReadRefusal(refusal, metric);
    if (masking) await foldIntoExport(principal, masking);
    return masking;
  }

  /**
   * Masks every record's narrow for the reader, as a query masks its output
   * columns (narrow-masking.ts), and refuses a filter or a row rule on a
   * masked key. A page export's render folds the decision into the export's,
   * so its release is rechecked for the tags its notes show in the clear.
   */
  async function maskNarrows(
    principal: Principal,
    records: RecordAnswer[],
    read: {
      filters?: Record<string, string>;
      rules?: readonly NarrowRowRule[];
      split: { metric: string | null | undefined } | null;
    },
    keepMasking?: (audit: MaskingAudit) => void,
  ): Promise<{ records: RecordAnswer[]; masking?: MaskingAudit }> {
    const filters = Object.keys(read.filters ?? {});
    const ruled = (read.rules ?? []).flatMap((rule) => rule.keys);
    const keys = new Set([
      ...filters,
      ...ruled,
      ...records.flatMap((record) => Object.keys(record.narrow)),
    ]);
    if (keys.size === 0) return { records };
    const masking = await narrowMasking(
      {
        db: pool,
        authorizer,
        policies: tagPolicies,
        key: maskingKey,
        ...(keepMasking && { record: keepMasking }),
      },
      principal,
      (db) => narrowFields(db, keys, read.split),
    );
    if (masking === null) return { records };
    masking.refuseFilters(ruled, "row_rule");
    masking.refuseFilters(filters);
    const masked = records.map((record) => {
      const { narrow, masked_fields } = masking.apply(record.narrow);
      return masked_fields.length === 0
        ? record
        : { ...record, narrow, masked_fields };
    });
    if (masking.decided) await foldIntoExport(principal, masking.audit);
    return { records: masked, masking: masking.audit };
  }

  /**
   * Those of these metrics whose alert follow-ups are left out. An alert opens
   * one, so it says the alert fired, which an assistant is not told of a metric
   * whose value the ceiling takes from it. None for a person.
   */
  async function withoutFollowUps(
    principal: Principal,
    metrics: readonly { metric: string; datasets: readonly string[] }[],
  ): Promise<string[]> {
    const named = ({ metric, datasets }: (typeof metrics)[number]) =>
      datasets.map((dataset) => `${dataset}.${metric}`);
    const hidden = await hiddenFromAssistant(
      { pool, authorizer, datasets: catalog, queries },
      principal,
      metrics.flatMap(named),
    );
    return metrics
      .filter((each) => named(each).some((name) => hidden.has(name)))
      .map(({ metric }) => metric);
  }

  /** Cerbos `read` on the type and `query` on every dataset, asked together; any refusal is not-found. */
  async function decide(
    principal: Principal,
    type: CatalogRecordType | undefined,
    datasets: string[],
    attachmentMetric?: string,
  ): Promise<CatalogRecordType> {
    const { allowed } = await recordReadDecisions(
      pool,
      authorizer,
      catalog,
      principal,
      [{ type, datasets }],
    );
    const sources =
      type &&
      (attachmentMetric === undefined
        ? principal.page_export?.record_sources[type.name]
        : principal.page_export?.attachment_sources?.[type.name]?.[
            attachmentMetric
          ]);
    if (
      type === undefined ||
      !allowed[0] ||
      (principal.page_export &&
        !datasets.every(
          (dataset) =>
            sources?.includes(dataset) &&
            (principal.page_export?.row_scopes[dataset] ?? null) ===
              rowScopeFingerprint(catalog, principal, dataset),
        ))
    )
      throw notFound("record_type_not_found");
    if (principal.observePreviewCatalog) {
      await principal.observePreviewCatalog([
        `record:${type.name}`,
        ...datasets.map((dataset) => `query:${dataset}`),
        ...(attachmentMetric ? [`attachment:${attachmentMetric}`] : []),
      ]);
    }
    return type;
  }

  const auditId = (name: string) =>
    byName.has(name) ? `record:${name}` : invalidName(name);

  /** The app a read says it is for, as the audit row has it: a declared one's name. */
  const auditApp = (app: string | undefined) =>
    app === undefined || apps.some(({ name }) => name === app)
      ? app
      : invalidName(app);

  const rowScoped = (principal: Principal, datasets: string[]) =>
    datasets.some(
      (dataset) => rowScopeFingerprint(catalog, principal, dataset) !== null,
    );

  async function readableKeys(
    principal: Principal,
    datasets: string[],
    type: CatalogRecordType,
    keys: string[],
  ) {
    if (!rowScoped(principal, datasets)) return keys;
    if (queries === undefined || type.key === undefined)
      throw notFound("record_type_not_found");
    const visible = await visibleEntityKeys(
      queries,
      catalog,
      principal,
      datasets,
      type.key,
      keys,
    );
    return keys.filter((key) => visible.has(key));
  }

  /** The current, shown records of an attach type whose range overlaps the period and that fit the narrowing. */
  const listByAttachment = (
    principal: Principal,
    name: string,
    query: AttachmentQuery,
    requestId?: string,
  ) =>
    auditedRead(
      audit,
      "record_read",
      principal,
      auditId(name),
      async (keepMasking) => {
        refuseQualifiedMetric(query.metric);
        const declared = byName.get(name);
        // A type read in the wrong form answers like a missing type.
        const attach = declared?.attach === undefined ? undefined : declared;
        const datasets = await recordDatasets(pool, attach, {
          metric: query.metric,
        });
        const type = await decide(principal, attach, datasets, query.metric);
        // Before the row rules and the records: a refusal says nothing of them.
        const target = await readTargets(
          principal,
          type,
          query.metric,
          keepMasking,
        );
        const rowRules = await recordNarrowRules(
          pool,
          catalog,
          principal,
          datasets,
          splitOf(attach, query.metric),
        );
        const stored = await store.currentByAttachment(
          name,
          query.metric,
          query.from,
          query.to,
          {
            ...query,
            rowRules,
            noFollowUps:
              (
                await withoutFollowUps(principal, [
                  { metric: query.metric, datasets },
                ])
              ).length > 0,
          },
        );
        const { records, masking } = await maskNarrows(
          principal,
          stored.map(answerOf),
          {
            ...(query.narrow && { filters: query.narrow }),
            rules: rowRules,
            split:
              attach?.attach?.date === "period"
                ? { metric: query.metric }
                : null,
          },
          (audit) => {
            keepMasking(joinedMasking(target, audit) ?? audit);
          },
        );
        const decided = joinedMasking(target, masking);
        return {
          ...(decided && { masking: decided }),
          answer: {
            records:
              query.names === false ? records : await named(principal, records),
            ...(query.limit === undefined
              ? {}
              : {
                  truncated: Math.max(
                    0,
                    Number(stored[0]?.matched_count ?? 0) - records.length,
                  ),
                }),
          },
          rows: records.length,
        };
      },
      requestId,
    );

  return {
    /** The current, shown records of an entity type on up to MAX_KEYS keys, newest first. */
    listByKeys: (
      principal: Principal,
      name: string,
      keys: string[],
      requestId?: string,
      /** The app whose page is told the answer. It holds the keys already. */
      app?: string,
    ) =>
      auditedRead(
        audit,
        "record_read",
        principal,
        auditId(name),
        async (keepMasking) => {
          if (app !== undefined) await admitApp(principal, app, name);
          if (keys.length < 1 || keys.length > MAX_KEYS)
            throw refuse(
              "records.too_many_keys",
              "keys",
              String(keys.length),
              `1 to ${String(MAX_KEYS)} keys`,
              `Ask for at most ${String(MAX_KEYS)} keys, then ask again for the rest.`,
            );
          const declared = byName.get(name);
          // A type read in the wrong form answers like a missing type.
          const entity = declared?.entity;
          const datasets =
            entity === undefined ? [] : await recordDatasets(pool, declared);
          const type = await decide(
            principal,
            entity === undefined ? undefined : declared,
            datasets,
          );
          const visible = await readableKeys(principal, datasets, type, keys);
          const { records, masking } = await maskNarrows(
            principal,
            (visible.length === 0
              ? []
              : await store.currentByKeys(name, visible)
            )
              .map(answerOf)
              .sort(
                (a, b) =>
                  b.updated_at.localeCompare(a.updated_at) ||
                  a.id.localeCompare(b.id),
              ),
            { split: null },
            keepMasking,
          );
          return {
            answer: { records: await named(principal, records) },
            rows: records.length,
            ...(masking && { masking }),
          };
        },
        requestId,
        auditApp(app),
      ),

    /**
     * One page of the current, shown records of a type that fit the filters,
     * most recently updated first. The read of the screens: Cerbos decides the
     * type and every dataset (each metric of an attach type, which is listed
     * across the metrics this reader may read), row rules cut entity keys and
     * stored scopes, and narrow values come masked.
     */
    find: (
      principal: Principal,
      name: string,
      query: FindQuery,
      requestId?: string,
    ) =>
      auditedRead(
        audit,
        "record_read",
        principal,
        auditId(name),
        async (keepMasking) => {
          const { app } = query;
          if (app !== undefined) await admitApp(principal, app, name);
          const declared = byName.get(name);
          if (declared === undefined || principal.page_export)
            throw notFound("record_type_not_found");
          // Before any refusal that says what the type is: a reader who may not read it learns nothing.
          const [typeAllowed] = await authorizer.authorize(
            principal,
            { record_type: ["read"] },
            [recordTypeResource(declared)],
          );
          if (typeAllowed !== true) throw notFound("record_type_not_found");
          if (holdsTargets(declared))
            throw refuse(
              "records.find_period_type",
              "type",
              name,
              "A type whose records are targets is not listed.",
              "Read targets through the budget routes, or by metric and period with GET /api/v1/records/{type}.",
            );
          refuseQualifiedMetric(query.metric ?? "");
          let datasets: string[] = [];
          let metrics: string[] | undefined;
          let noFollowUps: string[] = [];
          let rules: (NarrowRowRule & { metric?: string })[] = [];
          if (declared.entity !== undefined) {
            datasets = await recordDatasets(pool, declared);
            await decide(principal, declared, datasets);
            // An app's page is another origin, where a tagged key stays away also
            // from a person who may see it (D7).
            if (
              app !== undefined &&
              query.key === undefined &&
              (declared.key === undefined ||
                !(await keysMayLeave({ pool, authorizer }, principal, {
                  by: declared.key,
                  unmask: [],
                })))
            )
              throw keysStay();
            // A list names keys the reader did not bring: a key a policy tag
            // masks for them is not listed (a read by key shows only the key sent).
            if (query.key === undefined && declared.key !== undefined) {
              const dimension = declared.key;
              const masking = await narrowMasking(
                {
                  db: pool,
                  authorizer,
                  policies: tagPolicies,
                  key: maskingKey,
                  record: keepMasking,
                },
                principal,
                new Map([[dimension, [dimension]]]),
              );
              if (
                masking !== null &&
                masking.apply({ [dimension]: "" }).masked_fields.length > 0
              )
                throw new ServiceError(
                  403,
                  "masked_field_denied",
                  `The key ${dimension} of this type carries a policy tag that is masked for you, so its keys are not listed.`,
                  undefined,
                  {
                    field: "key",
                    value: dimension,
                    rule: "A list of records names their keys, and a masked key would be shown in the clear.",
                    suggestion:
                      "Send key with the value you already hold, or ask for the tag that unmasks the key.",
                  },
                );
            }
          } else {
            const candidates =
              query.metric === undefined
                ? await store.attachedMetrics(name, FIND_METRICS_MAX)
                : [query.metric];
            if (candidates.length > FIND_METRICS_MAX)
              throw refuse(
                "records.find_needs_metric",
                "metric",
                "",
                `At most ${String(FIND_METRICS_MAX)} metrics hold this type for a list across metrics.`,
                "Send metric, with the bare metric name.",
              );
            const each = await Promise.all(
              candidates.map(async (metric) => ({
                metric,
                datasets: await recordDatasets(pool, declared, { metric }),
              })),
            );
            const { allowed } = await recordReadDecisions(
              pool,
              authorizer,
              catalog,
              principal,
              each.map(({ datasets }) => ({ type: declared, datasets })),
            );
            const readable = each.filter((_, index) => allowed[index]);
            // Metrics the reader may not read are absent, as on the screens.
            if (readable.length === 0) {
              checkFind(declared, query);
              if (query.cursor !== undefined)
                openCursor(principal, scopeOf(name, query), query.cursor);
              return { answer: { records: [], next_cursor: null }, rows: 0 };
            }
            if (principal.observePreviewCatalog)
              await principal.observePreviewCatalog([
                `record:${name}`,
                ...readable.flatMap(({ metric, datasets }) => [
                  ...datasets.map((dataset) => `query:${dataset}`),
                  `attachment:${metric}`,
                ]),
              ]);
            metrics = readable.map(({ metric }) => metric);
            noFollowUps = await withoutFollowUps(principal, readable);
            rules = (
              await Promise.all(
                readable.map(async ({ metric, datasets }) =>
                  (
                    await recordNarrowRules(
                      pool,
                      catalog,
                      principal,
                      datasets,
                      splitOf(declared, metric),
                    )
                  ).map((rule) => ({ ...rule, metric })),
                ),
              )
            ).flat();
          }
          // After the decision: a refusal says nothing to a reader who may not read the type.
          checkFind(declared, query);
          const scoped =
            declared.entity !== undefined && rowScoped(principal, datasets);
          const batch = scoped ? findScan.batch : query.pageSize + 1;
          const kept: (StoredRecord & { cursor: string })[] = [];
          const scope = scopeOf(name, query);
          let after =
            query.cursor === undefined
              ? undefined
              : openCursor(principal, scope, query.cursor);
          let next: string | null = null;
          scan: for (
            let round = 0;
            round < (scoped ? findScan.rounds : 1);
            round++
          ) {
            const rows = await store.findCurrent(name, {
              where: query.where,
              ...(metrics && { metrics }),
              noFollowUps,
              ...(query.key !== undefined && { key: query.key }),
              ...(query.from !== undefined &&
                query.to !== undefined && {
                  range: { from: query.from, to: query.to },
                }),
              rules,
              ...(after && { after }),
              limit: batch,
            });
            const visible = scoped
              ? new Set(
                  await readableKeys(principal, datasets, declared, [
                    ...new Set(rows.flatMap((row) => row.entity_key ?? [])),
                  ]),
                )
              : null;
            for (const row of rows) {
              if (visible !== null && !visible.has(row.entity_key ?? ""))
                continue;
              if (kept.length === query.pageSize) {
                // One more than a page: the reader reads on from the last kept.
                const held = kept[query.pageSize - 1]?.cursor;
                next =
                  held === undefined
                    ? null
                    : sealCursor(principal, scope, held);
                break scan;
              }
              kept.push(row);
            }
            const last = rows.at(-1);
            if (rows.length < batch || last === undefined) break;
            // The scan stopped before the store ran out: read on from here.
            if (round === findScan.rounds - 1)
              next = sealCursor(principal, scope, last.cursor);
            const [at = "", id = ""] = last.cursor.split("_");
            after = { at, id };
          }
          const page = kept;
          const { records, masking } = await maskNarrows(
            principal,
            page.map(answerOf),
            { rules, split: null },
            keepMasking,
          );
          return {
            answer: {
              records: await named(principal, records),
              next_cursor: next,
            },
            rows: records.length,
            ...(masking && { masking }),
          };
        },
        requestId,
        auditApp(query.app),
      ),

    listByAttachment,

    /**
     * A metric's notes: the shown `annotation` records whose range overlaps
     * from..to, newest first and at most ANNOTATION_LIMIT, with how many more
     * there are. None for a visitor or an export renderer, as with verified
     * answers; none when the project lacks the type, the reader may not read
     * it, or its split binding conflicts. A failed audit still fails the read.
     */
    async metricNotes(
      principal: Principal,
      metric: string,
      window: {
        from: string;
        to: string;
        /**
         * A picked member of a breakdown: notes narrowed to another value of
         * it are left out. A period type narrows by the breakdown's name, as
         * its records split; any other type by the breakdown's qualified field.
         */
        member?: { breakdown: string; field: string; value: string };
      },
      requestId?: string,
    ): Promise<{ annotations: RecordAnswer[]; annotations_truncated: number }> {
      const none = { annotations: [], annotations_truncated: 0 };
      const attach = byName.get(ANNOTATION_TYPE)?.attach;
      if (principal.kind === "anonymous" || principal.page_export || !attach)
        return none;
      const { member, ...period } = window;
      try {
        const { records, truncated } = await listByAttachment(
          principal,
          ANNOTATION_TYPE,
          {
            metric,
            ...period,
            ...(member && {
              narrow: {
                [attach.date === "period" ? member.breakdown : member.field]:
                  member.value,
              },
            }),
            narrower: true,
            newest: true,
            limit: ANNOTATION_LIMIT,
          },
          requestId,
        );
        return { annotations: records, annotations_truncated: truncated ?? 0 };
      } catch (error) {
        if (
          error instanceof ServiceError &&
          ((error.status === 404 && error.code === "record_type_not_found") ||
            (error.status === 409 &&
              error.code === "records.split_binding_conflict") ||
            // A picked member of a breakdown masked for the reader: its
            // notes would answer a filter on a masked value.
            // So do those of a metric whose value is withheld, where the
            // project's notes are period records.
            (error.status === 403 &&
              (error.code === "masked_field_filter" ||
                error.code === "masked_field_denied" ||
                error.code === "masked_field_use")))
        )
          return none;
        throw error;
      }
    },

    /** Every version of one record, hidden ones marked, for a person who may read the record. */
    history: (
      principal: Principal,
      name: string,
      id: string,
      requestId?: string,
    ) =>
      auditedRead(
        audit,
        "record_read",
        principal,
        auditId(name),
        async (keepMasking) => {
          const declared = byName.get(name);
          let datasets: string[];
          let narrowRules: NarrowRowRule[] = [];
          let targets: MaskingAudit | undefined;
          if (declared?.attach === undefined) {
            datasets =
              declared?.entity === undefined
                ? []
                : await recordDatasets(pool, declared);
            await decide(
              principal,
              declared?.entity === undefined ? undefined : declared,
              datasets,
            );
          } else {
            datasets = [];
          }
          if (declared === undefined || !UUID.test(id))
            throw notFound("record_type_not_found");
          if (declared.attach !== undefined || rowScoped(principal, datasets)) {
            const {
              rows: [target],
            } = await pool.query<
              Pick<StoredRecord, "entity_key" | "attach_metric" | "narrow">
            >(
              "select entity_key,attach_metric,narrow from record where type=$1 and id=$2",
              [name, id],
            );
            if (target === undefined) throw notFound("record_type_not_found");
            if (declared.attach !== undefined) {
              const metric = target.attach_metric;
              datasets = await recordDatasets(pool, declared, { metric });
              await decide(principal, declared, datasets, metric ?? undefined);
              if (
                metric !== null &&
                (await withoutFollowUps(principal, [{ metric, datasets }]))
                  .length > 0 &&
                (
                  await pool.query(
                    "select 1 from alert_follow_up where record_id=$1",
                    [id],
                  )
                ).rows.length > 0
              )
                throw notFound("record_type_not_found");
              // As every refusal below: one for this id would confirm it exists.
              targets = await readTargets(
                principal,
                declared,
                metric,
                keepMasking,
              ).catch((error: unknown) => {
                if (error instanceof ServiceError && error.status === 403)
                  throw notFound("record_type_not_found");
                throw error;
              });
              // A split key bound to several fields refuses a list read. The
              // history answers like a missing record instead, because a
              // refusal for this id would tell the reader the record exists.
              const rules = await recordNarrowRules(
                pool,
                catalog,
                principal,
                datasets,
                splitOf(declared, metric),
              ).catch((error: unknown) => {
                if (
                  error instanceof ServiceError &&
                  error.code === "records.split_binding_conflict"
                )
                  throw notFound("record_type_not_found");
                throw error;
              });
              // A row rule on a key masked for the reader is refused before
              // it is matched, as the list refuses it: a refusal for a match
              // and not-found for a miss would answer for a masked value.
              // Here the refusal answers like a missing record, as the split
              // binding conflict above does: a refusal only for an existing
              // id would tell the reader the record exists.
              await maskNarrows(
                principal,
                [],
                {
                  rules,
                  split: declared.attach.date === "period" ? { metric } : null,
                },
                (audit) => {
                  keepMasking(joinedMasking(targets, audit) ?? audit);
                },
              ).catch((error: unknown) => {
                if (
                  error instanceof ServiceError &&
                  (error.code === "masked_field_filter" ||
                    error.code === "masked_field_denied")
                )
                  throw notFound("record_type_not_found");
                throw error;
              });
              if (!narrowMeetsRules(rules, target.narrow))
                throw notFound("record_type_not_found");
              narrowRules = rules;
            } else if (
              target.entity_key === null ||
              (
                await readableKeys(principal, datasets, declared, [
                  target.entity_key,
                ])
              ).length === 0
            ) {
              throw notFound("record_type_not_found");
            }
          }
          const versions = await store.history(name, id);
          if (versions.length === 0) throw notFound("record_type_not_found");
          const { records, masking } = await maskNarrows(
            principal,
            versions.map(answerOf),
            {
              rules: narrowRules,
              split:
                declared.attach?.date === "period"
                  ? { metric: versions[0]?.attach_metric }
                  : null,
            },
            (audit) => {
              keepMasking(joinedMasking(targets, audit) ?? audit);
            },
          );
          const decided = joinedMasking(targets, masking);
          return {
            answer: { records: await named(principal, records) },
            rows: records.length,
            ...(decided && { masking: decided }),
          };
        },
        requestId,
      ),
  };
}

export type RecordService = ReturnType<typeof createRecordService>;

/** The limiter of the records routes; `perMinute` is MB_RECORD_READS_PER_MINUTE. */
export const recordReadLimiter = (
  pool: Pool,
  perMinute: number = RECORD_READ_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute, windowSeconds: 60 });

/**
 * Lets a read of the records routes begin, or refuses it. It counts a person's
 * own browser session alone: an app in front of them reads through that session
 * with mb.records, from a page nobody here reviewed. The count has a name of its
 * own in the ordinary bucket, as an app's tokens have (apps.ts), so it spends
 * none of their queries. Only a window's first refusal is recorded.
 */
export const createRecordAdmission =
  ({
    limiter,
    audit,
    types,
  }: {
    limiter: Pick<RateLimiter, "take">;
    audit: AuditLog;
    types: readonly Pick<CatalogRecordType, "name">[];
  }) =>
  async (principal: Principal, requestId: string, type: string) => {
    // An export draws a page it has claimed, under limits of its own.
    if (!readsInBrowser(principal) || principal.page_export !== undefined)
      return;
    try {
      const taken = await limiter.take(
        { ...principal, id: `records:${principal.id}` },
        true,
      );
      if (taken.allowed) return;
      if (taken.first === true)
        await audit.record({
          principal,
          requestId,
          action: "view",
          resource: {
            kind: "record_read",
            id: types.some(({ name }) => name === type)
              ? `record:${type}`
              : invalidName(type),
          },
          decision: "deny",
          status: "rate_limited",
          reason: "rate_limited",
        });
      throw new ServiceError(
        429,
        "rate_limited",
        `Too many record reads this minute. Retry after ${String(taken.retryAfter)} s.`,
        taken.retryAfter,
      );
    } catch (cause) {
      throw cause instanceof ServiceError ? cause : unavailable(cause);
    }
  };
export type RecordAdmission = ReturnType<typeof createRecordAdmission>;

/**
 * get_metric's notes: the newest on the metric whatever their date, for a
 * metric of the semantic layer, never a library template.
 */
export async function metricNotesOf(
  notes: Pick<RecordService, "metricNotes"> | undefined,
  principal: Principal,
  metric: { id: string; name: string },
  requestId?: string,
) {
  if (notes === undefined || !metric.id.startsWith("metric:")) return {};
  return notes.metricNotes(
    principal,
    metric.name,
    { from: "0001-01-01", to: "9999-12-31" },
    requestId,
  );
}
