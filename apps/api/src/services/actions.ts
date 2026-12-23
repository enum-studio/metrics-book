import { z } from "zod";
import type { Pool } from "pg";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  actionResource,
  type CatalogAction,
  type PageCatalog,
  type CatalogRecordType,
} from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import {
  connectionOperation,
  connectionOperationDigest,
} from "./action-send.js";
import { checkLimits } from "./action-limits.js";
import { checkBudgetItems, checkBudgetValue } from "./budget-input.js";
import { createActionStatus } from "./actions-status.js";
import { invalidName } from "./audit-name.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import { actionKeyDimension, actionRowVisible } from "./action-row-scope.js";
import type { QueryService } from "./query.js";
import { ACTION_RATE_LIMIT, type RateLimiter } from "./rate-limit.js";
import { recordDatasets, refuseQualifiedMetric } from "./records.js";
import {
  createTargetAccess,
  holdsTargets,
  type TargetAccess,
  targetWriteRefusal,
} from "./target-access.js";
import { narrowFields, narrowMasking } from "./narrow-masking.js";
import { catalogTagPolicies, type TagPolicies } from "./query-masking.js";
import {
  editDistance,
  MAX_BUDGET_BATCH,
  recordProblem,
  recordRefusal,
  type RecordStore,
  type RecordWrite,
  batchRefusal,
} from "./record-store.js";

export type ActionDeps = {
  actions: CatalogAction[];
  connections?: PageCatalog["connections"];
  recordTypes: readonly CatalogRecordType[];
  pool: Pool;
  logger: Logger;
  authorizer: Authorizer;
  /** An action names an entity of a dataset; its runner must be able to query that dataset. */
  catalog: DatasetCatalog;
  queries?: Pick<QueryService, "queryDataset" | "metricReading">;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  records: Pick<
    RecordStore,
    | "createRecord"
    | "addVersion"
    | "hideRecord"
    | "explainAlertFollowUp"
    | "setBudgetBatch"
  >;
  /** Reads the policies of the named tags; the catalog's by default. */
  tagPolicies?: TagPolicies;
  /** Counts each caller's runs. */
  limiter: Pick<RateLimiter, "take">;
};

const fields = z.record(z.string(), z.json());
/** Create on an entity key, add a version to a record, or hide a record. */
export const singleActionBody = z.union([
  z.strictObject({ entity_key: z.string().min(1), fields }),
  z.strictObject({ record_id: z.uuid(), fields }),
  z.strictObject({ record_id: z.uuid(), hide: z.literal(true) }),
  z.strictObject({
    attach_metric: z.string().min(1).max(256),
    attach_from: z.iso.date(),
    attach_to: z.iso.date().optional(),
    // Postgres decides which grains a type takes and the period's bounds.
    attach_grain: z.string().min(1).max(16).optional(),
    narrow: z.record(z.string(), z.string()).optional(),
    fields,
  }),
]);

// A set operation uses exact decimal text. Postgres casts and checks the value.
export const budgetItem = singleActionBody.options[3].extend({
  attach_to: z.iso.date(),
  attach_grain: z.string().min(1).max(16),
  fields: z.strictObject({ value: z.string() }),
});
export const actionBody = z.union([
  ...singleActionBody.options,
  z.strictObject({
    items: z.array(budgetItem),
    /** Hide the budgets at another grain that these periods cover whole. */
    replace: z.boolean().optional(),
    /** Fill closed periods that have no target; one that has a target stays refused. */
    backfill: z.boolean().optional(),
  }),
]);
export const budgetChange = budgetItem.omit({ fields: true }).extend({
  id: z.string(),
  version: z.number(),
  old: z.string().nullable(),
  new: z.string(),
  change: z.enum(["new", "changed", "unchanged"]),
  /** Present and true when the item filled a closed period as a backfill. */
  backfill: z.boolean().optional(),
});

/** A budget at another grain the batch replaced, with the value it held. */
export const budgetReplaced = budgetItem
  .omit({ fields: true })
  .extend({ id: z.string(), value: z.string() });

export const actionAnswer = z.object({
  status: z.enum(["done", "dry_run", "pending"]),
  send_id: z.string().optional(),
  changes: z.array(budgetChange).optional(),
  replaced: z.array(budgetReplaced).optional(),
  counts: z
    .object({
      new: z.number(),
      changed: z.number(),
      unchanged: z.number(),
      total: z.number(),
    })
    .optional(),
  record: z.object({ id: z.string(), version: z.number() }).nullable(),
});
export type ActionAnswer = z.infer<typeof actionAnswer>;

