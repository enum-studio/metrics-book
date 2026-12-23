import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { z } from "zod";
import {
  AuthorizerUnavailable,
  type AccessResource,
  type Authorizer,
} from "../access/authorize.js";
import { withoutLabelTags } from "../access/labels.js";
import {
  recordTypeResource,
  rolesNamed,
  type PageCatalog,
  type RecordOwnerInputs,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { needsConsent } from "../auth/client-ids.js";
import { checkBudgetItems, checkBudgetValue } from "./budget-input.js";
import { RECORD_CODES } from "./codes.js";
import { ServiceError, unavailable } from "./query.js";
import type { NarrowRowRule } from "./row-scope.js";

/** The SQLSTATE record_refuse raises, with {code, field, value, rule} as DETAIL. */
export const RECORD_REFUSAL_SQLSTATE = "MBR01";

type RecordRefusalCode = (typeof RECORD_CODES)[number];

const STATUS: Record<RecordRefusalCode, 400 | 403 | 404 | 409> = {
  "records.field_unknown": 400,
  "records.field_required": 400,
  "records.field_type": 400,
  "records.field_too_long": 400,
  "records.field_out_of_range": 400,
  "records.field_scale": 400,
  "records.choice_unknown": 400,
  "records.person_unknown": 400,
  "records.type_retired": 409,
  "records.type_unknown": 404,
  "records.target_invalid": 400,
  "records.record_unknown": 404,
  "records.edit_own": 403,
  "records.edit_none": 403,
  "records.follow_up_action_required": 403,
  "records.period_taken": 409,
  "records.split_and_total": 409,
  "records.split_conflict": 409,
  "records.split_value_case": 409,
  "records.period_overlaps": 409,
  "records.period_closed": 409,
  "records.period_closed_has_target": 409,
  "records.days_incomplete": 409,
  "records.replace_uncovered": 409,
};

const SUGGESTION: Record<RecordRefusalCode, string> = {
  "records.split_value_case": "Use the spelling of the existing split value.",
  "records.split_and_total":
    "Hide the existing total or split records before changing the budget level.",
  "records.split_conflict":
    "Use the existing split dimension, or hide its records before changing dimension.",
  "records.field_unknown": "Send only the fields the record type declares.",
  "records.field_required": "Send a value for every required field.",
  "records.field_type": "Send the value as the field's declared type.",
  "records.field_too_long": "Shorten the text to the field's maximum.",
  "records.field_out_of_range": "Send a number within the field's limits.",
  "records.field_scale":
    "Send a number with no more decimals than the field declares.",
  "records.choice_unknown": "Send one of the field's options.",
  "records.person_unknown": "Send the id of a person who can sign in.",
  "records.type_retired":
    "Write to a record type the project declares; this one was removed.",
  "records.type_unknown": "Write to a record type the project declares.",
  "records.target_invalid":
    "Attach the record the way its type declares: an entity key, or a metric and a date.",
  "records.record_unknown": "List the type's records and use an id it returns.",
  "records.edit_own": "Ask the record's author to change it.",
  "records.edit_none": "Write a new record instead.",
  "records.follow_up_action_required":
    "Open the follow-up in Inbox and submit an explanation.",
  "records.period_taken":
    "Edit the record that holds this period, whose id is the value, instead of adding one.",
  "records.period_overlaps":
    "Use the grain of the record that holds the overlapping period, whose id is the value, or send replace: true with periods that cover it whole.",
  "records.period_closed":
    "Fill a closed period that has no target with backfill: true (mb budgets set --backfill). A closed target that exists changes only in a pull request that names the metric in expected_changes.",
  "records.period_closed_has_target":
    "Leave that closed period out: a closed target does not change. Backfill the periods that have none, or change this one in a pull request that names the metric in expected_changes.",
  "records.days_incomplete":
    "Send a value for every day of the month in one write; a day with no target to reach takes 0.",
  "records.replace_uncovered":
    "Send periods that cover the replaced record's whole period, or split it into months first.",
};

const problem = z.strictObject({
  code: z.enum(RECORD_CODES),
  field: z.string().nullable(),
  value: z.json(),
  rule: z.string(),
  suggestion: z.string().optional(),
});

export type RecordTarget =
  | { entity_key: string }
  | {
      attach_metric: string;
      attach_from: string;
      attach_to?: string | null;
      /** A period record's grain: attach_from and attach_to are its first and last day. */
      attach_grain?: string | null;
      narrow?: Record<string, string>;
    };

export type RecordFields = Record<string, z.core.util.JSONType>;

/** A record as stored, with the fields of one of its versions. */
export type StoredRecord = {
  id: string;
  type: string;
  entity_key: string | null;
  attach_metric: string | null;
  attach_from: string | null;
  attach_to: string | null;
  attach_grain: string | null;
  narrow: Record<string, string>;
  created_by: string;
  created_at: Date;
  version: number;
  fields: RecordFields;
  hidden: boolean;
  author: string;
  at: Date;
};

export type RecordWrite = { id: string; version: number };

export type BudgetItem = {
  attach_metric: string;
  attach_from: string;
  attach_to: string;
  attach_grain: string;
  narrow?: Record<string, string>;
  fields: { value: string };
};
export type BudgetChange = Omit<BudgetItem, "fields"> &
  RecordWrite & {
    old: string | null;
    new: string;
    change: "new" | "changed" | "unchanged";
    /** True when Postgres wrote the item as a backfill of a closed period. */
    backfill?: boolean;
  };
/** A record at another grain that a batch replaced: hidden, its history kept. */
export type BudgetReplaced = Omit<BudgetItem, "fields"> & {
  id: string;
  value: string;
};
export type BudgetBatch = {
  changes: BudgetChange[];
  replaced: BudgetReplaced[];
};

/** The first day of the current UTC month: a period before it is closed. */
const firstOfCurrentMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;

/** The most records one batch sets, and the most it replaces. */
export const MAX_BUDGET_BATCH = 400;

/** The dimension an item or record splits by, or null for a total. */
const splitOf = (narrow: Record<string, string> | undefined) =>
  Object.keys(narrow ?? {})[0] ?? null;

/** Whether two targets are at one level, and at one value of it. */
function sameSplit(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const dimension = splitOf(a);
  return (
    dimension === splitOf(b) &&
    (dimension === null || a?.[dimension] === b?.[dimension])
  );
}

/**
 * Whether the items hold every day of the record's period at its own split
 * value. ISO dates compare as text.
 */
function covers(items: readonly BudgetItem[], held: BudgetReplaced): boolean {
  const spans = items
    .filter(
      (item) =>
        item.attach_metric === held.attach_metric &&
        sameSplit(item.narrow, held.narrow),
    )
    .map((item) => ({ from: item.attach_from, to: item.attach_to }))
    .sort((a, b) => (a.from < b.from ? -1 : 1));
  let next = held.attach_from;
  for (const span of spans) {
    if (span.from > next) break;
    if (span.to >= next) {
      const day = new Date(`${span.to}T00:00:00Z`);
      day.setUTCDate(day.getUTCDate() + 1);
      next = day.toISOString().slice(0, 10);
    }
  }
  return next > held.attach_to;
}

/** Indexes refer to the caller's zero-based items array, never a resource name. */
export function batchRefusal(error: unknown, index: number): unknown {
  if (!(error instanceof ServiceError) || error.status === 404) return error;
  return new ServiceError(
    error.status,
    error.code,
    `items[${String(index)}]: ${error.message}`,
    error.retryAfter,
    {
      field: `items[${String(index)}]${error.field === null ? "" : `.${error.field}`}`,
      value: error.value ?? undefined,
      rule: error.rule ?? undefined,
      suggestion: error.suggestion ?? undefined,
    },
  );
}

const RECORD_COLUMNS = `r.id, r.type, r.entity_key, r.attach_metric, to_char(r.attach_from,'YYYY-MM-DD') as attach_from,
  to_char(r.attach_to,'YYYY-MM-DD') as attach_to, r.attach_grain, r.narrow, r.created_by, r.created_at,
  v.version, case when r.type='budget' then v.fields||jsonb_build_object('value',v.fields->>'value') else v.fields end as fields, v.hidden, v.author, v.at`;

// The current version of a record is its highest version.
const CURRENT = `select ${RECORD_COLUMNS} from record r
  cross join lateral (select * from record_version where record_id=r.id order by version desc limit 1) v`;

export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** What the store reads of the pages catalog: the record types and the actions that write them. */
export type RecordCatalog = Pick<PageCatalog, "actions" | "record_types">;

/**
 * The Cerbos resource for writing a record of the type: its entity, its edit
 * rule and the roles of every action that writes it. A type the catalog does
 * not declare has no writers, so only admin passes, and Postgres refuses it.
 */
export function writeRecordTypeResource(
  catalog: RecordCatalog,
  type: string,
  explains?: string,
  owner?: RecordOwnerInputs,
): AccessResource {
  const declared = catalog.record_types.find((each) => each.name === type);
  const writers = new Set(
    catalog.actions.flatMap((action) =>
      "records" in action.target &&
      (action.target.records === type ||
        (explains !== undefined &&
          action.target.records === explains &&
          action.target.explanation === type))
        ? rolesNamed(action)
        : [],
    ),
  );
  return recordTypeResource(declared ?? { name: type }, [...writers], owner);
}

/**
 * The Cerbos input a record write of the type on the metric is decided on:
 * the type's write resource, carrying for a type whose owners come from a
 * metric tag the owner inputs, which the write's audit row keeps. The record
 * store decides every write on it, and the owners answer's can_set previews
 * a budget write on it, so the preview and the write cannot disagree.
 *
 * The metric is the bare name a record holds. The runner keys a metric's node
 * by its dataset, so the dataset comes from the type's declaration: a name it
 * lists in no dataset or in two, or a type that attaches any metric, gives no
 * tags, never another node's. A metric that is not found gives no tags too, so
 * only admin passes, and Postgres refuses a target that does not fit. Label
 * tags never reach Cerbos.
 */
export async function recordWriteInput(
  reader: Pick<Pool, "query">,
  catalog: RecordCatalog,
  type: string,
  metric: string,
): Promise<{ resource: AccessResource; owner: RecordOwnerInputs | undefined }> {
  const declared = catalog.record_types.find((each) => each.name === type);
  if (declared?.owners_from === undefined)
    return {
      resource: writeRecordTypeResource(catalog, type),
      owner: undefined,
    };
  const listed = declared.attach?.metrics;
  const datasets =
    listed === undefined || listed === "any"
      ? []
      : listed
          .filter((each) => each.metric === metric)
          .map((each) => each.dataset);
  const dataset = datasets.length === 1 ? datasets[0] : undefined;
  const { rows } =
    dataset === undefined
      ? { rows: [] }
      : await reader.query<{ tags: unknown }>(
          "select attrs->'tags' as tags from catalog_node where id=$1 and kind='metric'",
          [`metric:${dataset}.${metric}`],
        );
  const tags = z.array(z.string()).safeParse(rows[0]?.tags);
  const owner: RecordOwnerInputs = {
    owners_from: declared.owners_from,
    metric,
    metric_tags: tags.success ? withoutLabelTags(tags.data).sort() : [],
  };
  return {
    resource: writeRecordTypeResource(catalog, type, undefined, owner),
    owner,
  };
}

/**
 * The roles an owner write's allow rested on, as the record_type rules that
 * decide owner writes output them (budget_owner_write and admin_write). Only
 * roles the principal holds count. Empty means the allow came from some other
 * rule, such as a project's older writers rule, and writes no budget.
 */
export function matchedOwnerRoles(
  roles: readonly string[],
  outputs: readonly unknown[],
): string[] {
  const held = new Set(roles);
  const matched = new Set(
    outputs.flatMap((output) => {
      const parsed = z
        .object({ matched_roles: z.array(z.string()) })
        .safeParse(output);
      return parsed.success
        ? parsed.data.matched_roles.filter((role) => held.has(role))
        : [];
    }),
  );
  return [...matched].sort();
}

/**
 * The credential record_apply checks is live: a person's session, the grant
 * of a connector the person allowed, or a service account's key. A connector
 * outlives the browser session that approved it (docs/decisions/auth.md), so
 * it writes on its grant, named by its client (connector_grant_live). The
 * browser and the CLI write only on their live session.
 */
function credential(principal: Principal): [string | null, string | null] {
  const { connection } = principal;
  if (principal.kind === "person")
    return connection?.kind === "oauth" && needsConsent(connection.id)
      ? ["oauth_grant", connection.id]
      : [
          "session",
          connection?.kind === "session"
            ? connection.id
            : (principal.sid ?? null),
        ];
  return connection?.kind === "api_key" || connection?.kind === "key_pair"
    ? [connection.kind, connection.id]
    : [null, null];
}

/**
 * Record reads and writes over record_apply. Cerbos decides each write on its
 * record type (rule 5); Postgres checks every field (rule 3).
 */
export function recordProblem(error: unknown) {
  const parsed = z
    .object({ code: z.literal(RECORD_REFUSAL_SQLSTATE), detail: z.string() })
    .safeParse(error);
  if (!parsed.success) return null;
  return problem.parse(JSON.parse(parsed.data.detail));
}

export function recordRefusal(
  type: string,
  detail: z.infer<typeof problem>,
  nearest: string | null = null,
): never {
  throw new ServiceError(
    STATUS[detail.code],
    detail.code,
    `${detail.field ?? type}: ${detail.rule}`,
    undefined,
    {
      field: detail.field ?? undefined,
      value:
        detail.value === null
          ? undefined
          : typeof detail.value === "object"
            ? JSON.stringify(detail.value)
            : detail.value,
      rule: detail.rule,
      suggestion:
        nearest === null
          ? (detail.suggestion ?? SUGGESTION[detail.code])
          : `Send "${nearest}", the nearest option.`,
    },
  );
}

/** What a write keeps of its action's totals, last in the write's transaction. */
type Settle = (client: PoolClient) => Promise<void>;

/** The lock Postgres takes to order writers of one metric's period records. */
async function lockMetric(client: PoolClient, type: string, metric: string) {
  await client.query(
    "select pg_advisory_xact_lock(hashtextextended(jsonb_build_array('record_period',$1::text,$2::text)::text,0))",
    [type, metric],
  );
}

export function createRecordStore(
  pool: Pick<Pool, "query" | "connect">,
  authorizer: Authorizer,
  catalog: RecordCatalog,
) {
  async function nearestOption(
    type: string,
    field: string,
    value: unknown,
  ): Promise<string | null> {
    const { rows } = await pool.query<{ options: string[] | null }>(
      "select array(select jsonb_array_elements_text(f->'options')) as options from record_type, jsonb_array_elements(fields) f where name=$1 and f->>'name'=$2",
      [type, field],
    );
    const options = rows[0]?.options ?? [];
    const given = String(value);
    return (
      options
        .map((option) => ({ option, distance: editDistance(given, option) }))
        .sort((a, b) => a.distance - b.distance)[0]?.option ?? null
    );
  }

  /**
   * The metric a record of an owner-edited type is on: a stored record's own,
   * else the target's. A type whose owners come from no tag reads nothing.
   */
  async function recordMetric(
    type: string,
    id: string | null,
    target: RecordTarget | null,
    reader: Pick<Pool, "query">,
  ): Promise<string> {
    const declared = catalog.record_types.find((each) => each.name === type);
    const given =
      target !== null && "attach_metric" in target ? target.attach_metric : "";
    if (declared?.owners_from === undefined || id === null) return given;
    const { rows } = await reader.query<{ attach_metric: string | null }>(
      "select attach_metric from record where id=$1::uuid and type=$2",
      [id, type],
    );
    return rows[0]?.attach_metric ?? "";
  }

  async function refusal(type: string, error: unknown): Promise<never> {
    const detail = recordProblem(error);
    if (detail === null) throw error;
    const nearest =
      detail.code === "records.choice_unknown" && detail.field !== null
        ? await nearestOption(type, detail.field, detail.value)
        : null;
    return recordRefusal(type, detail, nearest);
  }

  /**
   * Runs the deferred day check now, so it refuses as a statement and a dry
   * run, which never commits, refuses what the write would.
   */
  async function completeDays(client: PoolClient, type: string): Promise<void> {
    try {
      await client.query("set constraints record_days_complete immediate");
    } catch (error) {
      await refusal(type, error);
    }
  }

  /**
   * The live records at another grain that the items' periods meet, at the
   * level the items are entered at. Each must be covered whole: a record for
   * the year replaced by one month's days would lose its other months.
   * Records at another level stay, and Postgres refuses the write beside them.
   */
  async function replacedBy(
    client: PoolClient,
    items: readonly BudgetItem[],
  ): Promise<BudgetReplaced[]> {
    const { rows } = await client.query<BudgetReplaced>(
      `select r.id, r.attach_metric, to_char(r.attach_from,'YYYY-MM-DD') as attach_from,
        to_char(r.attach_to,'YYYY-MM-DD') as attach_to, r.attach_grain, r.narrow, v.fields->>'value' as value
      from record r
      cross join lateral (select hidden, fields from record_version where record_id=r.id order by version desc limit 1) v
      where r.type='budget' and not v.hidden and exists(
        select from jsonb_to_recordset($1::jsonb) as i(attach_metric text, attach_from date, attach_to date, attach_grain text, split text)
        where i.attach_metric=r.attach_metric and i.attach_grain<>r.attach_grain
          and i.attach_from<=r.attach_to and i.attach_to>=r.attach_from
          and i.split is not distinct from (select k from jsonb_object_keys(r.narrow) k limit 1))
      order by r.attach_metric, r.attach_from, r.id
      limit ${String(MAX_BUDGET_BATCH + 1)}`,
      [
        JSON.stringify(
          items.map((item) => ({
            attach_metric: item.attach_metric,
            attach_from: item.attach_from,
            attach_to: item.attach_to,
            attach_grain: item.attach_grain,
            split: splitOf(item.narrow),
          })),
        ),
      ],
    );
    if (rows.length > MAX_BUDGET_BATCH)
      throw new ServiceError(
        400,
        "actions.batch_size",
        "The write replaces too many budgets.",
        undefined,
        {
          field: "replace",
          value: rows.length,
          rule: `at most ${String(MAX_BUDGET_BATCH)} replaced records`,
          suggestion:
            "Send fewer periods at a time, or replace days by their month first and the months after.",
        },
      );
    for (const held of rows)
      if (!covers(items, held)) {
        // A split value the caller did not send may be one they cannot read, so
        // the refusal says only that a value is missing, never which record.
        const sent = items.some(
          (item) =>
            item.attach_metric === held.attach_metric &&
            sameSplit(item.narrow, held.narrow),
        );
        return recordRefusal("budget", {
          code: "records.replace_uncovered",
          field: "replace",
          value: sent ? held.id : null,
          rule: sent
            ? `periods that cover the replaced ${held.attach_grain} from ${held.attach_from} to ${held.attach_to} whole, for the same split value`
            : "periods that cover every replaced target whole, for every split value that has one",
        });
      }
    return rows;
  }

  /**
   * A dry run asks Postgres for every check, then rolls the write back. A write
   * to a stored period record takes its metric's lock first, as a batch does:
   * the day check takes it at commit, after the row, and two writers that lock
   * the two in opposite order would stop each other.
   */
  async function send<Row extends QueryResultRow>(
    dryRun: boolean,
    text: string,
    values: unknown[],
    period?: { type: string; metric: string },
    settle?: Settle,
  ): Promise<QueryResult<Row>> {
    if (!dryRun && period === undefined && settle === undefined)
      return pool.query<Row>(text, values);
    const client = await pool.connect();
    try {
      await client.query("begin isolation level read committed");
      if (period !== undefined)
        await lockMetric(client, period.type, period.metric);
      const result = await client.query<Row>(text, values);
      await client.query("set constraints all immediate");
      if (!dryRun) {
        await settle?.(client);
        await client.query("commit");
      }
      return result;
    } finally {
      await client.query("rollback").then(
        () => {
          client.release();
        },
        (cause: unknown) => {
          client.release(true);
          throw cause;
        },
      );
    }
  }

  /** Whether Cerbos lets the principal write the type's records of a metric, and why. */
  async function decideWrite(
    principal: Principal,
    type: string,
    metric: string,
    reader: Pick<Pool, "query">,
    backfilling = false,
  ) {
    // A backfill is its own Cerbos action, so a project's policy can keep it
    // narrower than the write of an open period.
    const action = backfilling ? "backfill" : "write";
    const { resource, owner } = await recordWriteInput(
      reader,
      catalog,
      type,
      metric,
    );
    let allowed: boolean;
    let matched: string[] = [];
    try {
      if (owner === undefined)
        [allowed = false] = await authorizer.authorize(principal, action, [
          resource,
        ]);
      else {
        // Cerbos names the roles an owner write's allow rested on. An
        // authorizer that cannot say gives no basis, so the write is refused.
        const decision = (await authorizer.decide?.(
          principal,
          action,
          resource,
        )) ?? { allowed: false, outputs: [] };
        allowed = decision.allowed;
        if (allowed)
          matched = matchedOwnerRoles(principal.roles, decision.outputs);
      }
    } catch (error) {
      if (error instanceof AuthorizerUnavailable) throw unavailable(error);
      throw error;
    }
    // An allow with no owner or admin role came from a rule that writes no
    // budget, such as an older project's writers rule: refuse it, audited.
    const unexplained = owner !== undefined && allowed && matched.length === 0;
    if (unexplained) allowed = false;
    const decisionInputs =
      owner === undefined && !backfilling
        ? null
        : {
            ...owner,
            matched_roles: matched,
            ...(unexplained && { allowed_without_owner_role: true }),
            ...(backfilling && { backfill: true }),
          };
    return { allowed, owner, decisionInputs };
  }

  async function apply<Written extends RecordWrite = RecordWrite>(
    principal: Principal,
    requestId: string,
    operation: "create" | "edit" | "hide",
    type: string,
    id: string | null,
    target: RecordTarget | null,
    fields: RecordFields | null,
    dryRun: boolean,
    transaction?: { client: PoolClient; denied: (values: unknown[]) => void },
    backfill = false,
    settle?: Settle,
  ): Promise<Written> {
    if (principal.kind === "anonymous")
      throw new ServiceError(403, "forbidden", "Sign in to write records.");
    if (principal.impersonation)
      throw new ServiceError(
        403,
        "access.impersonation_read_only",
        "Impersonation is read only: end it to write records.",
      );
    if (type === "budget" && operation !== "hide") {
      if (principal.kind !== "person")
        throw new ServiceError(
          403,
          "access.person_required",
          "Sign in as yourself to set budgets.",
          undefined,
          {
            field: "principal",
            value: principal.kind,
            rule: "a person's own sign-in",
            suggestion: "Use mb login with your own account.",
          },
        );
      checkBudgetValue(fields?.value);
    }
    const reader = transaction?.client ?? pool;
    const metric = await recordMetric(type, id, target, reader);
    // Only a period that has closed is a backfill. The database decides what
    // is closed; this only picks the Cerbos action asked about the write.
    const backfilling =
      backfill &&
      type === "budget" &&
      operation === "create" &&
      target !== null &&
      "attach_from" in target &&
      target.attach_from < firstOfCurrentMonth();
    const { allowed, owner, decisionInputs } = await decideWrite(
      principal,
      type,
      metric,
      reader,
      backfilling,
    );
    let result: Written | null;
    const values: unknown[] = [
      principal.kind,
      principal.id,
      principal.roles,
      principal.via,
      principal.client_id,
      ...credential(principal),
      requestId,
      allowed ? "allow" : "deny",
      operation,
      type,
      id,
      target === null ? null : JSON.stringify(target),
      fields === null ? null : JSON.stringify(fields),
      decisionInputs === null ? null : JSON.stringify(decisionInputs),
    ];
    if (!allowed && transaction !== undefined) transaction.denied(values);
    try {
      const text =
        allowed && type === "budget" && operation !== "hide"
          ? "select record_budget_set($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) as result"
          : "select record_apply($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) as result";
      const { rows } =
        transaction === undefined
          ? await send<{ result: Written | null }>(
              dryRun,
              text,
              values,
              owner !== undefined && id !== null ? { type, metric } : undefined,
              // A refused write commits its audit row alone.
              allowed ? settle : undefined,
            )
          : await transaction.client.query<{ result: Written | null }>(
              text,
              values,
            );
      const [row] = rows;
      if (!row) throw new Error("record_apply returned no row");
      result = row.result;
    } catch (error) {
      return refusal(type, error);
    }
    if (result === null)
      throw new ServiceError(
        403,
        "forbidden",
        owner === undefined
          ? `Your roles do not write ${type} records.`
          : backfilling
            ? `Your roles do not let you backfill a closed period of ${metric}.`
            : `Your roles do not let you set a target for ${metric}.`,
        undefined,
        {
          field: "type",
          value: type,
          ...(owner === undefined
            ? {
                rule: "a role of an action that writes the type, or admin",
                suggestion:
                  "Ask an admin for a role that writes these records.",
              }
            : {
                rule: "the role of the team that sets the metric's targets, or admin",
                suggestion: backfilling
                  ? `Ask an admin to backfill it, or to let the team that sets the targets of ${metric} backfill (the backfill action of access/policies/record_type.yaml, then mb access policies sync --dry-run).`
                  : `Ask an admin for the role that sets the targets of ${metric}.`,
              }),
        },
      );
    return result;
  }

  return {
    /** Each item is decided independently, while all writes share one transaction. */
    async setBudgetBatch(
      principal: Principal,
      requestId: string,
      items: readonly BudgetItem[],
      dryRun = false,
      replace = false,
      backfill = false,
      settle?: Settle,
    ): Promise<BudgetBatch> {
      if (principal.impersonation)
        throw new ServiceError(
          403,
          "access.impersonation_read_only",
          "End impersonation to set budgets.",
          undefined,
          {
            field: "principal",
            value: "impersonation",
            rule: "a person's own sign-in",
            suggestion: "End impersonation and use your own account.",
          },
        );
      if (principal.kind !== "person")
        throw new ServiceError(
          403,
          "access.person_required",
          "Sign in as yourself to set budgets.",
          undefined,
          {
            field: "principal",
            value: principal.kind,
            rule: "a person's own sign-in",
            suggestion: "Use mb login with your own account.",
          },
        );
      checkBudgetItems(items);
      const client = await pool.connect();
      let deniedValues: unknown[] | undefined;
      let completed = false;
      try {
        await client.query("begin isolation level read committed");
        // Canonical order prevents two overlapping batches taking locks in reverse.
        const metrics = [
          ...new Set(items.map((item) => item.attach_metric)),
        ].sort();
        for (const metric of metrics)
          await lockMetric(client, "budget", metric);
        const transaction = {
          client,
          denied: (values: unknown[]) => {
            deniedValues = values;
          },
        };
        // What is replaced is looked up only for a caller who may write each
        // metric: a refusal there names records. apply refuses and audits.
        if (replace)
          for (const metric of metrics) {
            const index = items.findIndex(
              (item) => item.attach_metric === metric,
            );
            const { allowed } = await decideWrite(
              principal,
              "budget",
              metric,
              client,
            );
            const item = items[index];
            if (allowed || item === undefined) continue;
            const { fields, ...target } = item;
            await apply(
              principal,
              requestId,
              "create",
              "budget",
              null,
              target,
              fields,
              false,
              transaction,
            ).catch((error: unknown) => {
              throw batchRefusal(error, index);
            });
          }
        // Under the metric locks: what is read here is what is replaced.
        const replaced = replace ? await replacedBy(client, items) : [];
        for (const { id } of replaced)
          await apply(
            principal,
            requestId,
            "hide",
            "budget",
            id,
            null,
            null,
            false,
            transaction,
          );
        const changes: BudgetChange[] = [];
        for (const [index, item] of items.entries()) {
          try {
            const { fields, ...target } = item;
            changes.push(
              await apply<BudgetChange>(
                principal,
                requestId,
                "create",
                "budget",
                null,
                target,
                fields,
                false,
                transaction,
                backfill,
              ),
            );
          } catch (error) {
            throw batchRefusal(error, index);
          }
        }
        await completeDays(client, "budget");
        if (!dryRun) await settle?.(client);
        await client.query(dryRun ? "rollback" : "commit");
        completed = true;
        return { changes, replaced };
      } catch (error) {
        await client.query("rollback");
        completed = true;
        // A deny must survive the rollback of the allowed items. It cannot write
        // data: this is the original denied decision, never another authorization.
        if (deniedValues !== undefined)
          await client.query(
            "select record_apply($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
            deniedValues,
          );
        throw error;
      } finally {
        client.release(!completed);
      }
    },
    async explainAlertFollowUp(
      principal: Principal,
      requestId: string,
      followUpType: string,
      id: string,
      annotationType: string,
      fields: RecordFields,
      dryRun = false,
      settle?: Settle,
    ): Promise<RecordWrite> {
      if (principal.kind !== "person")
        throw new ServiceError(
          403,
          "forbidden",
          "A person must explain a follow-up.",
        );
      if (principal.impersonation)
        throw new ServiceError(
          403,
          "access.impersonation_read_only",
          "Impersonation is read only: end it to write records.",
        );
      try {
        const [canClose, canAnnotate] = await authorizer.authorize(
          principal,
          "write",
          [
            writeRecordTypeResource(catalog, followUpType),
            writeRecordTypeResource(catalog, annotationType, followUpType),
          ],
        );
        if (!canClose || !canAnnotate)
          throw new ServiceError(
            403,
            "forbidden",
            "Your roles cannot explain this follow-up.",
          );
        const { rows } = await send<{ result: RecordWrite }>(
          dryRun,
          "select alert_follow_up_explain($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
          [
            principal.id,
            principal.roles,
            principal.via,
            principal.client_id,
            // No session names a connector's grant: its client does.
            credential(principal)[0] === "oauth_grant"
              ? null
              : credential(principal)[1],
            requestId,
            followUpType,
            id,
            annotationType,
            JSON.stringify(fields),
          ],
          undefined,
          settle,
        );
        const [row] = rows;
        if (!row) throw new Error("Missing follow-up result");
        return row.result;
      } catch (error) {
        if (error instanceof AuthorizerUnavailable) throw unavailable(error);
        return refusal(annotationType, error);
      }
    },
    async openAlertFollowUp(
      check: string,
      rule: string,
      period: string,
      group: object,
      type: string,
      metric: string,
      owner: string | null,
    ): Promise<string | null> {
      const principal: Principal = {
        kind: "service_account",
        id: "alerts",
        roles: ["alerts"],
        attributes: {},
        via: "alert_check",
        client_id: check,
      };
      const [allowed = false] = await authorizer.authorize(principal, "write", [
        writeRecordTypeResource(catalog, type),
      ]);
      try {
        const { rows } = await pool.query<{ id: string | null }>(
          "select alert_follow_up_apply($1,$2,$3,$4,$5,$6,$7,$8) as id",
          [
            check,
            rule,
            period,
            JSON.stringify(group),
            type,
            metric,
            owner,
            allowed,
          ],
        );
        const row = rows[0];
        if (!row) throw new Error("Missing follow-up result");
        if (!allowed)
          throw new ServiceError(
            403,
            "forbidden",
            "The record type policy must allow alerts to write follow-ups.",
          );
        return row.id;
      } catch (error) {
        return refusal(type, error);
      }
    },
    /** Writes the audit row, the record and its first version in one transaction. */
    createRecord: (
      principal: Principal,
      requestId: string,
      type: string,
      target: RecordTarget,
      fields: RecordFields,
      dryRun = false,
      settle?: Settle,
    ) =>
      apply(
        principal,
        requestId,
        "create",
        type,
        null,
        target,
        fields,
        dryRun,
        undefined,
        false,
        settle,
      ).then(({ id, version }) => ({ id, version })),

    /** Writes the audit row and a new version with these fields. */
    addVersion: (
      principal: Principal,
      requestId: string,
      type: string,
      id: string,
      fields: RecordFields,
      dryRun = false,
      settle?: Settle,
    ) =>
      apply(
        principal,
        requestId,
        "edit",
        type,
        id,
        null,
        fields,
        dryRun,
        undefined,
        false,
        settle,
      ).then(({ id, version }) => ({ id, version })),

    /** Writes the audit row and a hidden copy of the current version. */
    hideRecord: (
      principal: Principal,
      requestId: string,
      type: string,
      id: string,
      dryRun = false,
      settle?: Settle,
    ) =>
      apply(
        principal,
        requestId,
        "hide",
        type,
        id,
        null,
        null,
        dryRun,
        undefined,
        false,
        settle,
      ),

    /** The current, shown version of each record of the type on these keys. */
    async currentByKeys(
      type: string,
      keys: readonly string[],
    ): Promise<StoredRecord[]> {
      const { rows } = await pool.query<StoredRecord>(
        `${CURRENT} where r.type=$1 and r.entity_key=any($2::text[]) and not v.hidden order by r.entity_key, r.created_at, r.id`,
        [type, keys],
      );
      return rows;
    },

    /**
     * The current, shown records attached to the metric whose range overlaps
     * from..to, oldest first or newest first, bounded in SQL for check-ins.
     */
    async currentByAttachment(
      type: string,
      metric: string,
      from: string,
      to: string,
      bounds: {
        status?: "open";
        limit?: number;
        /** The newest dates first, so a limit keeps the latest notes. */
        newest?: boolean;
        /**
         * Without narrower, a record matches when the query's narrowing holds
         * all of its own. With narrower, a record also matches when it is
         * narrowed on a dimension the query does not filter: it is hidden only
         * when the query selects another value of one of its dimensions.
         */
        narrow?: Record<string, string>;
        narrower?: boolean;
        /** Each rule needs one of its narrow keys to hold an allowed value; a total holds none. */
        rowRules?: readonly NarrowRowRule[];
      } = {},
    ): Promise<(StoredRecord & { matched_count: string })[]> {
      const order = bounds.newest === true ? "desc" : "asc";
      const { rows } = await pool.query<
        StoredRecord & { matched_count: string }
      >(
        `select ${RECORD_COLUMNS},count(*) over()::text as matched_count from record r
         cross join lateral (select * from record_version where record_id=r.id order by version desc limit 1) v
         where r.type=$1 and r.attach_metric=$2 and not v.hidden
         and r.attach_from <= $4::date and coalesce(r.attach_to, r.attach_from) >= $3::date
         and ($5::text is null or v.fields->>'status'=$5)
         and ($7::jsonb is null or (case when $9::boolean
           then not exists (select from jsonb_each_text(r.narrow) n where $7::jsonb ? n.key and $7::jsonb->>n.key <> n.value)
           else $7::jsonb @> r.narrow end))
         and not exists (
           select from jsonb_to_recordset($8::jsonb) as rule(keys jsonb, "values" jsonb)
           where not exists (
             select from jsonb_array_elements_text(rule.keys) as k(key)
             where r.narrow ? k.key and rule."values" @> jsonb_build_array(r.narrow->k.key)
           )
         )
         order by r.attach_from ${order},r.created_at ${order},r.id ${order} limit $6`,
        [
          type,
          metric,
          from,
          to,
          bounds.status ?? null,
          bounds.limit ?? null,
          bounds.narrow === undefined ? null : JSON.stringify(bounds.narrow),
          JSON.stringify(bounds.rowRules ?? []),
          bounds.narrower === true,
        ],
      );
      return rows;
    },

    /**
     * One page of the current, shown records of a type, most recently updated
     * first, after `after` (the `cursor` of the last record of the page before).
     * `where` is exact choice values of fields; `metrics` the attached metrics
     * to read, each with the row rules of its datasets; a page of `limit` rows.
     */
    async findCurrent(
      type: string,
      find: {
        where: Record<string, string>;
        metrics?: readonly string[];
        key?: string;
        range?: { from: string; to: string };
        /** Per metric; a rule without a metric holds for every record. */
        rules: readonly (NarrowRowRule & { metric?: string })[];
        after?: { at: string; id: string };
        limit: number;
      },
    ): Promise<(StoredRecord & { cursor: string })[]> {
      const { rows } = await pool.query<StoredRecord & { cursor: string }>(
        `select ${RECORD_COLUMNS},
           to_char(v.at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || r.id as cursor
         from record r
         cross join lateral (select * from record_version where record_id=r.id order by version desc limit 1) v
         where r.type=$1 and not v.hidden
         and ($2::text[] is null or r.attach_metric=any($2::text[]))
         and ($3::text is null or r.entity_key=$3)
         and ($4::date is null or (r.attach_from <= $5::date and coalesce(r.attach_to, r.attach_from) >= $4::date))
         and v.fields @> $6::jsonb
         and not exists (
           select from jsonb_to_recordset($7::jsonb) as rule(metric text, keys jsonb, "values" jsonb)
           where (rule.metric is null or rule.metric=r.attach_metric)
           and not exists (
             select from jsonb_array_elements_text(rule.keys) as k(key)
             where r.narrow ? k.key and rule."values" @> jsonb_build_array(r.narrow->k.key)
           )
         )
         and ($8::timestamptz is null or (v.at, r.id) < ($8::timestamptz, $9::uuid))
         order by v.at desc, r.id desc limit $10`,
        [
          type,
          find.metrics === undefined ? null : [...find.metrics],
          find.key ?? null,
          find.range?.from ?? null,
          find.range?.to ?? null,
          JSON.stringify(find.where),
          JSON.stringify(find.rules),
          find.after?.at ?? null,
          find.after?.id ?? null,
          find.limit,
        ],
      );
      return rows;
    },

    /** The distinct metrics the shown records of an attach type hold, at most `limit` and one more. */
    async attachedMetrics(type: string, limit: number): Promise<string[]> {
      const { rows } = await pool.query<{ metric: string }>(
        `select distinct r.attach_metric as metric from record r
         cross join lateral (select hidden from record_version where record_id=r.id order by version desc limit 1) v
         where r.type=$1 and r.attach_metric is not null and not v.hidden
         order by 1 limit $2`,
        [type, limit + 1],
      );
      return rows.map((row) => row.metric);
    },

    /**
     * The current version of each record of an entity type whose key is not in
     * currentKeys, hidden ones included and marked. Never deletes: a record
     * keeps its history after its entity leaves the semantic layer.
     */
    async orphans(
      type: string,
      currentKeys: readonly string[],
    ): Promise<StoredRecord[]> {
      const { rows } = await pool.query<StoredRecord>(
        `${CURRENT} where r.type=$1 and r.entity_key is not null and not r.entity_key=any($2::text[]) order by r.entity_key, r.created_at, r.id`,
        [type, currentKeys],
      );
      return rows;
    },

    /** Every version of one record, oldest first. Hidden versions included. */
    async history(type: string, id: string): Promise<StoredRecord[]> {
      const { rows } = await pool.query<StoredRecord>(
        `select ${RECORD_COLUMNS} from record r join record_version v on v.record_id=r.id where r.type=$1 and r.id=$2 order by v.version`,
        [type, id],
      );
      return rows;
    },
  };
}

export type RecordStore = ReturnType<typeof createRecordStore>;
