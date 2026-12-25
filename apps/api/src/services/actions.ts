import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import {
  doesToRecord,
  type Submitted,
  Undecided,
} from "../access/action-decide.js";
import type { Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  PageCatalog,
  CatalogRecordType,
  ProjectApp,
} from "../access/page-catalog.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import { type AuditLog, recordEach } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import {
  changedColumns,
  type Continuing,
  continueProblem,
  continueRefused,
  finishedSteps,
  problemOf,
  sameSteps,
  stoppedSend,
} from "./action-continue.js";
import { sentAction } from "./action-send-access.js";
import {
  actionBinding,
  actionDeletes,
  confirmation,
  pressReused,
} from "./action-send.js";
import { type Counting, holdTotals, type TotalHold } from "./action-totals.js";
import {
  createActionDecision,
  errorName,
  needsRelease,
  startsFromRow,
  unfinished,
} from "./action-decision.js";
import { newestAnswer } from "./action-choices.js";
import {
  declaredForDatabase,
  inOptionOrder,
  choicesOf,
} from "./action-limits.js";
import type { ActionLimits } from "./action-limits-shown.js";
import { checkBudgetItems, checkBudgetValue } from "./budget-input.js";
import { createActionStatus } from "./actions-status.js";
import { createSentList } from "./action-sent.js";
import {
  rowValues,
  rowWords,
  type ShownColumn,
  shownRow,
  type ShownRow,
} from "./action-row-shown.js";
import { randomUUID } from "node:crypto";
import { invalidName } from "./audit-name.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import type { QueryService } from "./query.js";
import { actionConnections, pausedAction } from "./pauses.js";
import { isAssistant } from "./assistant-alerts.js";
import { ACTION_RATE_LIMIT, type RateLimiter } from "./rate-limit.js";
import { refuseQualifiedMetric } from "./records.js";
import {
  createTargetAccess,
  holdsTargets,
  type TargetAccess,
  targetWriteRefusal,
} from "./target-access.js";
import { narrowFields, narrowMasking } from "./narrow-masking.js";
import { catalogTagPolicies, type TagPolicies } from "./query-masking.js";
import {
  MAX_BUDGET_BATCH,
  recordProblem,
  type RecordStore,
  type RecordWrite,
  batchRefusal,
} from "./record-store.js";
import { outOfBounds, serviceName } from "./action-words.js";
import { editDistance, recordRefusal } from "./record-refusal.js";

/** What a press is about to do, as far as its person can be shown it. */
export type PressFacts = {
  action: CatalogAction;
  /** What the action or what it goes to is bound to, besides its file. */
  binding: string | null;
  /** The press as it was read, with each list in the order of its options. */
  body: Readonly<Record<string, unknown>>;
  /** Its name, and what leaves of it. */
  row: ShownRow | undefined;
  /** The columns its policy decided on, as they were read for this person. */
  decidedOn: readonly ShownColumn[];
  /** What each number counts, by field. */
  units: Readonly<Record<string, string>>;
  /** What a delete is confirmed with. */
  confirm: string | undefined;
};
/**
 * A press for a request of a person's assistant (assistant-requests.ts). `decided` hears
 * what it is about to do once everything was asked, and `settle` runs in the transaction
 * that queues the send or saves the record. Either stops it by throwing, and then nothing
 * is sent or saved.
 */
export type ForRequest = {
  decided: (facts: PressFacts) => void;
  settle?: (
    client: PoolClient,
    became: { send: string } | { written: unknown },
  ) => Promise<void>;
  /** What a dry run of a record would have written. */
  tried?: (written: unknown) => void;
};
/** Where a change that somebody's assistant sends goes instead of happening. */
export type AsksPerson = {
  ask: (
    principal: Principal,
    requestId: string,
    action: CatalogAction,
    raw: unknown,
    asked: Date,
  ) => Promise<ActionAnswer>;
};

export type ActionDeps = {
  /**
   * What becomes of a change that a sign-in sends which its person gave away: a connector,
   * `mb`, another client. It is kept as a request the person answers in their own browser.
   * `run_at_once` is for a development stack alone (config.ts), and lets it happen.
   */
  assistants: AsksPerson | "run_at_once";
  /** The project's apps, for what the page of one may follow. */
  apps?: readonly ProjectApp[];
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
  /** The HMAC key of sha256 masks, for a result's tagged columns. */
  maskingKey?: Buffer;
  /** What a row's digest is keyed with (rowDigestKey). */
  digestKey?: Buffer;
  /** Counts each caller's runs. */
  limiter: Pick<RateLimiter, "take">;
  /**
   * Counts what all guests of an open demo ask here together (guestTokenLimiter), so
   * that no dropped cookie starts a new count. Absent, no guest is answered.
   */
  guests?: Pick<RateLimiter, "take">;
  /**
   * An app's `version` in the menu this person would be drawn now, or undefined where
   * they would see no such app. Without it no press that names one is taken.
   */
  appVersion?: (
    principal: Principal,
    app: string,
  ) => Promise<string | undefined>;
};

const fields = z.record(z.string(), z.json());
/**
 * The `digest` of the row the person was shown: its name, and for an action with
 * `from_row` its values. Neither is ever taken from a request.
 */
const rowDigestShown = z.string().max(128).optional();
/** Create on an entity key, add a version to a record, or hide a record. */
export const singleActionBody = z.union([
  z.strictObject({
    entity_key: z.string().min(1),
    fields,
    press_id: z.uuid().optional(),
    row_digest: rowDigestShown,
  }),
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

/**
 * One press of an action on a connection. A create or a read about something new
 * names no row. A record action takes `press_id` too, and ignores it.
 */
export const sendBody = z.strictObject({
  entity_key: z.string().min(1).optional(),
  fields,
  press_id: z.uuid().optional(),
  confirm: z.string().max(128).optional(),
  /**
   * The `version` of the app in the menu the press was drawn from, for an action on an
   * app's operation. A caller that drew no menu leaves it out.
   */
  app_version: z.string().min(1).max(64).optional(),
  row_digest: rowDigestShown,
});

/**
 * One press of Continue. The action, the row and the values are those of the send it
 * goes on from, so a request names none.
 */
export const continueBody = sendBody.pick({
  press_id: true,
  confirm: true,
  row_digest: true,
});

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
  /** `waiting`: nothing has happened. The person answers `request` in their browser. */
  status: z.enum(["done", "dry_run", "pending", "waiting"]),
  /** What a person's assistant asked for, beside `waiting`. */
  request: z
    .object({
      id: z.string(),
      /** The page where the person sees what it does and approves or declines it. */
      link: z.string(),
      expires_at: z.string(),
    })
    .optional(),
  send_id: z.string().optional(),
  /** This press had already queued the send, and nothing more was queued. */
  repeated: z.boolean().optional(),
  /** A dry run of a delete: send it back as `confirm` to run these values. */
  confirm: z.string().optional(),
  /** A dry run on a row: its name, and for `from_row` what it would send of it. */
  row: shownRow.optional(),
  /** A dry run of a Continue: what the person confirms beside `row`. */
  continues: z
    .object({
      /** The steps that finished, which are not run again. */
      finished: z.array(z.string()),
      /** What was typed at the first press, and goes again. */
      fields: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          value: z.json(),
          unit: z.string().nullable(),
        }),
      ),
      /** The columns under `row` whose value changed since, with what it was. */
      changed: z.array(
        z.object({
          name: z.string(),
          was: z.union([z.string(), z.boolean()]).nullable(),
        }),
      ),
      /** The services it goes to, by name. */
      services: z.array(z.string()),
    })
    .optional(),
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
 * refuses the next one: those in the queue, and until they end those whose
 * handler waits to look again, also while one is run again. One lane sends for everyone, and gives up on a send
 * after 15 seconds, so a full 20 are five minutes of sending: half the ten
 * minutes another caller's send may wait before its permission expires. No sync
 * or notification is in that lane. A handler may take its own `timeout_seconds`,
 * so behind one the wait can be longer.
 */