/**
 * The sends of one caller that may wait at once, as action_send_enqueue
 * refuses the next one. One lane sends for everyone, and gives up on a send
 * after 15 seconds, so a full 20 are five minutes of sending: half the ten
 * minutes another caller's send may wait before its permission expires. Syncs
 * and notifications share the lane, so the wait can be longer.
 */
const MAX_WAITING_SENDS = 20;
/** One send's longest time: a hint, since others may wait in front. */
const WAITING_RETRY_SECONDS = 15;

const invalidBody = () =>
  new ServiceError(
    400,
    "invalid_body",
    "The body does not identify a valid action operation.",
    undefined,
    {
      field: "body",
      rule: "{entity_key, fields}, {attach_metric, attach_from, fields}, {record_id, fields} or {record_id, hide: true}",
      suggestion:
        "Send an entity key or a metric and date to create, {record_id, fields} to add a version, or {record_id, hide: true} to hide.",
    },
  );

/** The declared fields the input breaks: an unknown name, or a required one missing. */
function checkFields(action: CatalogAction, given: Record<string, unknown>) {
  const known = action.fields.map((field) => field.name);
  for (const name of Object.keys(given).sort()) {
    if (known.includes(name)) continue;
    const nearest = known
      .map((option) => ({ option, distance: editDistance(name, option) }))
      .sort((a, b) => a.distance - b.distance)[0]?.option;
    throw new ServiceError(
      400,
      "actions.field_unknown",
      `${name}: not a field of ${action.name}.`,
      undefined,
      {
        field: name,
        value: name,
        rule: `a field of ${action.name}: ${known.join(", ") || "none"}`,
        suggestion:
          nearest === undefined
            ? "Send only the fields the action declares."
            : `Send "${nearest}", the nearest field.`,
      },
    );
  }
  for (const field of action.fields)
    if (
      field.required === true &&
      (!Object.hasOwn(given, field.name) || given[field.name] === null)
    )
      throw new ServiceError(
        400,
        "actions.field_required",
        `${field.name}: required by ${action.name}.`,
        undefined,
        {
          field: field.name,
          rule: "required",
          suggestion: "Send a value for every field the action requires.",
        },
      );
}

/** The service account key a send was asked with, as action_send_take compares it. */
const accountKey = ({ connection }: Principal): string | null =>
  connection?.kind === "api_key" || connection?.kind === "key_pair"
    ? `${connection.kind}:${connection.id}`
    : null;

/**
 * The one way a declared action runs. Cerbos decides it, then audit_event
 * records the decision, then the input is checked against the action's fields,
 * then the target takes it. Records are written by record_apply in the audit
 * row's transaction; connections are queued with one bound grant.
 */