const MAX_WAITING_SENDS = 20;
/** One send's longest time: a hint, since others may wait in front. */
const WAITING_RETRY_SECONDS = 15;
const GUEST_DAY_RETRY_SECONDS = 24 * 60 * 60;
/** When a cap that guests share may have room again: a hint, as above. */
const GUESTS_RETRY_SECONDS = {
  action_send_guest_address: 60 * 60,
  action_send_guests_waiting: 60,
  action_send_guests_day: 60 * 60,
} as const;

/** What a guest of an open demo is told where all of them, or their address, sent enough. */
const demoBusy = (retryAfter: number) =>
  new ServiceError(
    429,
    "demo_busy",
    "The demo is busy. Try again later.",
    retryAfter,
    {
      field: "sends",
      rule: "what the guests of an open demo may send together",
      suggestion: "Try again after Retry-After.",
    },
  );

/** What a cap of action_send_enqueue_guest answers a guest, by the cap's name there. */
const guestRefusal = (cap: string | undefined): ServiceError | undefined => {
  if (cap === "action_send_guest_waiting")
    return new ServiceError(
      429,
      "actions.guest_waiting",
      "Your last order is still being sent.",
      WAITING_RETRY_SECONDS,
      {
        field: "sends",
        rule: "one send of a guest under way at a time",
        suggestion: "Read the send's status, and send again when it is done.",
      },
    );
  if (cap === "action_send_guest_day")
    return new ServiceError(
      429,
      "actions.guest_day",
      "That's 5 orders today. Come back tomorrow.",
      GUEST_DAY_RETRY_SECONDS,
      {
        field: "sends",
        rule: "at most 5 sends of a guest in 24 hours",
        suggestion: "Come back tomorrow.",
      },
    );
  if (cap === "action_send_guest_closed") return notFound("action_not_found");
  return cap === "action_send_guest_address" ||
    cap === "action_send_guests_waiting" ||
    cap === "action_send_guests_day"
    ? demoBusy(GUESTS_RETRY_SECONDS[cap])
    : undefined;
};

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

/**
 * `replace` hides budgets at another grain, which the items do not name, so the
 * action's own policy would never be asked about them.
 */
const replaceUndecided = () =>
  new ServiceError(
    400,
    "invalid_body",
    "This action has a policy of its own, which is asked about each budget sent and not about the budgets replace would hide.",
    undefined,
    {
      field: "replace",
      rule: "no replace for an action with a policy",
      suggestion:
        "Leave replace out. Hide each budget at the other grain by its record_id first, then set these.",
    },
  );

/** A question about limits that names a row or a metric the action has not. */
const limitsTarget = (
  action: CatalogAction,
  field: "entity_key" | "metric",
  wanted: boolean,
) =>
  new ServiceError(
    400,
    "invalid_body",
    field === "metric" && wanted
      ? `${action.name} is about a metric.`
      : `${action.name} is not about ${field === "metric" ? "a metric" : "one row"}.`,
    undefined,
    {
      field,
      rule: wanted ? "the metric it is about" : `no ${field}`,
      suggestion: wanted ? `Send ${field}=<name>.` : `Leave ${field} out.`,
    },
  );

/** The status and the reason of the row that ends a press. */
const endingOf = (error: unknown, dryRun: boolean) =>
  error instanceof ServiceError
    ? { status: error.code, reason: error.code }
    : {
        status: "unavailable",
        // A dry run keeps nothing, however it ends.
        reason: dryRun ? "unavailable" : unfinished(error),
      };

/**
 * What the caller of a record write gets for its error. Where the audit says
 * `outcome_unknown` the write may be there, and a record has no press_id, so the
 * answer never says to send it again.
 */
const recordAnswer = (error: unknown, dryRun: boolean): unknown =>
  endingOf(error, dryRun).reason === "outcome_unknown"
    ? new ServiceError(
        500,
        "actions.outcome_unknown",
        "We cannot tell whether this was saved. Look at the row before you send it again.",
        undefined,
        {
          field: "request",
          rule: "a write whose answer was lost may have been saved",
          suggestion:
            "Read the records and their history to see what was saved.",
          cause: error,
        },
      )
    : error;

/** A digest for a row of which there was nothing to show. */
const nothingShown = ({ name }: CatalogAction) =>
  new ServiceError(
    400,
    "invalid_body",
    `${name} sends nothing of its row, and nothing names it.`,
    undefined,
    {
      field: "row_digest",
      rule: "only for an action with from_row, or on a row that has a name",
      suggestion: "Leave row_digest out.",
    },
  );

type SendBody = z.infer<typeof sendBody>;
const pressRequired = () =>
  new ServiceError(
    403,
    "assistants.press_required",
    "Only the person themselves continues a send, in their own browser.",
    undefined,
    {
      field: "credential",
      rule: "the person's own browser session",
      suggestion:
        "Ask the person to open Sent and press Continue there. A dry run shows what it would do.",
    },
  );
/** One press as it was sent, on a connection or on a record. */
type Body = SendBody | z.infer<typeof singleActionBody>;

/** What a send's body has to hold before anything is looked up for it. */
function checkPress(
  principal: Principal,
  action: CatalogAction,
  body: Body,
  dryRun: boolean,
) {
  const given = body as SendBody;
  const nothing = action.starts_from === "nothing";
  if ((given.entity_key === undefined) !== nothing)
    throw new ServiceError(
      400,
      "invalid_body",
      nothing
        ? `${action.name} starts from no row.`
        : `${action.name} starts from a row.`,
      undefined,
      {
        field: "entity_key",
        rule: nothing ? "no entity_key" : "the key of the row",
        suggestion: nothing
          ? "Send {fields, press_id}."
          : "Send {entity_key, fields, press_id}.",
      },
    );
  if (given.app_version !== undefined && !("app" in action.target))
    throw new ServiceError(
      400,
      "invalid_body",
      `${action.name} is on no app.`,
      undefined,
      {
        field: "app_version",
        rule: "only for an action on an app's operation",
        suggestion: "Leave app_version out.",
      },
    );
  if (
    given.row_digest !== undefined &&
    action.from_row === undefined &&
    action.entity_label === undefined
  )
    throw nothingShown(action);
  if (principal.impersonation)
    throw new ServiceError(
      403,
      "access.impersonation_read_only",
      "Exit impersonation to run an action.",
    );
  if (given.press_id === undefined && !dryRun)
    throw new ServiceError(
      400,
      "actions.press_id_required",
      "Name the press, so that it sends once however often it is repeated.",
      undefined,
      {
        field: "press_id",
        rule: "a UUID, new for each press",
        suggestion:
          "Send press_id with a new UUID. To repeat a request whose answer was lost, send the same press_id and values again.",
      },
    );
}