export function createActionService({
  actions,
  connections = [],
  recordTypes,
  pool,
  logger,
  authorizer,
  catalog,
  queries,
  audit,
  records,
  tagPolicies = catalogTagPolicies(pool),
  limiter,
}: ActionDeps) {
  const byName = new Map(actions.map((action) => [action.name, action]));

  /**
   * Refuses a record narrowed by a key a policy tag masks for the writer, as
   * a read refuses a filter on it (spec 2026-11-28, decision 5). The writer
   * would read the value back as its mask: a keyed hash of a value they chose,
   * which no query gives, and a refusal naming whether a held period matches.
   * Decided per key, never per value, so the refusal says nothing of values.
   */
  async function refuseMaskedNarrow(
    principal: Principal,
    declared: CatalogRecordType | undefined,
    target: { attach_metric: string; narrow?: Record<string, string> },
  ) {
    const keys = Object.keys(target.narrow ?? {});
    if (keys.length === 0) return;
    const masking = await narrowMasking(
      { db: pool, authorizer, policies: tagPolicies, key: undefined },
      principal,
      (db) =>
        narrowFields(
          db,
          keys,
          declared?.attach?.date === "period"
            ? { metric: target.attach_metric }
            : null,
        ),
    );
    masking?.refuseFilters(keys, "write");
  }
  const byType = new Map(recordTypes.map((type) => [type.name, type]));
  const targetAccess = createTargetAccess({
    pool,
    authorizer,
    tagPolicies,
    ...(queries && { queries }),
  });

  /** One decision per metric for all the items of a batch. */
  const onceEach = (): TargetAccess => {
    const made = new Map<string, ReturnType<TargetAccess>>();
    return (principal, metric) => {
      const before = made.get(metric);
      if (before !== undefined) return before;
      const reading = targetAccess(principal, metric);
      made.set(metric, reading);
      return reading;
    };
  };

  /**
   * Refuses a write to a target whose metric's own value is withheld from the
   * writer: the write would set it blind, and its answer carries the value it
   * replaces. A record is named by its id alone, so its refusal answers like a
   * missing one, as its history does.
   */
  async function refuseBlindTarget(
    principal: Principal,
    declared: CatalogRecordType,
    target: { metric?: string; recordId?: string },
    access: TargetAccess,
    decided: (masking: MaskingAudit) => void,
  ) {
    let { metric } = target;
    if (metric === undefined && target.recordId !== undefined) {
      const { rows } = await pool.query<{ attach_metric: string | null }>(
        "select attach_metric from record where type=$1 and id::text=$2",
        [declared.name, target.recordId],
      );
      metric = rows[0]?.attach_metric ?? undefined;
    }
    if (metric === undefined) throw notFound("action_not_found");
    const { refusal, masking } = await access(principal, metric);
    if (masking) decided(masking);
    if (refusal === null) return;
    throw target.metric === undefined
      ? notFound("action_not_found")
      : targetWriteRefusal(refusal, metric);
  }

  async function record(
    principal: Principal,
    requestId: string,
    id: string,
    event: {
      action: string;
      decision: "allow" | "deny";
      status: string;
      reason?: string;
      dataset?: string;
      masking?: MaskingAudit;
    },
  ) {
    try {
      await audit.record({
        principal,
        requestId,
        resource: { kind: "action", id },
        ...event,
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  /**
   * Counts the run before any decision, since each one is audited: a window's
   * first refusal leaves an audit row, and no later one does.
   */
  async function counted(
    principal: Principal,
    requestId: string,
    name: string,
    dryRun: boolean,
  ) {
    const taken = await limiter
      .take(principal, "action")
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    if (taken.allowed) return;
    if (taken.first === true)
      await record(principal, requestId, invalidName(name), {
        action: dryRun ? "dry_run" : "run",
        decision: "deny",
        status: "rate_limited",
        reason: "rate_limited",
      });
    throw new ServiceError(
      429,
      "rate_limited",
      `You have run ${String(ACTION_RATE_LIMIT.limit)} actions in the last minute. Retry after ${String(taken.retryAfter)} s.`,
      taken.retryAfter,
      {
        field: "actions",
        value: ACTION_RATE_LIMIT.limit,
        rule: `at most ${String(ACTION_RATE_LIMIT.limit)} actions a minute for one caller`,
        suggestion:
          "Wait, or send budgets together: one call takes up to 400 of them.",
      },
    );
  }

  async function prepare(
    principal: Principal,
    requestId: string,
    name: string,
    raw: unknown,
    dryRun: boolean,
    deferBudgetAcceptance = false,
    access: TargetAccess = targetAccess,
  ) {
    const action = byName.get(name);
    const verb = dryRun ? "dry_run" : "run";
    if (
      action === undefined ||
      (!("records" in action.target) &&
        connectionOperationDigest(connections, action.target) === undefined)
    ) {
      await record(principal, requestId, invalidName(name), {
        action: verb,
        decision: "deny",
        status: "action_not_found",
        reason: "action_not_found",
      });
      throw notFound("action_not_found");
    }
    const declared =
      "records" in action.target
        ? byType.get(action.target.records)
        : undefined;
    const recordId =
      typeof raw === "object" &&
      raw !== null &&
      "record_id" in raw &&
      typeof raw.record_id === "string"
        ? raw.record_id
        : undefined;
    const attachMetric =
      typeof raw === "object" &&
      raw !== null &&
      "attach_metric" in raw &&
      typeof raw.attach_metric === "string"
        ? raw.attach_metric
        : undefined;
    let datasets: string[];
    const asked: AccessResource[] = [actionResource(action)];
    try {
      datasets = await recordDatasets(
        pool,
        declared ?? { name: action.name, entity: action.entity },
        {
          record_id: recordId,
          metric: attachMetric,
        },
      );
      for (const dataset of datasets) {
        const attr = await catalog.attributes(dataset);
        if (attr !== null) asked.push({ kind: "dataset", id: dataset, attr });
      }
    } catch (cause) {
      logger.error("Action dataset lookup failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status: "action_not_found",
        reason: "dataset_catalog_unavailable",
      });
      throw notFound("action_not_found");
    }
    let allowed: boolean[];
    try {
      allowed = await authorizer.authorize(
        principal,
        { action: ["run"], dataset: ["query"] },
        asked,
      );
    } catch (cause) {
      logger.error("Action authorization failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status: "action_not_found",
        reason: "authorizer_unavailable",
      });
      throw notFound("action_not_found");
    }
    const [dataset] = datasets;
    // A caller allowed to run the action learns its metric is written wrongly.
    if (allowed[0] && datasets.length === 0 && attachMetric?.includes(".")) {
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status: "records.metric_qualified",
        reason: "records.metric_qualified",
      });
      refuseQualifiedMetric(attachMetric, "attach_metric");
    }
    if (
      allowed.length !== asked.length ||
      !allowed[0] ||
      datasets.length === 0 ||
      asked.length !== datasets.length + 1 ||
      !allowed.slice(1).every(Boolean)
    ) {
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status: "action_not_found",
        reason: allowed[0] ? "dataset_not_queryable" : "run_not_allowed",
      });
      throw notFound("action_not_found");
    }
    // Before the body is read: no later refusal tells of a target's value,
    // of what it would replace or of the record's fields.
    let masking: MaskingAudit | undefined;
    if (declared !== undefined && holdsTargets(declared))
      try {
        await refuseBlindTarget(
          principal,
          declared,
          { metric: attachMetric, recordId },
          access,
          (decided) => {
            masking = decided;
          },
        );
      } catch (cause) {
        const error =
          cause instanceof ServiceError ? cause : unavailable(cause);
        await record(principal, requestId, action.name, {
          action: verb,
          decision: "deny",
          status: error.code,
          reason:
            error.code === "action_not_found"
              ? "target_value_withheld"
              : error.code,
          dataset,
          ...(masking && { masking }),
        });
        throw error;
      }
    let body: z.infer<typeof singleActionBody>;
    try {
      const parsed = singleActionBody.safeParse(raw);
      if (!parsed.success) throw invalidBody();
      body = parsed.data;
      if ("fields" in body) {
        checkFields(action, body.fields);
        // An explanation's fields are written to the type it explains with.
        const written =
          "records" in action.target
            ? byType.get(action.target.explanation ?? action.target.records)
            : undefined;
        checkLimits(action, written, body.fields, written?.name === "budget");
      }
    } catch (error) {
      if (error instanceof ServiceError)
        await record(principal, requestId, action.name, {
          action: verb,
          decision: "deny",
          status: error.code,
          reason: error.code,
          dataset,
        });
      throw error;
    }
    // Before the row rule: a writer whose rule sits on a masked key must get
    // one answer for a value inside the rule and one outside it.
    if ("attach_metric" in body) {
      try {
        await refuseMaskedNarrow(principal, declared, body);
      } catch (error) {
        if (error instanceof ServiceError)
          await record(principal, requestId, action.name, {
            action: verb,
            decision: "deny",
            status: error.code,
            reason: error.code,
            dataset,
          });
        throw error;
      }
    }
    let keyDimension: string | null;
    let visible: boolean;
    try {
      keyDimension =
        "records" in action.target
          ? (declared?.key ?? null)
          : await actionKeyDimension(pool, action.entity);
      visible = await actionRowVisible(
        pool,
        catalog,
        queries,
        principal,
        datasets,
        keyDimension,
        declared,
        body,
        "records" in action.target && action.target.explanation !== undefined,
      );
    } catch (cause) {
      logger.error("Action row visibility lookup failed", {
        request_id: requestId,
        error: cause instanceof Error ? cause.name : typeof cause,
      });
      visible = false;
      keyDimension = null;
    }
    if (!visible) {
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status: "action_not_found",
        reason: "row_not_queryable",
        dataset,
      });
      throw notFound("action_not_found");
    }
    if (!(
      deferBudgetAcceptance &&
      "records" in action.target &&
      action.target.records === "budget"
    ))
      await record(principal, requestId, action.name, {
        action: verb,
        decision: "allow",
        status: "accepted",
        dataset,
        ...(masking && { masking }),
      });
    return { action, declared, body, dataset, datasets, keyDimension, verb };
  }

  return {
    status: createActionStatus({
      actions,
      connections,
      pool,
      logger,
      authorizer,
      catalog,
      audit,
      queries,
    }),
    async run(
      principal: Principal,
      requestId: string,
      name: string,
      raw: unknown,
      dryRun: boolean,
      /** When the request came: a sign-in ended since then stops its send. */
      asked = new Date(),
    ): Promise<ActionAnswer> {
      await counted(principal, requestId, name, dryRun);
      if (typeof raw === "object" && raw !== null && "items" in raw) {
        try {
          const parsed = z
            .strictObject({
              items: z.array(z.unknown()),
              replace: z.boolean().optional(),
              backfill: z.boolean().optional(),
            })
            .safeParse(raw);
          if (!parsed.success) throw invalidBody();
          const given = parsed.data.items;
          const items: z.infer<typeof budgetItem>[] = [];
          if (given.length < 1 || given.length > MAX_BUDGET_BATCH)
            throw new ServiceError(
              400,
              "actions.batch_size",
              "Send between 1 and 400 budget items.",
              undefined,
              {
                field: "items",
                value: given.length,
                rule: "1 <= items.length <= 400",
                suggestion:
                  "Split the input into batches of at most 400 items.",
              },
            );
          for (const [index, rawItem] of given.entries()) {
            try {
              const parsedItem = budgetItem.safeParse(rawItem);
              if (!parsedItem.success) throw invalidBody();
              const item = parsedItem.data;
              items.push(item);
            } catch (error) {
              throw batchRefusal(error, index);
            }
          }
          checkBudgetItems(items);
          const access = onceEach();
          for (const [index, item] of items.entries()) {
            try {
              const { action, declared } = await prepare(
                principal,
                requestId,
                name,
                item,
                dryRun,
                false,
                access,
              );
              if (
                !("records" in action.target) ||
                action.target.records !== "budget" ||
                declared?.attach?.date !== "period" ||
                action.target.explanation !== undefined
              )
                throw invalidBody();
            } catch (error) {
              throw batchRefusal(error, index);
            }
          }
          const { changes, replaced } = await records.setBudgetBatch(
            principal,
            requestId,
            items,
            dryRun,
            parsed.data.replace ?? false,
            parsed.data.backfill ?? false,
          );
          return {
            status: dryRun ? "dry_run" : "done",
            record: null,
            changes,
            replaced,
            counts: {
              new: changes.filter((item) => item.change === "new").length,
              changed: changes.filter((item) => item.change === "changed")
                .length,
              unchanged: changes.filter((item) => item.change === "unchanged")
                .length,
              total: changes.length,
            },
          };
        } catch (error) {
          if (error instanceof ServiceError)
            await record(principal, requestId, invalidName(name), {
              action: dryRun ? "dry_run" : "run",
              decision: "deny",
              status: error.code,
              reason: error.code,
            });
          throw error;
        }
      }
      const { action, declared, body, dataset, datasets, keyDimension, verb } =
        await prepare(principal, requestId, name, raw, dryRun, true);
      if (!("records" in action.target)) {
        const operation = connectionOperation(connections, action.target);
        const operationDigest = connectionOperationDigest(
          connections,
          action.target,
        );
        if (operation === undefined || operationDigest === undefined)
          throw notFound("action_not_found");
        if (!("entity_key" in body)) throw invalidBody();
        if (principal.impersonation)
          throw new ServiceError(
            403,
            "access.impersonation_read_only",
            "Exit impersonation to run an action.",
          );
        const client = await pool.connect().catch((cause: unknown) => {
          throw unavailable(cause);
        });
        try {
          if (dryRun) await client.query("begin");
          const result = await client.query<{ id: string }>(
            "select public.action_send_enqueue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) as id",
            [
              action.name,
              action.target.connection,
              operation.operation,
              body.entity_key,
              JSON.stringify(body.fields),
              principal.kind,
              principal.id,
              principal.roles,
              principal.via,
              principal.client_id,
              principal.sid ?? null,
              requestId,
              dataset,
              JSON.stringify(action.fields),
              operationDigest,
              action.entity,
              keyDimension,
              datasets,
              asked,
              principal.kind === "person"
                ? JSON.stringify(principal.attributes)
                : null,
              accountKey(principal),
            ],
          );
          const id = result.rows[0]?.id;
          if (id === undefined)
            throw new Error("Action enqueue returned no id");
          return dryRun
            ? { status: "dry_run", record: null }
            : { status: "pending", send_id: id, record: null };
        } catch (cause) {
          const problem = recordProblem(cause);
          if (problem !== null) {
            const refusedValue = problem.value;
            const nearest =
              problem.code === "records.choice_unknown" &&
              typeof refusedValue === "string"
                ? (action.fields
                    .find((field) => field.name === problem.field)
                    ?.options?.map((option) => ({
                      option,
                      distance: editDistance(refusedValue, option),
                    }))
                    .sort((a, b) => a.distance - b.distance)[0]?.option ?? null)
                : null;
            return recordRefusal(action.name, problem, nearest);
          }
          const broken = z
            .object({ code: z.literal("23514"), constraint: z.string() })
            .safeParse(cause).data?.constraint;
          if (broken === "action_send_waiting_check") {
            await record(principal, requestId, action.name, {
              action: verb,
              decision: "deny",
              status: "rate_limited",
              reason: "sends_waiting",
              dataset,
            });
            throw new ServiceError(
              429,
              "rate_limited",
              `${String(MAX_WAITING_SENDS)} of your sends are waiting. Send more when some of them are done.`,
              WAITING_RETRY_SECONDS,
              {
                field: "sends",
                value: MAX_WAITING_SENDS,
                rule: `at most ${String(MAX_WAITING_SENDS)} sends of one caller waiting at once`,
                suggestion:
                  "Read a send's status, and send more when it is done.",
              },
            );
          }
          if (broken === "action_send_body_check")
            throw new ServiceError(
              400,
              "invalid_body",
              "The connection action body exceeds its limits.",
              undefined,
              {
                field: "body",
                rule: "an entity key of 1 to 1024 characters and a JSON body of at most 32768 UTF-8 bytes",
                suggestion:
                  "Shorten the entity key or field values to fit the connection action body.",
              },
            );
          throw unavailable(cause);
        } finally {
          if (dryRun) {
            await client.query("rollback").then(
              () => {
                client.release();
              },
              (cause: unknown) => {
                client.release(true);
                throw unavailable(cause);
              },
            );
          } else client.release();
        }
      }
      const type = action.target.records;
      let written: RecordWrite;
      try {
        if (type === "budget") {
          if ("fields" in body && "value" in body.fields)
            checkBudgetValue(body.fields.value);
          // Authorization precedes value refusals; only validated requests are accepted.
          await record(principal, requestId, action.name, {
            action: verb,
            decision: "allow",
            status: "accepted",
            dataset,
          });
        }
        if (action.target.explanation !== undefined) {
          if (!("record_id" in body) || !("fields" in body))
            throw invalidBody();
          written = await records.explainAlertFollowUp(
            principal,
            requestId,
            type,
            body.record_id,
            action.target.explanation,
            body.fields,
            dryRun,
          );
        } else if ("attach_metric" in body) {
          const { fields, ...target } = body;
          if (declared?.attach?.date === "range")
            target.attach_to ??= target.attach_from;
          written = await records.createRecord(
            principal,
            requestId,
            type,
            target,
            fields,
            dryRun,
          );
        } else {
          written =
            "entity_key" in body
              ? await records.createRecord(
                  principal,
                  requestId,
                  type,
                  { entity_key: body.entity_key },
                  body.fields,
                  dryRun,
                )
              : "hide" in body
                ? await records.hideRecord(
                    principal,
                    requestId,
                    type,
                    body.record_id,
                    dryRun,
                  )
                : await records.addVersion(
                    principal,
                    requestId,
                    type,
                    body.record_id,
                    body.fields,
                    dryRun,
                  );
        }
      } catch (error) {
        if (error instanceof ServiceError)
          await record(principal, requestId, action.name, {
            action: verb,
            decision: "deny",
            status: error.code,
            reason: error.code,
            dataset,
          });
        throw error;
      }
      return dryRun
        ? { status: "dry_run", record: null }
        : {
            status: "done",
            record: { id: written.id, version: written.version },
          };
    },
  };
}

export type ActionService = ReturnType<typeof createActionService>;