/**
 * The yeses of one press, by the dataset each was about, until it is done. Each
 * has a row that says `accepted`, so a press that fails adds one that says how it
 * ended. It is noted before that row is written: an insert whose answer is lost
 * may have left one.
 */
type Accepted = {
  datasets: (string | undefined)[];
  /** Why it ended, where the audit says more than the answer. */
  reason?: string;
};

/** What the person was shown is not what stands now, so the press may mean another thing. */
const appChanged = (label: string, version: string) =>
  new ServiceError(
    409,
    "actions.app_changed",
    `${label} has changed since this page was drawn, so nothing was sent. Reload the page, then try again.`,
    undefined,
    {
      field: "app_version",
      value: version,
      rule: "the version of the app in the menu as it is now",
      suggestion:
        "Read the menu again, show the person what it says, and send its version.",
    },
  );

/** Refused until the request carries the confirmation of these exact values. */
function confirmRequired(
  action: CatalogAction,
  body: SendBody,
  confirm: string,
  row: ShownRow | undefined,
) {
  const what = [
    ...(body.entity_key === undefined
      ? []
      : [rowWords(body.entity_key, row?.name)]),
    ...Object.entries(body.fields).map(
      // Several choices are written as one text, with commas.
      ([name, value]) =>
        `${name} ${JSON.stringify(choicesOf(value)?.join(", ") ?? value)}`,
    ),
  ].join(", ");
  return new ServiceError(
    409,
    "actions.unconfirmed",
    `${action.label} deletes: ${what.slice(0, 500)}.`,
    undefined,
    {
      field: "confirm",
      value: confirm,
      rule: "a delete carries the confirmation of its exact values",
      suggestion: `Show the person what goes. When they say yes, send the same request with confirm: "${confirm}"${
        row === undefined ? "" : ` and row_digest: "${row.digest}"`
      }.`,
      ...(row && { row }),
    },
  );
}

/**
 * Whether a press waits until somebody confirmed the row: what leaves of it always,
 * and, where the action asks to confirm, its name or that it is not in our data yet.
 * Any other press without a digest runs, for a caller that was shown nothing.
 */
const rowAsks = (action: CatalogAction, row: ShownRow) =>
  action.from_row !== undefined ||
  (action.confirm === true &&
    (row.name?.text != null || row.name?.not_in_data === true));

/** Refused until the request names the row as it is called now. The answer says how. */
function nameUnconfirmed(
  action: CatalogAction,
  key: string,
  row: ShownRow,
  shown: string | undefined,
) {
  const nothing = `Nothing was ${"records" in action.target ? "saved" : "sent"}.`;
  const missing = row.name?.not_in_data === true;
  const now = missing
    ? `${key} is not in our data now`
    : row.name?.text != null
      ? `This row is ${rowWords(key, row.name)} now`
      : row.name?.hidden === true
        ? `The name of ${key} is hidden from you now`
        : `${key} has no name now`;
  const [code, message, rule] =
    shown === undefined
      ? ([
          "actions.row_unconfirmed",
          `${action.label} is for ${rowWords(key, row.name)}, and nobody has confirmed that. ${nothing}`,
          "a press of an action that asks to confirm carries the digest of the row's name that the person was shown",
        ] as const)
      : ([
          "actions.row_changed",
          `${now}, which is not what was shown. ${nothing}`,
          "the digest of the row's name as it is now",
        ] as const);
  return new ServiceError(409, code, message, undefined, {
    field: "row_digest",
    rule,
    suggestion: `${
      missing
        ? "Show the person the key, and that it is not in our data yet, so that they check the number."
        : "Show the person what the row is called and its key."
    } When they say that it is the one they mean, send the same request with row_digest: "${row.digest}".`,
    row,
  });
}

/**
 * Refused until the request carries the digest of the values that would leave now. The
 * answer has them, so whoever asks can show them.
 */
function rowUnconfirmed(
  action: CatalogAction,
  key: string,
  row: ShownRow,
  shown: string | undefined,
) {
  if (action.from_row === undefined)
    return nameUnconfirmed(action, key, row, shown);
  const called =
    row.name?.text == null ? "" : ` The row is ${rowWords(key, row.name)}.`;
  const suggestion = `Show the person every value under row. When they say that these may leave, send the same request with row_digest: "${row.digest}".`;
  return shown === undefined
    ? new ServiceError(
        409,
        "actions.row_unconfirmed",
        `${action.label} sends values of this row to an outside service, and nobody has confirmed them. Nothing was sent.${called}`,
        undefined,
        {
          field: "row_digest",
          rule: "a press carries the digest of the row's values that the person was shown",
          suggestion,
          row,
        },
      )
    : new ServiceError(
        409,
        "actions.row_changed",
        `What would be sent of this row is not what was shown, so nothing was sent.${called}`,
        undefined,
        {
          field: "row_digest",
          rule: "the digest of the row's values as they are now",
          suggestion,
          row,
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
  assistants,
  actions,
  connections = [],
  apps = [],
  recordTypes,
  pool,
  logger,
  authorizer,
  catalog,
  queries,
  audit,
  records,
  tagPolicies = catalogTagPolicies(pool),
  maskingKey,
  digestKey,
  limiter,
  guests,
  appVersion,
}: ActionDeps) {
  const status = createActionStatus({
    actions,
    connections,
    apps,
    pool,
    logger,
    authorizer,
    catalog,
    audit,
    queries,
    tagPolicies,
    maskingKey,
  });
  const decision = createActionDecision({
    pool,
    authorizer,
    catalog,
    queries,
    digestKey,
    actions,
    answered: newestAnswer(pool, status),
  });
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

  /** The send this press already queued, if it did. */
  async function pressed(
    principal: Principal,
    action: CatalogAction,
    body: SendBody,
    continued: Continuing | undefined,
  ) {
    const { rows } = await pool
      // The digest of the values that left is part of the press too, and is kept with
      // the send. One of a name alone is not: the row's key is what was sent.
      .query<{ send: string; same: boolean }>(
        "select p.send,p.same and s.row_digest is not distinct from $7 and s.continues is not distinct from $8 as same from public.action_send_pressed($1,$2,$3,$4,$5,$6) p join public.action_send s on s.id=p.send",
        [
          principal.kind,
          principal.id,
          body.press_id,
          action.name,
          body.entity_key ?? null,
          JSON.stringify(body.fields),
          (action.from_row && body.row_digest) ?? null,
          continued?.send ?? null,
        ],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    return rows[0] ?? null;
  }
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
      submitted?: Submitted;
      fromRow?: readonly string[];
      rowNotInData?: true;
      continues?: Continuing | undefined;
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
   * Waits for the row that says how a press ended. Without it a refusal is
   * answered as "try again": it wrote nothing, or was a send, which its press_id
   * keeps to one. Any other error may come after a commit, and a record has no
   * press_id, so trying again could write it twice: the caller gets that error.
   */
  async function endingRecorded(
    requestId: string,
    error: unknown,
    written: Promise<void>,
  ) {
    try {
      await written;
    } catch (cause) {
      if (error instanceof ServiceError)
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      logger.error("How an action ended could not be recorded", {
        request_id: requestId,
        error: errorName(cause),
        ended_by: errorName(error),
      });
    }
  }

  /**
   * A further row for every yes of a press that then failed: the log only takes
   * rows, and the last one says how it ended.
   */
  async function refusedAfter(
    principal: Principal,
    requestId: string,
    name: string,
    dryRun: boolean,
    accepted: Accepted,
    error: unknown,
  ) {
    const { status, reason } = endingOf(error, dryRun);
    const events = accepted.datasets.splice(0).map((dataset) => ({
      principal,
      requestId,
      resource: { kind: "action", id: name },
      action: dryRun ? "dry_run" : "run",
      decision: "deny" as const,
      status,
      reason: accepted.reason ?? reason,
      ...(dataset !== undefined && { dataset }),
    }));
    if (events.length === 0) return;
    await endingRecorded(requestId, error, recordEach(audit, events));
  }

  /**
   * Counts the run before any decision, since each one is audited: a window's
   * first refusal leaves an audit row, and no later one does.
   */
  async function counted(
    principal: Principal,
    requestId: string,
    name: string,
    verb: "run" | "dry_run" | "limits",
  ) {
    const guest = principal.guest !== undefined;
    if (guest && guests === undefined) throw notFound("action_not_found");
    const taken = await (
      guest && guests !== undefined
        ? guests.take({ ...principal, id: "action:guests" }, true)
        : limiter.take(principal, "action")
    ).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    if (taken.allowed) return;
    if (taken.first === true)
      await record(principal, requestId, invalidName(name), {
        action: verb,
        decision: "deny",
        status: "rate_limited",
        reason: "rate_limited",
      });
    if (guest) throw demoBusy(taken.retryAfter);
    throw new ServiceError(
      429,
      "rate_limited",
      `You have run or asked about ${String(ACTION_RATE_LIMIT.limit)} actions in the last minute. Retry after ${String(taken.retryAfter)} s.`,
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

  /**
   * Everything about a request that needs no total: who asks, what they typed and
   * the row. `decide` then asks the action's own policy, and is the only part that
   * counts, so a batch is checked whole before any of it is on a total.
   */
  async function prepare(
    principal: Principal,
    requestId: string,
    name: string,
    raw: unknown,
    dryRun: boolean,
    access: TargetAccess = targetAccess,
    continued?: Continuing,
  ) {
    const action = byName.get(name);
    const verb = dryRun ? "dry_run" : "run";
    if (
      action === undefined ||
      (!("records" in action.target) &&
        actionBinding(connections, action) === undefined)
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
    const denied = (
      status: string,
      reason: string,
      more: {
        dataset?: string;
        masking?: MaskingAudit;
        submitted?: Submitted;
      } = {},
    ) =>
      record(principal, requestId, action.name, {
        action: verb,
        decision: "deny",
        status,
        reason,
        ...more,
        continues: continued,
      });
    const sends = !("records" in action.target);
    /** Set once they may run it: before that, nothing is said of either. */
    let dataset: string | undefined;
    let body: Body | undefined;
    let masking: MaskingAudit | undefined;
    // A caller allowed to run the action learns its metric is written wrongly.
    const refuseQualified = async (datasets: readonly string[]) => {
      if (datasets.length > 0 || !attachMetric?.includes(".")) return;
      await denied("records.metric_qualified", "records.metric_qualified");
      refuseQualifiedMetric(attachMetric, "attach_metric");
    };
    /** What the caller did wrong, on record before it is told. */
    const onRecord = async <T>(work: () => T | Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof ServiceError)
          await denied(error.code, error.code, { dataset });
        throw error;
      }
    };
    const typed = async (datasets: readonly string[]): Promise<Body> => {
      await refuseQualified(datasets);
      [dataset] = datasets;
      // Before the body is read: no later refusal tells of a target's value,
      // of what it would replace or of the record's fields.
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
          await denied(
            error.code,
            error.code === "action_not_found"
              ? "target_value_withheld"
              : error.code,
            { dataset, ...(masking && { masking }) },
          );
          throw error;
        }
      return onRecord(() => {
        const parsed = (sends ? sendBody : singleActionBody).safeParse(raw);
        if (!parsed.success) throw invalidBody();
        const sent: Body = parsed.data;
        // Each list in the order of its options, before anything compares values.
        body =
          "fields" in sent
            ? { ...sent, fields: inOptionOrder(action, sent.fields) }
            : sent;
        return body;
      });
    };
    // A repeat answers with the first send, whatever has become of the row
    // since. Nothing is queued, so nothing more has to hold.
    const repeats = async () => {
      if (!sends || dryRun || body === undefined) return null;
      const earlier = await pressed(
        principal,
        action,
        body as SendBody,
        continued,
      );
      if (earlier === null) return null;
      await record(principal, requestId, action.name, {
        action: verb,
        decision: earlier.same ? "allow" : "deny",
        status: earlier.same ? "repeated" : "actions.press_reused",
        ...(dataset && { dataset }),
        ...(!earlier.same && { reason: "actions.press_reused" }),
        continues: continued,
      });
      if (!earlier.same) throw pressReused();
      return { repeated: earlier.send };
    };
    const ready = async (given: Body) => {
      await onRecord(async () => {
        if (sends) checkPress(principal, action, given, dryRun);
        // Before the row rule: a writer whose rule sits on a masked key must get
        // one answer for a value inside the rule and one outside it.
        if ("attach_metric" in given)
          await refuseMaskedNarrow(principal, declared, given);
      });
      const accepted = await repeats();
      if (accepted !== null) return accepted;
      // Asked again as the send is queued, where nothing can come in between.
      if (continued !== undefined) {
        const problem = await onRecord(() =>
          continueProblem(pool, principal, continued.send).catch(
            (cause: unknown) => {
              throw unavailable(cause);
            },
          ),
        );
        // Perhaps by this very press, which another request queued since it was asked after.
        const first = problem === "again" ? await repeats() : null;
        if (first !== null) return first;
        await onRecord(() => {
          if (problem === "missing") throw notFound("action_not_found");
          if (problem !== null) throw continueRefused(problem);
        });
      }
      // Before the row, and the same for every key, so a no tells nothing of one.
      await onRecord(async () => {
        const held = await decision.keyHeld(
          principal,
          action,
          "fields" in given ? given.fields : {},
        );
        if (held !== null) throw held;
      });
      return null;
    };
    const refuse = async (
      error: ServiceError,
      reason: string,
      submitted?: Submitted,
    ) => {
      await denied(error.code, reason, {
        ...(dataset && { dataset }),
        ...(submitted && { submitted }),
      });
      return error;
    };
    /**
     * Refuses, unless the same press was accepted beside this one: a repeat never
     * reads as refused. Where the action has a total, giving back the share they
     * have in common first means that the other cannot be accepted after this look.
     */
    const refuseOrRepeat = async (
      hold: TotalHold | undefined,
      ...refusal: Parameters<typeof refuse>
    ) => {
      await hold?.drop().catch((cause: unknown) => {
        throw unavailable(cause);
      });
      const accepted = await repeats();
      if (accepted !== null) return accepted;
      throw await refuse(...refusal);
    };
    /**
     * Nobody could say, so it is "try again" and never a no: the row may well be
     * theirs. They already know the action is there.
     */
    const undecided = (cause: unknown): [ServiceError, string] => {
      if (!(cause instanceof Undecided)) throw cause;
      const row = cause.stage === "row";
      logger.error(
        row
          ? "Action row visibility lookup failed"
          : "Action submit decision failed",
        { request_id: requestId, error: errorName(cause) },
      );
      return [
        unavailable(cause.cause),
        row ? "row_undecided" : "submit_undecided",
      ];
    };
    let admission: Awaited<
      ReturnType<typeof decision.admit<Body, { repeated: string }>>
    >;
    try {
      admission = await decision.admit(
        {
          principal,
          requestId,
          action,
          type: declared,
          // An explanation's fields are written to the type it explains with.
          written:
            "records" in action.target
              ? byType.get(action.target.explanation ?? action.target.records)
              : undefined,
          // Asked with what this press writes, before anything else of it is read.
          ...("records" in action.target && {
            does: doesToRecord(declared, {
              ...(recordId !== undefined && { record_id: recordId }),
              ...(typeof raw === "object" &&
                raw !== null &&
                "hide" in raw && { hide: true as const }),
            }),
          }),
        },
        { record_id: recordId, metric: attachMetric },
        { typed, ready },
      );
    } catch (cause) {
      if (
        !(cause instanceof Undecided) ||
        (cause.stage !== "datasets" && cause.stage !== "run")
      )
        return refuseOrRepeat(undefined, ...undecided(cause));
      const lookup = cause.stage === "datasets";
      logger.error(
        lookup ? "Action dataset lookup failed" : "Action authorization failed",
        { request_id: requestId, error: errorName(cause) },
      );
      await denied(
        "action_not_found",
        lookup ? "dataset_catalog_unavailable" : "authorizer_unavailable",
      );
      throw notFound("action_not_found");
    }
    const { made, keyDimension } = admission;
    if (made.stopped !== undefined) return made.stopped;
    if (made.refused !== undefined) {
      const { refused, reason, by, datasets } = made;
      // Whoever may run it, and not query what a metric of that name is about.
      if (reason === "dataset_not_queryable") await refuseQualified(datasets);
      if (by === "role" || by === "field") throw await refuse(refused, reason);
      return refuseOrRepeat(undefined, refused, reason);
    }
    // After the refusals of role, field and row, so it tells none of those callers. What a
    // policy or a total says of what was typed comes later: one it refuses learns of it too.
    const paused = await onRecord(() =>
      pausedAction(principal, pool, connections, action),
    );
    if (paused !== null) return refuseOrRepeat(undefined, paused, paused.code);
    const { datasets } = made;
    const given = made.typed;
    // After the pause, which changes the version too and says more.
    const drawn = "app_version" in given ? given.app_version : undefined;
    if (drawn !== undefined && "app" in action.target) {
      const { app, label } = action.target;
      const current = await onRecord(() => appVersion?.(principal, app));
      if (current !== drawn) {
        const changed = appChanged(label, drawn);
        return refuseOrRepeat(undefined, changed, changed.code);
      }
    }
    // Read by the api at the press, and never from the request. Before the action's own
    // policy, so nothing counts on a total while the warehouse answers. A name nobody
    // was shown, and nobody has to confirm, is not read.
    const entityKey = "entity_key" in given ? given.entity_key : undefined;
    const shown = "row_digest" in given ? given.row_digest : undefined;
    let row: ShownRow | undefined;
    try {
      if (
        action.from_row !== undefined ||
        action.confirm === true ||
        shown !== undefined ||
        dryRun
      )
        row = await decision.rowShown(
          { principal, requestId, action, type: declared },
          datasets,
          entityKey,
          actionBinding(connections, action)?.digest ?? "",
        );
      if (row === undefined && shown !== undefined) throw nothingShown(action);
    } catch (cause) {
      const [refused, reason] =
        cause instanceof ServiceError
          ? [
              cause,
              cause.code === "action_not_found"
                ? "row_not_queryable"
                : cause.code,
            ]
          : undecided(cause);
      return refuseOrRepeat(undefined, refused, reason);
    }
    const counts: Counting = {
      typed: "fields" in given ? given.fields : undefined,
      units: made.units ?? {},
    };

    const decide = async ({
      hold,
      accepted,
      batch,
      deferBudgetAcceptance = false,
    }: {
      hold: TotalHold | undefined;
      /** Takes the yes, unless it is deferred. */
      accepted: Accepted;
      /** Every item of a batch: a total counts those of one unit together. */
      batch?: readonly Counting[];
      deferBudgetAcceptance?: boolean;
    }) => {
      let may: Awaited<ReturnType<typeof decision.submit>>;
      try {
        may = await decision.submit(
          made,
          hold &&
            (() =>
              hold.count(
                // Only a send is held to one per press; a record is written each time.
                (sends ? (given as SendBody).press_id : undefined) ??
                  randomUUID(),
                batch ?? [counts],
                counts.units,
              )),
        );
      } catch (cause) {
        return refuseOrRepeat(hold, ...undecided(cause));
      }
      if (may.refused !== undefined)
        return refuseOrRepeat(hold, may.refused, may.reason, may.submitted);
      const { submitted, units } = may;
      const decidedRow = made.row;
      const confirm =
        sends && actionDeletes(connections, action)
          ? confirmation(
              action.name,
              actionBinding(connections, action)?.digest ?? "",
              (given as SendBody).entity_key ?? null,
              (given as SendBody).fields,
            )
          : undefined;
      if (
        confirm !== undefined &&
        !dryRun &&
        (given as SendBody).confirm !== confirm
      )
        return refuseOrRepeat(
          hold,
          confirmRequired(action, given as SendBody, confirm, row),
          "actions.unconfirmed",
          submitted,
        );
      if (
        row !== undefined &&
        shown !== row.digest &&
        // A dry run is how the row is asked for.
        (shown !== undefined || (!dryRun && rowAsks(action, row)))
      ) {
        const unconfirmed = rowUnconfirmed(action, entityKey ?? "", row, shown);
        return refuseOrRepeat(hold, unconfirmed, unconfirmed.code, submitted);
      }
      if (!(
        deferBudgetAcceptance &&
        "records" in action.target &&
        action.target.records === "budget"
      )) {
        accepted.datasets.push(dataset);
        await record(principal, requestId, action.name, {
          action: verb,
          decision: "allow",
          status: "accepted",
          ...(dataset && { dataset }),
          ...(masking && { masking }),
          ...(submitted && { submitted }),
          ...(row && action.from_row && { fromRow: action.from_row }),
          ...(row?.name?.not_in_data && { rowNotInData: true }),
          continues: continued,
        });
      }
      return {
        action,
        declared,
        body: given,
        dataset,
        datasets,
        keyDimension,
        verb,
        confirm,
        row,
        decidedRow,
        submitted,
        units,
      };
    };
    return { action, declared, counts, decide };
  }

  /**
   * What the caller may do with an action, and with one row of it: the answer
   * of every door. One they may not run, or about a dataset they may not query,
   * answers like a missing one. It writes nothing but its audit row.
   */
  async function limits(
    principal: Principal,
    requestId: string,
    name: string,
    target: { entity_key?: string; metric?: string },
  ): Promise<ActionLimits> {
    await counted(principal, requestId, name, "limits");
    const found = byName.get(name);
    const action =
      found !== undefined &&
      ("records" in found.target ||
        actionBinding(connections, found) !== undefined)
        ? found
        : undefined;
    const audited = (
      decision: "allow" | "deny",
      status: string,
      more: {
        reason?: string;
        dataset?: string;
        masking?: MaskingAudit;
        submitted?: Submitted;
        fromRow?: readonly string[];
        rowNotInData?: true;
      } = {},
    ) =>
      record(principal, requestId, action?.name ?? invalidName(name), {
        action: "limits",
        decision,
        status,
        ...more,
      });
    const missing = async (reason: string, dataset?: string) => {
      await audited("deny", "action_not_found", {
        reason,
        ...(dataset !== undefined && { dataset }),
      });
      return notFound("action_not_found");
    };
    const undecided = async (cause: unknown) => {
      if (!(cause instanceof Undecided)) return cause;
      logger.error("Action limits undecided", {
        request_id: requestId,
        stage: cause.stage,
        error: errorName(cause),
      });
      await audited("deny", "unavailable", { reason: "limits_undecided" });
      return unavailable(cause.cause);
    };
    if (action === undefined) {
      // Asked all the same, so a Cerbos that is down tells nobody which exist.
      await authorizer
        .authorize(principal, "run", [
          {
            kind: "action",
            id: "(unknown)",
            attr: { name: "(unknown)", roles: [], target_kind: "connection" },
          },
        ])
        .catch(async (cause: unknown) => {
          throw await undecided(new Undecided("run", cause));
        });
      throw await missing("action_not_found");
    }
    const declared =
      "records" in action.target
        ? byType.get(action.target.records)
        : undefined;
    const asked = { principal, requestId, action, type: declared };
    const ran = await decision
      .mayRun(asked, { metric: target.metric })
      .catch(async (cause: unknown) => {
        // As a press answers it: a value that no lookup takes, such as a metric
        // with a NUL, must not tell that the action is there.
        if (cause instanceof Undecided && cause.stage === "datasets") {
          logger.error("Action dataset lookup failed", {
            request_id: requestId,
            error: errorName(cause),
          });
          throw await missing("dataset_catalog_unavailable");
        }
        throw await undecided(cause);
      });
    const [dataset] = ran.datasets;
    let masking: MaskingAudit | undefined;
    const refuse = async (error: ServiceError) => {
      await audited("deny", error.code, {
        reason: error.code,
        ...(dataset !== undefined && { dataset }),
        ...(masking && { masking }),
      });
      return error;
    };
    const attached = declared?.attach !== undefined;
    // Without its metric there is no dataset to decide on, so whoever may run
    // the action is told, as a press tells them of a metric written wrongly.
    if (ran.run && attached && target.metric === undefined)
      throw await refuse(limitsTarget(action, "metric", true));
    if (!ran.all)
      throw await missing(
        ran.run ? "dataset_not_queryable" : "run_not_allowed",
        dataset,
      );
    if (!attached && target.metric !== undefined)
      throw await refuse(limitsTarget(action, "metric", false));
    // A press of a target whose value is withheld from them answers so too.
    if (declared !== undefined && holdsTargets(declared))
      try {
        await refuseBlindTarget(
          principal,
          declared,
          { metric: target.metric },
          targetAccess,
          (decided) => {
            masking = decided;
          },
        );
      } catch (cause) {
        throw cause instanceof ServiceError
          ? await refuse(cause)
          : await undecided(new Undecided("submit", cause));
      }
    // The key of an app's object is no row, and changes nothing that is said here.
    if (
      target.entity_key !== undefined &&
      !("app" in action.target) &&
      !startsFromRow(action, declared)
    )
      throw await refuse(limitsTarget(action, "entity_key", false));
    if (target.entity_key !== undefined) {
      const held = await decision
        .keyHeld(principal, action)
        .catch(async (cause: unknown) => {
          throw cause instanceof ServiceError ? await refuse(cause) : cause;
        });
      if (held !== null) throw await refuse(held);
    }
    const most = await decision
      .mayAtMost(asked, ran.datasets, {
        ...(target.entity_key !== undefined && {
          entity_key: target.entity_key,
        }),
      })
      .catch(async (cause: unknown) => {
        throw await undecided(cause);
      });
    if (most === null) throw await missing("row_not_queryable", dataset);
    // As a press of it is answered, and only past its row: whoever may not act on
    // that row hears of no pause.
    const paused = await pausedAction(
      principal,
      pool,
      connections,
      action,
    ).catch(async (cause: unknown) => {
      throw cause instanceof ServiceError ? await refuse(cause) : cause;
    });
    if (paused !== null) throw await refuse(paused);
    // The row's name, and what a press would send of it, for the person to confirm. Not
    // for one who could not press: nothing would leave.
    const row =
      target.entity_key === undefined || !most.answer.allowed
        ? undefined
        : await decision
            .rowShown(
              asked,
              ran.datasets,
              target.entity_key,
              actionBinding(connections, action)?.digest ?? "",
            )
            .catch(async (cause: unknown) => {
              if (!(cause instanceof ServiceError))
                throw await undecided(cause);
              throw cause.code === "action_not_found"
                ? await missing("row_not_queryable", dataset)
                : await refuse(cause);
            });
    await audited("allow", most.answer.allowed ? "accepted" : "never_allowed", {
      ...(dataset !== undefined && { dataset }),
      ...(masking && { masking }),
      ...(most.submitted && { submitted: most.submitted }),
      ...(row && action.from_row && { fromRow: action.from_row }),
      ...(row?.name?.not_in_data && { rowNotInData: true }),
    });
    return {
      ...most.answer,
      ...(!("records" in action.target) &&
        actionDeletes(connections, action) && { deletes: true as const }),
      ...(row && { row }),
    };
  }

  /** One press, with what it holds of its action's totals where it has any. */
  const press = {
    async run(
      principal: Principal,
      requestId: string,
      name: string,
      raw: unknown,
      dryRun: boolean,
      hold: TotalHold | undefined,
      accepted: Accepted,
      /** When the request came: a sign-in ended since then stops its send. */
      asked: Date,
      continued?: Continuing,
      bound?: ForRequest,
    ): Promise<ActionAnswer> {
      const settle =
        hold === undefined && bound?.settle === undefined
          ? undefined
          : async (client: PoolClient, written: unknown) => {
              await hold?.settle(client);
              await bound?.settle?.(client, { written });
            };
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
          const checked = [];
          for (const [index, item] of items.entries()) {
            let policy: string | undefined;
            try {
              const prepared = await prepare(
                principal,
                requestId,
                name,
                item,
                dryRun,
                access,
              );
              // A budget item is a record's body, never a send's.
              if ("repeated" in prepared) throw invalidBody();
              const { action, declared } = prepared;
              policy = action.policy;
              if (
                !("records" in action.target) ||
                action.target.records !== "budget" ||
                declared?.attach?.date !== "period" ||
                action.target.explanation !== undefined
              )
                throw invalidBody();
              checked.push(prepared);
            } catch (error) {
              throw batchRefusal(error, index);
            }
            // Not before the first item: only who may run it learns it has one.
            if (policy !== undefined && parsed.data.replace === true)
              throw replaceUndecided();
          }
          // Only now: the first of these puts the whole batch on its totals.
          const batch = checked.map((each) => each.counts);
          for (const [index, each] of checked.entries())
            try {
              await each.decide({ hold, accepted, batch });
            } catch (error) {
              throw batchRefusal(error, index);
            }
          const [first] = checked;
          if (first !== undefined)
            bound?.decided({
              action: first.action,
              binding: null,
              body: parsed.data,
              row: undefined,
              decidedOn: [],
              units: {},
              confirm: undefined,
            });
          const { changes, replaced } = await records.setBudgetBatch(
            principal,
            requestId,
            items,
            dryRun,
            parsed.data.replace ?? false,
            parsed.data.backfill ?? false,
            settle,
            checked[0]?.action,
          );
          if (dryRun) bound?.tried?.({ changes, replaced });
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
          // One no refuses the whole batch, and with it each item that had a yes.
          if (error instanceof ServiceError) accepted.reason = "batch_refused";
          await refusedAfter(
            principal,
            requestId,
            name,
            dryRun,
            accepted,
            error,
          );
          await endingRecorded(
            requestId,
            error,
            record(principal, requestId, invalidName(name), {
              action: dryRun ? "dry_run" : "run",
              decision: "deny",
              ...endingOf(error, dryRun),
            }),
          );
          throw recordAnswer(error, dryRun);
        }
      }
      const checked = await prepare(
        principal,
        requestId,
        name,
        raw,
        dryRun,
        targetAccess,
        continued,
      );
      const prepared =
        "repeated" in checked
          ? checked
          : await checked.decide({
              hold,
              accepted,
              deferBudgetAcceptance: true,
            });
      if ("repeated" in prepared)
        return {
          status: "pending",
          send_id: prepared.repeated,
          repeated: true,
          record: null,
        };
      const { action, declared, dataset, datasets, keyDimension, verb } =
        prepared;
      if (bound !== undefined)
        bound.decided({
          action,
          binding: actionBinding(connections, action)?.digest ?? null,
          body: prepared.body,
          row: prepared.row,
          decidedOn: await decision.decidedOn(action, prepared.decidedRow),
          units: prepared.units ?? {},
          confirm: prepared.confirm,
        });
      if (!("records" in action.target)) {
        const binding = actionBinding(connections, action);
        if (binding === undefined) throw notFound("action_not_found");
        const sent = prepared.body as SendBody;
        const goesOn =
          continued === undefined || !dryRun
            ? undefined
            : {
                finished: continued.finished,
                fields: Object.entries(sent.fields).map(([field, value]) => ({
                  name: field,
                  type:
                    action.fields.find(({ name: each }) => each === field)
                      ?.type ?? "text",
                  value,
                  unit: prepared.units?.[field] ?? null,
                })),
                // Only of columns they were just read in the clear.
                changed: await changedColumns(
                  pool,
                  principal,
                  continued.send,
                  prepared.row?.columns ?? [],
                ).catch((cause: unknown) => {
                  throw unavailable(cause);
                }),
                services: actionConnections(action).map((each) =>
                  serviceName(connections, each),
                ),
              };
        const client = await pool.connect().catch((cause: unknown) => {
          throw unavailable(cause);
        });
        const { row } = prepared;
        // Only what the handler is given is kept with the send, never a name.
        const leaving = action.from_row === undefined ? undefined : row;
        // What is counted, what was read of the row, that there was none, and the words of
        // its steps are kept in the transaction that queues the send: no sender finds one
        // without the other.
        const unnamed = row?.name?.not_in_data === true;
        let open =
          dryRun ||
          hold !== undefined ||
          bound !== undefined ||
          leaving !== undefined ||
          unnamed ||
          action.steps !== undefined ||
          continued !== undefined;
        /** From here a send may be queued though nobody could tell the api. */
        let mayBeQueued = false;
        try {
          if (open) await client.query("begin isolation level read committed");
          mayBeQueued = !open;
          const { guest } = principal;
          const result = await (guest !== undefined
            ? // Its own way in: the caps of the guests are counted there, and nowhere here.
              client.query<{ id: string }>(
                "select public.action_send_enqueue_guest($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as id",
                [
                  guest.id,
                  guest.address,
                  principal.roles,
                  requestId,
                  asked,
                  sent.press_id ?? randomUUID(),
                  action.name,
                  binding.connection,
                  binding.operation,
                  binding.digest,
                  sent.entity_key ?? null,
                  JSON.stringify(sent.fields),
                  JSON.stringify(declaredForDatabase(action.fields)),
                ],
              )
            : client.query<{ id: string }>(
                "select public.action_send_enqueue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) as id",
                [
                  action.name,
                  binding.connection,
                  binding.operation,
                  sent.entity_key ?? null,
                  JSON.stringify(sent.fields),
                  principal.kind,
                  principal.id,
                  principal.roles,
                  principal.via,
                  principal.client_id,
                  principal.sid ?? null,
                  requestId,
                  dataset ?? null,
                  JSON.stringify(declaredForDatabase(action.fields)),
                  binding.digest,
                  action.entity ?? null,
                  keyDimension,
                  datasets,
                  asked,
                  principal.kind === "person"
                    ? JSON.stringify(principal.attributes)
                    : null,
                  accountKey(principal),
                  // A dry run is rolled back, so its press is never kept.
                  sent.press_id ?? randomUUID(),
                  action.limits?.timeout_seconds ?? null,
                  needsRelease(action),
                  prepared.units === undefined
                    ? null
                    : JSON.stringify(prepared.units),
                ],
              ));
          const id = result.rows[0]?.id;
          if (id === undefined)
            throw new Error("Action enqueue returned no id");
          if (leaving !== undefined)
            await client.query("select public.action_send_row_keep($1,$2,$3)", [
              id,
              rowValues(leaving),
              leaving.digest,
            ]);
          if (unnamed)
            await client.query(
              "select public.action_send_row_not_in_data($1)",
              [id],
            );
          if (action.steps !== undefined)
            await client.query("select public.action_send_steps_keep($1,$2)", [
              id,
              action.steps,
            ]);
          // Last, once the new send has all that the two are compared by.
          if (continued !== undefined)
            await client.query("select public.action_send_continue($1,$2)", [
              id,
              continued.send,
            ]);
          if (!dryRun && open) {
            await hold?.settle(client, id);
            await bound?.settle?.(client, { send: id });
            mayBeQueued = true;
            await client.query("commit");
            open = false;
          }
          return dryRun
            ? {
                status: "dry_run",
                record: null,
                ...(prepared.confirm && { confirm: prepared.confirm }),
                ...(row && { row }),
                ...(goesOn && { continues: goesOn }),
              }
            : { status: "pending", send_id: id, record: null };
        } catch (cause) {
          if (cause instanceof ServiceError) throw cause;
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
            return recordRefusal(
              action.name,
              problem,
              nearest,
              outOfBounds(action, problem),
            );
          }
          const broken = z
            .object({ code: z.literal("23514"), constraint: z.string() })
            .safeParse(cause).data?.constraint;
          if (broken === "action_send_press_used") throw pressReused();
          const capped = guestRefusal(broken);
          if (capped !== undefined) {
            // Which cap it was is for the audit: a guest is told no more than to wait.
            accepted.reason = broken;
            throw capped;
          }
          const stopped = problemOf(broken);
          if (stopped === "missing") throw notFound("action_not_found");
          if (stopped !== undefined) throw continueRefused(stopped);
          if (broken === "action_send_waiting_check") {
            accepted.reason = "sends_waiting";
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
          if (
            broken === "action_send_body_check" ||
            broken === "action_send_guest_key"
          )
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
          if (mayBeQueued) accepted.reason = unfinished(cause);
          throw unavailable(cause);
        } finally {
          if (open) {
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
      const body = prepared.body as z.infer<typeof singleActionBody>;
      let written: RecordWrite;
      try {
        if (type === "budget") {
          if ("fields" in body && "value" in body.fields)
            checkBudgetValue(body.fields.value);
          // Authorization precedes value refusals; only validated requests are accepted.
          accepted.datasets.push(dataset);
          await record(principal, requestId, action.name, {
            action: verb,
            decision: "allow",
            status: "accepted",
            dataset,
            ...(prepared.submitted && { submitted: prepared.submitted }),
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
            settle,
            action,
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
            settle,
            action,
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
                  settle,
                  action,
                )
              : "hide" in body
                ? await records.hideRecord(
                    principal,
                    requestId,
                    type,
                    body.record_id,
                    dryRun,
                    settle,
                    action,
                  )
                : await records.addVersion(
                    principal,
                    requestId,
                    type,
                    body.record_id,
                    body.fields,
                    dryRun,
                    settle,
                    action,
                  );
        }
      } catch (error) {
        // Without a yes on record this is its only row, so it names the policy.
        if (accepted.datasets.length === 0)
          await endingRecorded(
            requestId,
            error,
            record(principal, requestId, action.name, {
              action: verb,
              decision: "deny",
              ...endingOf(error, dryRun),
              dataset,
              ...(prepared.submitted && { submitted: prepared.submitted }),
            }),
          );
        // Before the answer is made: the audit is about the error itself.
        await refusedAfter(principal, requestId, name, dryRun, accepted, error);
        throw recordAnswer(error, dryRun);
      }
      if (dryRun) bound?.tried?.(written);
      return dryRun
        ? { status: "dry_run", record: null }
        : {
            status: "done",
            record: { id: written.id, version: written.version },
          };
    },
  };

  async function attempt(
    principal: Principal,
    requestId: string,
    name: string,
    raw: unknown,
    dryRun: boolean,
    asked: Date,
    continued?: Continuing,
    bound?: ForRequest,
  ): Promise<ActionAnswer> {
    const action = byName.get(name);
    const hold =
      action?.totals &&
      holdTotals(pool, principal, action, dryRun, continued?.send);
    const accepted: Accepted = { datasets: [] };
    try {
      return await press.run(
        principal,
        requestId,
        name,
        raw,
        dryRun,
        hold,
        accepted,
        asked,
        continued,
        bound,
      );
    } catch (error) {
      await refusedAfter(principal, requestId, name, dryRun, accepted, error);
      throw error;
    } finally {
      // What was done stays counted. Left behind, the rest stops by itself.
      await hold?.drop().catch((cause: unknown) => {
        logger.warn("An action's reservation was left to run out", {
          request_id: requestId,
          error: errorName(cause),
        });
      });
    }
  }

  /**
   * Whether somebody's assistant is about to change something. It is read from the
   * sign-in the request came with, and never from what the request says of itself.
   */
  const byAssistant = (principal: Principal) =>
    assistants !== "run_at_once" && isAssistant(authorizer, principal);

  return {
    /**
     * A press for a request, already counted where it was asked for: as the person, once
     * more with every question, and bound to what they were shown.
     */
    forRequest: (
      principal: Principal,
      requestId: string,
      name: string,
      raw: unknown,
      dryRun: boolean,
      asked: Date,
      bound: ForRequest,
    ): Promise<ActionAnswer> =>
      attempt(principal, requestId, name, raw, dryRun, asked, undefined, bound),
    limits,
    /** The press's own questions, which a release asks again (action-release.ts). */
    decision,
    status,
    /** What was sent, the caller's own or everyone's (action-sent.ts). */
    sent: createSentList({
      actions,
      connections,
      pool,
      logger,
      authorizer,
      catalog,
      audit,
      limiter,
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
      await counted(principal, requestId, name, dryRun ? "dry_run" : "run");
      const action = byName.get(name);
      if (
        !dryRun &&
        action !== undefined &&
        action.does !== "read" &&
        assistants !== "run_at_once" &&
        byAssistant(principal)
      )
        return assistants.ask(principal, requestId, action, raw, asked);
      return attempt(principal, requestId, name, raw, dryRun, asked);
    },
    /**
     * Goes on with a send of the caller's own that stopped where its handler can. It is
     * a press like any other, of the same action, row and values, which nobody sends
     * here: the api reads them from the first send, and decides, reads the row and
     * counts anew. The database lets each send be gone on from once.
     */
    async continueSend(
      principal: Principal,
      requestId: string,
      id: string,
      raw: unknown,
      dryRun: boolean,
      asked = new Date(),
    ): Promise<ActionAnswer> {
      const verb = dryRun ? "dry_run" : "run";
      await counted(principal, requestId, id, verb);
      const stopped = await stoppedSend(pool, principal, id).catch(
        (cause: unknown) => {
          throw unavailable(cause);
        },
      );
      const refuse = async (
        error: ServiceError,
        name: string,
        continues?: Continuing,
      ) => {
        await record(principal, requestId, name, {
          action: verb,
          decision: "deny",
          status: error.code,
          reason: error.code,
          continues,
        });
        return error;
      };
      if (stopped === undefined)
        throw await refuse(notFound("action_not_found"), invalidName(id));
      if (
        !dryRun &&
        byAssistant(principal) &&
        byName.get(stopped.action)?.does !== "read"
      )
        throw await refuse(pressRequired(), stopped.action);
      const continued: Continuing = {
        send: id,
        first: stopped.first,
        finished: finishedSteps(stopped),
      };
      const body = continueBody.safeParse(raw);
      if (!body.success)
        throw await refuse(
          new ServiceError(
            400,
            "invalid_body",
            "The body does not say how to continue this send.",
            undefined,
            {
              field: "body",
              rule: "{press_id}, with confirm and row_digest where a dry run gave them",
              suggestion:
                "Send {press_id} with a new UUID. The values are those of the first send and cannot be changed.",
            },
          ),
          stopped.action,
          continued,
        );
      const action = sentAction(byName, connections, stopped);
      if (action === undefined || !sameSteps(action, stopped))
        throw await refuse(
          continueRefused("changed"),
          stopped.action,
          continued,
        );
      return attempt(
        principal,
        requestId,
        stopped.action,
        {
          ...(stopped.entity_key !== null && {
            entity_key: stopped.entity_key,
          }),
          fields: stopped.fields,
          ...body.data,
        },
        dryRun,
        asked,
        continued,
      );
    },
  };
}

/** What the routes call. The decision is for the release service alone. */
export type ActionService = Omit<
  ReturnType<typeof createActionService>,
  "decision" | "forRequest"
>;
