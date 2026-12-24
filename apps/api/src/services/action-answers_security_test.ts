/**
 * The noes of the decision on an action, as the caller reads them and as the
 * audit keeps them. For an action on a connection each fault stands alone and
 * beside every other one, so the order of the questions shows: whichever is asked
 * first answers, and nothing else is told. For a budget, alone and in a batch,
 * the order is shown for the pairs named here. Not here: a rate limit,
 * impersonation, a masked split, a new version or a hide of a record, and what
 * the record store refuses.
 *
 * The same presses are then put to `decide.js`, which answers a project's own
 * tests in `mb check`: it must say what the route says.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { budgetBatchFixture } from "../../test/budget-batches.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { publishRecordRowPolicy } from "../../test/records.js";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { type AuditEvent, createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { ActionCase, CaseAnswer } from "./action-cases.js";
import { actionBinding, confirmation } from "./action-send.js";
import { fieldWords } from "./action-words.js";
import { type ActionDeps, createActionService } from "./actions.js";
import { invalidName } from "./audit-name.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { ServiceError } from "./service-error.js";

// Which question refused, and by which rule, as the route's own decision said it:
// the answer and the audit leave that out. The real functions still decide.
const noes = vi.hoisted(() => [] as { by: string | null; rule?: string }[]);
// A named type: semgrep cannot parse typeof import() as a type argument.
type Decide = typeof import("../access/action-decide.js");
vi.mock("../access/action-decide.js", async (importOriginal) => {
  const real = await importOriginal<Decide>();
  const heard = <T extends object>(end: T): T => {
    if ("by" in end) noes.push(end as (typeof noes)[number]);
    return end;
  };
  return {
    ...real,
    admit: async (...asked: Parameters<typeof real.admit>) =>
      heard(await real.admit(...asked)),
    submit: async (...asked: Parameters<typeof real.submit>) =>
      heard(await real.submit(...asked)),
  };
});

const POLICIES = {
  "actions/void.yaml": `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: void
  rules:
    - name: small
      actions: [submit]
      effect: EFFECT_ALLOW
      roles: [account_manager]
      condition:
        match:
          all:
            of:
              - expr: R.attr.fields.amount <= 1000.0
              - expr: R.attr.totals.voided <= 1050.0
              - expr: R.attr.row.status == "open"
              - expr: '"eu" in P.attr.regions'
    - name: locked
      actions: [submit]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.row.status == "locked"
      output:
        when:
          ruleActivated: '"A locked deal is not voided."'
`,
  "actions/ask.yaml": `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ask
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: ["*"]
      condition: { match: { expr: R.attr.fields.days <= 10.0 } }
`,
  "actions/budgets.yaml": `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: budgets
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [finance_budget_owner]
      condition:
        match:
          all:
            of:
              - expr: R.attr.fields.value <= 1000.0
              - expr: R.attr.totals.planned <= 1500.0
`,
};

const target = { connection: "crm", operation: "send" };
/** It has everything a decision can ask about, and deletes, so it is confirmed last. */
const voidDeal: CatalogAction = {
  name: "void_deal",
  label: "Void",
  does: "delete",
  entity: "deals.deal",
  roles: ["account_manager"],
  policy: "void",
  decide_on: {
    fields: ["amount"],
    row: ["deals.status", "deals.currency"],
    totals: ["voided"],
  },
  totals: { voided: { sum: "amount", per: "person", within: "1d" } },
  fields: [
    {
      name: "amount",
      type: "number",
      min: 1,
      required: true,
      unit: { column: "currency" },
    },
    { name: "desk", type: "choice", options: ["DK", "SE"], within: "desks" },
    { name: "note", type: "text", min: 3, max: 10 },
  ],
  target,
};
const tagDeal: CatalogAction = {
  name: "tag_deal",
  label: "Tag",
  entity: "deals.deal",
  roles: ["account_manager"],
  fields: [],
  target,
};
const askDesk: CatalogAction = {
  name: "ask_desk",
  label: "Ask",
  does: "create",
  starts_from: "nothing",
  unscoped: "Anyone may ask.",
  roles: "everyone",
  policy: "ask",
  decide_on: { fields: ["days"] },
  fields: [{ name: "days", type: "number", required: true, unit: "count" }],
  target,
};
const actions = [voidDeal, tagDeal, askDesk];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [{ operation: "send", method: "POST" as const, path: "/sends" }],
  },
];

/** The warehouse: what each key finds, and what of it the reader may not see. */
type Deal = {
  status?: string;
  currency?: string;
  country?: string;
  times?: number;
  masked?: string;
  withheld?: string;
};
const DEALS: Record<string, Deal> = {
  open: {},
  locked: { status: "locked" },
  foreign: { country: "SE" },
  twice: { times: 2 },
  currency_masked: { masked: "currency" },
  currency_blank: { currency: " " },
  status_masked: { masked: "status" },
  status_withheld: { withheld: "status" },
  status_empty: { status: "" },
};
/** The reader's own governed query: their row rule holds, and so do their masks. */
const queryDataset = (
  { attributes }: Principal,
  {
    aql,
    input,
  }: { aql: string; input: { filters: { values: readonly string[] }[] } },
) => {
  const columns = [...aql.matchAll(/(\w+): deals\.(\w+)/gu)].map(
    ([, name = "", column = ""]) => ({ name, column }),
  );
  const key = input.filters[0]?.values[0] ?? "";
  const deal = DEALS[key];
  if (columns.some(({ column }) => column === deal?.withheld))
    return Promise.reject(
      new ServiceError(403, "masked_field_denied", "It is withheld."),
    );
  const row: Record<string, string | null> = {
    deal: key,
    status: "open",
    currency: "eur",
    country: "DK",
    ...(deal?.currency !== undefined && { currency: deal.currency }),
    ...(deal?.country !== undefined && { country: deal.country }),
    // An empty column is a null of the warehouse.
    ...(deal?.status !== undefined && { status: deal.status || null }),
  };
  const { markets } = attributes;
  const seen =
    deal !== undefined &&
    Array.isArray(markets) &&
    markets.includes(row.country ?? "");
  return Promise.resolve({
    has_more: false,
    next_cursor: null,
    columns: columns.map(({ name }) => ({ name, semantic_type: "text" })),
    result: {
      fields: columns.map(({ name }) => name),
      records: Array.from({ length: seen ? (deal.times ?? 1) : 0 }, () =>
        columns.map(({ column }) => row[column] ?? null),
      ),
    },
    masked_fields: columns
      .filter(({ column }) => column === deal?.masked)
      .map(({ name }) => ({ field: name, tag: "pii", mask: "sha256" })),
  });
};

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const batches = budgetBatchFixture();
const built = build([]);
const DIGEST = "a".repeat(64);
let cerbos: PolicyCerbos;
let authorizer: Authorizer;
let app: ReturnType<typeof createApp>;
let budgets: ReturnType<typeof createApp>;
let unpublish: () => Promise<void>;
const appOf = (
  actionService: ReturnType<typeof createActionService>,
  auth = built.auth,
) =>
  createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    apiKeys: apiKeyRuntime(pool),
    actionService,
  });
/** Of these three, a case replaces the one that fails. */
type Reads = {
  by?: Authorizer;
  attributes?: DatasetCatalog["attributes"];
  read?: typeof queryDataset;
  /** The api's own connections to Postgres. */
  db?: pg.Pool;
  log?: ActionDeps["audit"];
};
const deals = ({
  by = authorizer,
  attributes = () => Promise.resolve(datasetAttributes(["domain:sales"])),
  read = queryDataset,
  db = pool,
  log = audit,
}: Reads = {}) =>
  createActionService({
    assistants: "run_at_once",
    pool: db,
    logger,
    authorizer: by,
    audit: log,
    actions,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, by, { actions, record_types: [] }),
    limiter: noLimit,
    queries: { queryDataset: read } as unknown as Pick<
      QueryService,
      "queryDataset" | "metricReading"
    >,
    catalog: {
      names: () => ["sales"],
      attributes,
      semanticSourceDigest: DIGEST,
      rowRules: () => [{ field: "deals.country", attribute: "markets" }],
    },
  });
/** With `queries`, whether a metric's value is withheld is asked of them. */
const budgetActions = (
  queries?: Pick<QueryService, "queryDataset" | "metricReading">,
  store: ActionDeps["records"] = batches.store,
  log: ActionDeps["audit"] = audit,
) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer,
    audit: log,
    limiter: noLimit,
    actions: batches.actions.map((each) => ({
      ...each,
      fields: [
        {
          name: "value",
          type: "number",
          min: 0,
          required: true,
          unit: "DKK",
        },
      ],
      policy: "budgets",
      decide_on: { fields: ["value"], totals: ["planned"] },
      totals: { planned: { sum: "value", per: "person", within: "1d" } },
    })),
    recordTypes: batches.types,
    records: store,
    ...(queries && { queries }),
    catalog: {
      names: () => ["orders"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });

type Who = { roles: string[]; attributes: Record<string, string[]> };
const manager = (): Who => ({
  roles: ["account_manager", "viewer"],
  attributes: { desks: ["DK"], markets: ["DK"], regions: ["eu"] },
});
const known = new Map<string, { cookie: string; id: string }>();
/** Somebody with exactly these roles and values, signed in once for all cases. */
async function person(who: Who) {
  const key = JSON.stringify(who);
  const before = known.get(key);
  if (before !== undefined) return before;
  const cookie = await signIn(built, who.roles, who.attributes);
  const { id } = await body(
    await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
  );
  if (typeof id !== "string") throw new Error("nobody signed in");
  const made = { cookie, id };
  known.set(key, made);
  return made;
}

type Audited = {
  action: string;
  resource_id: string;
  decision: string;
  status: string;
  reason: string | null;
  dataset: string | null;
  after: unknown;
};
/** What a request left behind: its status, its whole answer and its audit rows. */
async function whole(made: Response | Promise<Response>) {
  const response = await made;
  const { rows } = await migrator.query<Audited>(
    `select action,resource_id,decision,status,reason,dataset,after from audit_event
      where request_id=$1 and resource_kind='action' order by id`,
    [response.headers.get("x-request-id")],
  );
  return { status: response.status, answer: await body(response), audit: rows };
}
const post = (
  name: string,
  payload: unknown,
  who: Record<string, string>,
  dry = false,
  on = app,
) =>
  from(on, `/api/v1/actions/${name}${dry ? "?dry_run=true" : ""}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", ...who },
    body: JSON.stringify(payload),
  });

/** A refusal's body: what it does not name is null. */
const no = (
  error: string,
  message: string,
  more: {
    field: string;
    value?: unknown;
    rule?: string | null;
    suggestion: string;
  },
) => ({ error, message, value: null, rule: null, ...more });
const MISSING = no(
  "action_not_found",
  "No action by that name is available to you. Ask for the list of actions in the project.",
  {
    field: "action",
    suggestion: "List the actions with mb actions list, then run one of them.",
  },
);
const SHAPE = no(
  "invalid_body",
  "The body does not identify a valid action operation.",
  {
    field: "body",
    rule: "{entity_key, fields}, {attach_metric, attach_from, fields}, {record_id, fields} or {record_id, hide: true}",
    suggestion:
      "Send an entity key or a metric and date to create, {record_id, fields} to add a version, or {record_id, hide: true} to hide.",
  },
);
const refused = (
  action: string,
  policy: string,
  label: string,
  message = `You may not run ${label} with these values.`,
) =>
  no("actions.refused", message, {
    field: "body",
    rule: `the policy ${policy} of ${action}`,
    suggestion: "Send other values, or ask someone who may do it with these.",
  });
const REFUSED = refused("void_deal", "void", "Void");
const UNKNOWN = no("actions.field_unknown", "Amuont is not a field of Void.", {
  field: "amuont",
  value: "amuont",
  rule: "a field of void_deal: amount, desk, note",
  suggestion: 'Send "amount", the nearest field.',
});
const UNAVAILABLE = no(
  "unavailable",
  "The api cannot decide or record this request right now. Retry in a few seconds.",
  {
    field: "request",
    value: "unavailable",
    rule: "Required services and audit persistence must be available.",
    suggestion: "Retry in a few seconds.",
  },
);
/** What a record write that may be there answers: look first, never "try again". */
const MAYBE_SAVED = no(
  "actions.outcome_unknown",
  "We cannot tell whether this was saved. Look at the row before you send it again.",
  {
    field: "request",
    rule: "a write whose answer was lost may have been saved",
    suggestion: "Read the records and their history to see what was saved.",
  },
);
/** Postgres says that the statement failed, so it was rolled back. */
const failed = () =>
  Promise.reject(Object.assign(new Error("down"), { severity: "ERROR" }));
const REQUIRED = no(
  "actions.field_required",
  "Amount is required to run Void.",
  {
    field: "amount",
    rule: "required",
    suggestion: "Send a value for every field the action requires.",
  },
);
const UNCOUNTED = no(
  "records.field_out_of_range",
  "Amount must be a number of at least 0, which a total counts.",
  {
    field: "amount",
    rule: "a number of at least 0, which a total counts",
    suggestion: "Send a number within the field's limits.",
  },
);
const outside = (rule: string, suggestion: string) =>
  no("actions.outside_within", "desk: not one of your desks.", {
    field: "desk",
    rule: `one of your desks: ${rule}`,
    suggestion,
  });
const VOID = {
  submitted: {
    policy: "void",
    fields: ["amount"],
    row: ["deals.status", "deals.currency"],
    totals: ["voided"],
  },
};

/** A press before it is sent. Each fault changes the one thing it is about. */
type Press = {
  name: string;
  who: Who;
  payload: Record<string, unknown>;
  fields: Record<string, unknown>;
  /** What the person voided earlier today. */
  before: number;
  confirmed: boolean;
};
const press = (): Press => ({
  name: "void_deal",
  who: manager(),
  payload: { entity_key: "open", press_id: randomUUID() },
  fields: { amount: 100, desk: "DK", note: "fine" },
  before: 0,
  confirmed: true,
});
const confirmOf = ({ payload, fields }: Press) =>
  confirmation(
    "void_deal",
    actionBinding(connections, voidDeal)?.digest ?? "",
    typeof payload.entity_key === "string" ? payload.entity_key : null,
    fields,
  );
async function send(made: Press, dry: boolean, on = app) {
  const { cookie, id } = await person(made.who);
  if (made.before > 0)
    await pool.query(
      "select from public.action_total_reserve('void_deal','person',$1,$2,$3)",
      [
        id,
        randomUUID(),
        JSON.stringify([
          {
            name: "voided",
            unit: "EUR",
            only_person: true,
            seconds: 86_400,
            amounts: [String(made.before)],
          },
        ]),
      ],
    );
  return whole(
    post(
      made.name,
      {
        ...made.payload,
        fields: made.fields,
        ...(made.confirmed && { confirm: confirmOf(made) }),
      },
      { cookie },
      dry,
      on,
    ),
  );
}

type Expected = {
  status: number;
  answer: Record<string, unknown>;
  /** The audit's own reason, where it says more than the answer. */
  reason?: string;
  /** Null where nothing is said of what the action is about. */
  dataset?: null;
  resource?: string;
  after?: unknown;
};
type Fault = Expected & {
  fault: string;
  /** What of the press it changes: two faults of one kind exclude each other. */
  of: string;
  break: (made: Press) => void;
  /** Not asked of a dry run. */
  pressOnly?: true;
};
const key =
  (entity_key: string) =>
  ({ payload }: Press) => {
    payload.entity_key = entity_key;
  };
const field =
  (name: string, value: unknown) =>
  ({ fields }: Press) => {
    fields[name] = value;
  };
const without = (role: string) => (made: Press) => {
  made.who.roles = made.who.roles.filter((each) => each !== role);
};
const unassigned =
  (name: string) =>
  ({ who }: Press) => {
    who.attributes = Object.fromEntries(
      Object.entries(who.attributes).filter(([each]) => each !== name),
    );
  };
const HIDDEN = { status: 404, answer: MISSING, reason: "row_not_queryable" };
const SAID_NO = {
  status: 403,
  answer: REFUSED,
  reason: "submit_not_allowed",
  after: VOID,
};
/** Nothing could be counted, so its policy was never asked. */
const NO_UNIT = { status: 403, answer: REFUSED, reason: "unit_missing" };

/** In the order the api asks: the first one that is there answers. */
const FAULTS: Fault[] = [
  {
    fault: "an action nobody declared",
    of: "name",
    break: (made) => {
      made.name = "absent";
    },
    status: 404,
    answer: MISSING,
    dataset: null,
    resource: invalidName("absent"),
  },
  {
    fault: "a role it does not list",
    of: "role",
    break: without("account_manager"),
    status: 404,
    answer: MISSING,
    reason: "run_not_allowed",
    dataset: null,
  },
  {
    fault: "a dataset they may not query",
    of: "dataset",
    break: without("viewer"),
    status: 404,
    answer: MISSING,
    reason: "dataset_not_queryable",
    dataset: null,
  },
  {
    fault: "a body of another shape",
    of: "shape",
    break: ({ payload }) => {
      payload.extra = 1;
    },
    status: 400,
    answer: SHAPE,
  },
  {
    fault: "a field it does not have",
    of: "unknown field",
    break: field("amuont", 1),
    status: 400,
    answer: UNKNOWN,
  },
  {
    fault: "a required field left out",
    of: "amount",
    break: (made) => {
      made.fields = { desk: made.fields.desk, note: made.fields.note };
    },
    status: 400,
    answer: REQUIRED,
  },
  {
    fault: "a text that is too short",
    of: "note",
    break: field("note", "no"),
    status: 400,
    answer: no("records.field_out_of_range", "Note: at least 3 characters", {
      field: "note",
      value: 2,
      rule: "at least 3 characters",
      suggestion: "Send a longer text.",
    }),
  },
  {
    fault: "no row named",
    of: "row",
    break: ({ payload }) => {
      payload.entity_key = undefined;
    },
    status: 400,
    answer: no("invalid_body", "void_deal starts from a row.", {
      field: "entity_key",
      rule: "the key of the row",
      suggestion: "Send {entity_key, fields, press_id}.",
    }),
  },
  {
    fault: "no press named",
    of: "press",
    pressOnly: true,
    break: ({ payload }) => {
      payload.press_id = undefined;
    },
    status: 400,
    answer: no(
      "actions.press_id_required",
      "Name the press, so that it sends once however often it is repeated.",
      {
        field: "press_id",
        rule: "a UUID, new for each press",
        suggestion:
          "Send press_id with a new UUID. To repeat a request whose answer was lost, send the same press_id and values again.",
      },
    ),
  },
  {
    fault: "a value that is not theirs",
    of: "desk",
    break: field("desk", "SE"),
    status: 403,
    answer: outside("DK", "Send one of your own values."),
  },
  {
    fault: "no values assigned to pick from",
    of: "desk",
    break: unassigned("desks"),
    status: 403,
    answer: outside(
      "you have none",
      "Ask whoever manages access to give you desks.",
    ),
  },
  {
    fault: "a row rule that shows them nothing",
    of: "markets",
    break: unassigned("markets"),
    ...HIDDEN,
  },
  { fault: "a hidden row", of: "row", break: key("foreign"), ...HIDDEN },
  { fault: "a missing row", of: "row", break: key("absent"), ...HIDDEN },
  { fault: "two rows of one key", of: "row", break: key("twice"), ...HIDDEN },
  {
    fault: "a masked unit",
    of: "row",
    break: key("currency_masked"),
    ...NO_UNIT,
  },
  {
    fault: "an empty unit",
    of: "row",
    break: key("currency_blank"),
    ...NO_UNIT,
  },
  {
    fault: "an amount no total counts",
    of: "amount",
    break: field("amount", -1),
    status: 400,
    answer: UNCOUNTED,
  },
  {
    fault: "a no with a sentence",
    of: "row",
    break: key("locked"),
    ...SAID_NO,
    answer: refused(
      "void_deal",
      "void",
      "Void",
      "A locked deal is not voided.",
    ),
  },
  {
    fault: "a total that is full",
    of: "before",
    break: (made) => {
      made.before = 1000;
    },
    ...SAID_NO,
  },
  {
    fault: "an amount over the limit",
    of: "amount",
    break: field("amount", 1001),
    ...SAID_NO,
  },
  {
    fault: "a masked column",
    of: "row",
    break: key("status_masked"),
    ...SAID_NO,
  },
  {
    fault: "a withheld column",
    of: "row",
    break: key("status_withheld"),
    ...SAID_NO,
  },
  {
    fault: "an empty column",
    of: "row",
    break: key("status_empty"),
    ...SAID_NO,
  },
  {
    fault: "a value of the person's own that is missing",
    of: "regions",
    break: unassigned("regions"),
    ...SAID_NO,
  },
  {
    fault: "a delete nobody confirmed",
    of: "confirm",
    pressOnly: true,
    break: (made) => {
      made.confirmed = false;
    },
    status: 409,
    // Its policy said yes, and no other row of the press says so.
    after: VOID,
    // With the confirmation of its values, which only the last fault can show.
    answer: (() => {
      const confirm = confirmOf(press());
      return no(
        "actions.unconfirmed",
        'Void deletes: open, amount 100, desk "DK", note "fine".',
        {
          field: "confirm",
          value: confirm,
          rule: "a delete carries the confirmation of its exact values",
          suggestion: `Show the person what goes. When they say yes, send the same request with confirm: "${confirm}".`,
        },
      );
    })(),
  },
];

const down = () => Promise.reject(new Error("down"));
/** What does not answer while a press is decided: nobody said no, and nothing is sent. */
const FAILURES: (Expected & { failure: string; reads: () => Reads })[] = [
  {
    failure: "the lookup of its dataset",
    reads: () => ({ attributes: down }),
    status: 404,
    answer: MISSING,
    reason: "dataset_catalog_unavailable",
    dataset: null,
  },
  {
    failure: "the question who may run it",
    reads: () => ({ by: { ...authorizer, authorize: down } }),
    status: 404,
    answer: MISSING,
    reason: "authorizer_unavailable",
    dataset: null,
  },
  {
    failure: "the look whether the row is theirs",
    reads: () => ({ read: down }),
    status: 503,
    answer: UNAVAILABLE,
    reason: "row_undecided",
  },
  {
    failure: "the read of the row's columns",
    reads: () => ({
      read: (principal, asked) =>
        asked.aql.includes("deals.status")
          ? down()
          : queryDataset(principal, asked),
    }),
    status: 503,
    answer: UNAVAILABLE,
    reason: "submit_undecided",
  },
  {
    failure: "the question to its own policy",
    reads: () => ({ by: { ...authorizer, ask: down } }),
    status: 503,
    answer: UNAVAILABLE,
    reason: "submit_undecided",
  },
];

/** The audit row of a no. */
const denied = (
  action: string,
  name: string,
  { answer, reason, dataset, resource, after }: Expected,
  about = "sales",
): Audited => ({
  action,
  resource_id: resource ?? name,
  decision: "deny",
  status: String(answer.error),
  reason: reason ?? String(answer.error),
  dataset: dataset === null ? null : about,
  after: after ?? null,
});
const accepted = (
  action: string,
  resource_id: string,
  after: unknown,
  dataset: string | null = "sales",
): Audited => ({
  action,
  resource_id,
  decision: "allow",
  status: "accepted",
  reason: null,
  dataset,
  after,
});
/** Both rows of a press that was queued: the decision, and the send it left. */
const queued = (
  name: string,
  after: unknown,
  dataset: string | null = "sales",
): Audited[] => [
  accepted("run", name, after, dataset),
  { ...accepted("run", name, null, dataset), status: "pending" },
];
const SENT = {
  status: "pending",
  send_id: expect.any(String) as unknown,
  record: null,
};

beforeAll(async () => {
  cerbos = startCerbosPolicy({}, POLICIES);
  authorizer = createAuthorizer(cerbos.url);
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:deals','model','semantic','deals',array['sales'],'{}'),
       ('dimension:deals.deal','dimension','semantic','deal',array['sales'],'{"primary_key":true}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    "insert into catalog_edge(child_id,parent_id,level,edge_type) values('dimension:deals.deal','model:deals','column','contains') on conflict do nothing",
  );
  unpublish = await publishRecordRowPolicy(migrator, "sales", DIGEST);
  await batches.setup();
  app = appOf(deals());
  budgets = appOf(budgetActions());
}, 180_000);
const clear = async () => {
  await migrator.query("delete from action_total");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
};
beforeEach(clear);
afterAll(async () => {
  await clear();
  await unpublish();
  await migrator.query(
    "delete from catalog_node where id in ('dimension:deals.deal','model:deals')",
  );
  cerbos.close();
  await batches.close();
  await auditPool.end();
});

describe.each([
  ["a press", false],
  ["a dry run", true],
] as const)("%s", (_name, dry) => {
  const verb = dry ? "dry_run" : "run";
  const faults = FAULTS.filter(({ pressOnly }) => !dry || !pressOnly);

  it("is taken where nothing is wrong", async () => {
    const made = press();
    expect(await send(made, dry)).toEqual(
      dry
        ? {
            status: 200,
            answer: {
              status: "dry_run",
              record: null,
              confirm: confirmOf(made),
            },
            audit: [accepted("dry_run", "void_deal", VOID)],
          }
        : { status: 202, answer: SENT, audit: queued("void_deal", VOID) },
    );
  });

  const cases = faults.flatMap((first, at) => [
    { name: first.fault, first, made: [first] },
    ...faults
      .slice(at + 1)
      .filter(({ of }) => of !== first.of)
      .map((second) => ({
        name: `${first.fault}, before ${second.fault}`,
        first,
        made: [second, first],
      })),
  ]);
  it.each(cases)("is refused for $name", async ({ first, made }) => {
    const sent = press();
    for (const each of made) each.break(sent);
    expect(await send(sent, dry)).toEqual({
      status: first.status,
      answer: first.answer,
      audit: [denied(verb, "void_deal", first)],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it.each(FAILURES)("is not taken when $failure fails", async (each) => {
    expect(await send(press(), dry, appOf(deals(each.reads())))).toEqual({
      status: each.status,
      answer: each.answer,
      audit: [denied(verb, "void_deal", each)],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it("is refused for a dataset they may not query, before a qualified metric", async () => {
    const sent = press();
    sent.payload.attach_metric = "sales.net";
    expect(await send(sent, dry)).toEqual({
      status: 400,
      answer: SHAPE,
      audit: [denied(verb, "void_deal", { status: 400, answer: SHAPE })],
    });
    without("viewer")(sent);
    expect(await send(sent, dry)).toEqual({
      status: 404,
      answer: MISSING,
      audit: [
        denied(verb, "void_deal", {
          status: 404,
          answer: MISSING,
          reason: "dataset_not_queryable",
          dataset: null,
        }),
      ],
    });
  });

  // Postgres holds a connection's values to their types and limits, after the yes.
  const typed = (rule: string, name: string, value: unknown) =>
    no("records.field_type", `${fieldWords(name)}: ${rule}`, {
      field: name,
      value,
      rule,
      suggestion: "Send the value as the field's declared type.",
    });
  it.each<
    [string, Record<string, unknown>, Expected["answer"], "asked" | "before"]
  >([
    [
      "a number sent as text",
      { amount: "100" },
      typed("a number", "amount", "100"),
      "asked",
    ],
    [
      "a number below its least",
      { amount: 0.5 },
      no(
        "records.field_out_of_range",
        "Amount must be at least 1 (in the currency of the row) to run Void.",
        {
          field: "amount",
          value: 0.5,
          rule: "at least 1",
          suggestion: "Send a number within the field's limits.",
        },
      ),
      "asked",
    ],
    ["a text of another type", { note: 5 }, typed("text", "note", 5), "asked"],
    [
      "a choice that is theirs and no option",
      { desk: "XX" },
      no("records.choice_unknown", "Desk: one of DK, SE", {
        field: "desk",
        value: "XX",
        rule: "one of DK, SE",
        suggestion: 'Send "DK", the nearest option.',
      }),
      "asked",
    ],
    [
      "a text that is too long",
      { note: "x".repeat(11) },
      no("records.field_too_long", "Note: at most 10 characters", {
        field: "note",
        value: 11,
        rule: "at most 10 characters",
        suggestion: "Shorten the text to the field's maximum.",
      }),
      "before",
    ],
    ["a required field that is null", { amount: null }, REQUIRED, "before"],
  ])("is refused for %s", async (_fault, given, answer, when) => {
    const sent = press();
    sent.who.attributes.desks = ["DK", "XX"];
    Object.assign(sent.fields, given);
    expect(await send(sent, dry)).toEqual({
      status: 400,
      answer,
      audit: [
        ...(when === "asked" ? [accepted(verb, "void_deal", VOID)] : []),
        denied(verb, "void_deal", { status: 400, answer }),
      ],
    });
  });

  it("is refused for an amount that is no number as for one no total counts", async () => {
    const sent = press();
    sent.fields.amount = "many";
    expect(await send(sent, dry)).toEqual({
      status: 400,
      answer: UNCOUNTED,
      audit: [denied(verb, "void_deal", { status: 400, answer: UNCOUNTED })],
    });
  });

  it("is refused without a field that must be theirs as without a required one, though the file calls it optional", async () => {
    const answer = no(
      "actions.field_required",
      "Desk is required to run Void.",
      {
        field: "desk",
        rule: "required",
        suggestion: "Send a value for every field the action requires.",
      },
    );
    for (const given of [{}, { desk: null }])
      for (const who of [manager(), { ...manager(), attributes: {} }]) {
        const sent = press();
        sent.who = who;
        sent.fields = { amount: 100, ...given };
        expect(await send(sent, dry)).toEqual({
          status: 400,
          answer,
          audit: [denied(verb, "void_deal", { status: 400, answer })],
        });
      }
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it("of an action without a policy is asked who and which row alone", async () => {
    const { cookie } = await person(manager());
    const tag = (entity_key: string) =>
      whole(
        post(
          "tag_deal",
          { entity_key, fields: {}, press_id: randomUUID() },
          { cookie },
          dry,
        ),
      );
    // Its columns are read for nobody, so a masked one or a second row is no matter.
    for (const each of ["open", "locked", "status_masked", "twice"])
      expect(await tag(each)).toEqual(
        dry
          ? {
              status: 200,
              answer: { status: "dry_run", record: null },
              audit: [accepted("dry_run", "tag_deal", null)],
            }
          : { status: 202, answer: SENT, audit: queued("tag_deal", null) },
      );
    for (const each of ["foreign", "absent"])
      expect(await tag(each)).toEqual({
        status: 404,
        answer: MISSING,
        audit: [denied(verb, "tag_deal", HIDDEN)],
      });
  });

  it("of an action for everyone is its policy's alone to decide, for a person", async () => {
    const { cookie } = await person({ roles: [], attributes: {} });
    const ask = (more: Record<string, unknown>, days: number) =>
      whole(
        post(
          "ask_desk",
          { fields: { days }, press_id: randomUUID(), ...more },
          { cookie },
          dry,
        ),
      );
    const after = { submitted: { policy: "ask", fields: ["days"], row: [] } };
    expect(await ask({}, 5)).toEqual(
      dry
        ? {
            status: 200,
            answer: { status: "dry_run", record: null },
            audit: [accepted("dry_run", "ask_desk", after, null)],
          }
        : { status: 202, answer: SENT, audit: queued("ask_desk", after, null) },
    );
    const rule = "Records attach to a metric's bare name, without its dataset.";
    const nos: [Record<string, unknown>, Expected][] = [
      [
        {},
        {
          status: 403,
          answer: refused("ask_desk", "ask", "Ask"),
          reason: "submit_not_allowed",
          after,
        },
      ],
      [
        { entity_key: "open" },
        {
          status: 400,
          answer: no("invalid_body", "ask_desk starts from no row.", {
            field: "entity_key",
            rule: "no entity_key",
            suggestion: "Send {fields, press_id}.",
          }),
        },
      ],
      // Told of a metric, though no field of its body could hold one.
      [
        { attach_metric: "sales.net" },
        {
          status: 400,
          answer: no("records.metric_qualified", `attach_metric: ${rule}`, {
            field: "attach_metric",
            value: "sales.net",
            rule,
            suggestion: "Send attach_metric net.",
          }),
        },
      ],
      [{ attach_metric: "net" }, { status: 400, answer: SHAPE }],
    ];
    for (const [more, expected] of nos)
      expect(await ask(more, 11)).toEqual({
        status: expected.status,
        answer: expected.answer,
        audit: [denied(verb, "ask_desk", { ...expected, dataset: null })],
      });
  });

  it("of a service account passes where its role is listed, and nowhere by the word", async () => {
    const hidden = {
      status: 404,
      answer: MISSING,
      reason: "run_not_allowed",
      dataset: null,
    } as const;
    for (const roles of [["account_manager", "viewer"], ["viewer"]]) {
      const account = await withApiKeys({
        roles,
        attributes: manager().attributes,
      });
      const { key: secret } = await account.make();
      const on = appOf(deals(), account.built.auth);
      const who = { authorization: `Bearer ${secret}` };
      const made = press();
      const pressed = await whole(
        post(
          "void_deal",
          { ...made.payload, fields: made.fields, confirm: confirmOf(made) },
          who,
          dry,
          on,
        ),
      );
      if (roles.length === 1)
        expect(pressed).toEqual({
          status: 404,
          answer: MISSING,
          audit: [denied(verb, "void_deal", hidden)],
        });
      else {
        expect(pressed.status).toBe(dry ? 200 : 202);
        expect(pressed.audit[0]).toEqual(accepted(verb, "void_deal", VOID));
      }
      expect(
        await whole(
          post(
            "ask_desk",
            { fields: { days: 5 }, press_id: randomUUID() },
            who,
            dry,
            on,
          ),
        ),
      ).toEqual({
        status: 404,
        answer: MISSING,
        audit: [denied(verb, "ask_desk", hidden)],
      });
    }
  });
});

/** The api's pool, where this query of a transaction is answered by `instead`. */
const poolWhere = (
  query: string,
  instead: (run: () => Promise<unknown>) => Promise<unknown>,
) =>
  new Proxy(pool, {
    get(target, name) {
      if (name !== "connect") {
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === "function"
          ? (value.bind(target) as unknown)
          : value;
      }
      return async () => {
        const client = await target.connect();
        return {
          query: (text: string, values?: unknown[]) => {
            const run = () => client.query(text, values);
            return text.startsWith(query) ? instead(run) : run();
          },
          release: (broken?: boolean) => {
            client.release(broken);
          },
        };
      };
    },
  });

/** The audit log, where the insert of the rows that `which` picks fails. */
const auditWhere = (
  which: (event: AuditEvent) => boolean,
  /** The row is there all the same, and only the answer is lost. */
  landed = false,
): ActionDeps["audit"] => {
  const take = async (events: readonly AuditEvent[]) => {
    const fails = events.some(which);
    if (!fails || landed) await audit.recordAll?.(events);
    if (fails) throw new Error("audit connection lost");
  };
  return { record: (event) => take([event]), recordAll: take };
};
const acceptedLost = () =>
  auditWhere(({ status }) => status === "accepted", true);
const endingFails = () => auditWhere(({ decision }) => decision === "deny");

describe("a press that was accepted, and that Postgres then did not take,", () => {
  const ended = (reason: string, name = "void_deal") =>
    denied("run", name, { status: 503, answer: UNAVAILABLE, reason });
  /** Of an action without a total: its send is queued without a transaction. */
  const tag = (): Press => ({
    ...press(),
    name: "tag_deal",
    fields: {},
    confirmed: false,
  });

  it("ends as unknown where a send without a total was queued and its answer lost", async () => {
    const db = poolWhere("select public.action_send_enqueue", async (run) => {
      await run();
      throw new Error("connection lost");
    });
    expect(await send(tag(), false, appOf(deals({ db })))).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [
        ...queued("tag_deal", null),
        ended("outcome_unknown", "tag_deal"),
      ],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(1);
  });

  it("ends as not sent where Postgres itself refused a send without a total", async () => {
    const db = poolWhere("select public.action_send_enqueue", () =>
      Promise.reject(Object.assign(new Error("down"), { severity: "ERROR" })),
    );
    expect(await send(tag(), false, appOf(deals({ db })))).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [
        accepted("run", "tag_deal", null),
        ended("unavailable", "tag_deal"),
      ],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it("ends once where the answer to its accepted row was lost", async () => {
    const on = appOf(deals({ log: acceptedLost() }));
    for (const [made, after] of [
      [press(), VOID],
      [tag(), null],
    ] as const)
      expect(await send(made, false, on)).toEqual({
        status: 503,
        answer: UNAVAILABLE,
        audit: [
          accepted("run", made.name, after),
          ended("unavailable", made.name),
        ],
      });
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it("ends as not sent where the queue failed", async () => {
    const db = poolWhere("select public.action_send_enqueue", () =>
      Promise.reject(new Error("down")),
    );
    expect(await send(press(), false, appOf(deals({ db })))).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [accepted("run", "void_deal", VOID), ended("unavailable")],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(0);
  });

  it("ends as unknown, never as not sent, where the answer to its commit was lost", async () => {
    const db = poolWhere("commit", async (run) => {
      await run();
      throw new Error("connection lost");
    });
    expect(await send(press(), false, appOf(deals({ db })))).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [...queued("void_deal", VOID), ended("outcome_unknown")],
    });
    expect((await migrator.query("select from action_send")).rowCount).toBe(1);
  });
});

describe("decide.js answers as the route does", () => {
  /** Faults a case has no words for: of the request itself, and of a hidden row. */
  const unsaid = new Set(["name", "shape", "press", "confirm", "markets"]);
  const said = FAULTS.filter(
    ({ of, reason, fault }) =>
      !unsaid.has(of) &&
      reason !== "row_not_queryable" &&
      fault !== "no row named",
  );
  const made = (...changes: ((each: Press) => void)[]) => {
    const each = press();
    for (const change of changes) change(each);
    return each;
  };
  const before = (voided: number) => (each: Press) => {
    each.before = voided;
  };
  const presses = [
    made(),
    ...said.flatMap((first, at) => [
      made(first.break),
      ...said
        .slice(at + 1)
        .filter(({ of }) => of !== first.of)
        .map((second) => made(first.break, second.break)),
    ]),
    // Each limit at it and just past it, with what the total held before.
    ...[1000, 1000.01].flatMap((amount) =>
      [0, 50, 50.01].map((voided) =>
        made(field("amount", amount), before(voided)),
      ),
    ),
  ];
  /** What this person sees of the deal, by the same table the route reads. */
  const seen = (entityKey: unknown): ActionCase["row"] => {
    const deal = DEALS[String(entityKey)] ?? {};
    const row = {
      status: deal.status ?? "open",
      currency: deal.currency ?? "eur",
    };
    return Object.fromEntries(
      Object.entries(row).filter(
        ([column, value]) =>
          value !== "" && column !== deal.masked && column !== deal.withheld,
      ),
    );
  };
  const caseOf = (
    action: CatalogAction,
    who: Who & { id: string; kind?: ActionCase["person"]["kind"] },
    more: Pick<ActionCase, "fields"> & Partial<ActionCase>,
  ): Omit<ActionCase, "id"> => ({
    action,
    person: {
      id: who.id,
      kind: who.kind ?? "person",
      roles: who.roles,
      assigned: who.attributes,
      email: null,
    },
    via: "browser",
    datasets:
      action.entity === undefined
        ? []
        : [{ name: "sales", attr: datasetAttributes(["domain:sales"]) }],
    row: {},
    so_far: {},
    ...more,
  });
  /** What the route said, in the words of an answer. */
  const routed = async (
    sending: Promise<Awaited<ReturnType<typeof whole>>>,
  ) => {
    noes.length = 0;
    const { status, answer, audit: rows } = await sending;
    if (status === 202) return { allowed: true };
    const [no] = noes;
    if (no === undefined || noes.length > 1)
      throw new Error(`${String(noes.length)} refusals of one press`);
    return {
      allowed: false,
      by: no.by,
      ...(no.rule !== undefined && { rule: no.rule }),
      reason: rows[0]?.reason,
      code: answer.error,
      message: answer.message,
    };
  };
  /** The command as the image runs it, with one variable and nothing else. */
  const decided = (cases: Omit<ActionCase, "id">[]) => {
    const ran = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/decide.ts"],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: { CERBOS_URL: cerbos.url.href },
        input: cases
          .map((each, at) => JSON.stringify({ ...each, id: String(at) }))
          .join("\n"),
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect([ran.status, ran.stderr]).toEqual([0, ""]);
    return ran.stdout
      .trim()
      .split("\n")
      .map((line, at) => {
        const { id, ...answer } = JSON.parse(line) as CaseAnswer;
        expect(id).toBe(String(at));
        return answer;
      });
  };

  it("for every value, row, total and person, alone and two at a time", async () => {
    const cases: Omit<ActionCase, "id">[] = [];
    const answers: Awaited<ReturnType<typeof routed>>[] = [];
    for (const each of presses) {
      answers.push(await routed(send(each, false)));
      await clear();
      const { id } = await person(each.who);
      cases.push(
        caseOf(
          voidDeal,
          { ...each.who, id },
          {
            entity_key: String(each.payload.entity_key),
            fields: each.fields as ActionCase["fields"],
            row: seen(each.payload.entity_key),
            so_far: { voided: each.before },
          },
        ),
      );
    }
    const found = decided(cases);
    expect(found).toEqual(answers);
    // Every way to be refused is among them, and so is a yes.
    expect(
      new Set(found.map((each) => ("by" in each ? each.by : "allowed"))),
    ).toEqual(
      new Set([
        "allowed",
        "role",
        "field",
        "within",
        "missing_value",
        "policy",
      ]),
    );
  }, 300_000);

  it("for an action for everyone, one without a policy, and a service account", async () => {
    // Whoever is signed in holds a role, and this one opens nothing.
    const nobody = { roles: ["no_permissions"], attributes: {} };
    const account = await withApiKeys(manager());
    const { key: secret } = await account.make();
    const keyed = appOf(deals(), account.built.auth);
    const cases: Omit<ActionCase, "id">[] = [];
    const answers: Awaited<ReturnType<typeof routed>>[] = [];
    const ask = async (
      action: CatalogAction,
      who: Parameters<typeof caseOf>[1],
      headers: Record<string, string>,
      more: Parameters<typeof caseOf>[2],
      on = app,
    ) => {
      const { entity_key, fields } = more;
      answers.push(
        await routed(
          whole(
            post(
              action.name,
              {
                fields,
                press_id: randomUUID(),
                ...(entity_key !== undefined && { entity_key }),
              },
              headers,
              false,
              on,
            ),
          ),
        ),
      );
      cases.push(caseOf(action, who, more));
    };
    for (const who of [nobody, manager()]) {
      const { cookie, id } = await person(who);
      for (const days of [10, 11])
        await ask(askDesk, { ...who, id }, { cookie }, { fields: { days } });
      await ask(
        tagDeal,
        { ...who, id },
        { cookie },
        { entity_key: "open", fields: {} },
      );
    }
    const service = {
      ...manager(),
      id: "a_service",
      kind: "service_account" as const,
    };
    const bearer = { authorization: `Bearer ${secret}` };
    await ask(askDesk, service, bearer, { fields: { days: 10 } }, keyed);
    await ask(
      tagDeal,
      service,
      bearer,
      { entity_key: "open", fields: {} },
      keyed,
    );
    expect(decided(cases)).toEqual(answers);
    expect(answers.map(({ allowed }) => allowed)).toEqual([
      ...[true, false, false],
      ...[true, false, true],
      ...[false, true],
    ]);
  }, 120_000);
});

it("repeated answers with the first send before what is wrong with its row or total now", async () => {
  const made = press();
  const first = await send(made, false);
  expect(first.status).toBe(202);
  // The total is full by now, and the first press is not asked about it again.
  made.before = 1000;
  expect(await send(made, false)).toEqual({
    status: 202,
    answer: { ...first.answer, repeated: true },
    audit: [{ ...accepted("run", "void_deal", null), status: "repeated" }],
  });
  // What is wrong with its fields comes before the repeat.
  expect(
    await send(
      { ...made, before: 0, fields: { ...made.fields, amuont: 1 } },
      false,
    ),
  ).toEqual({
    status: 400,
    answer: UNKNOWN,
    audit: [denied("run", "void_deal", { status: 400, answer: UNKNOWN })],
  });
  const answer = no(
    "actions.press_reused",
    "This press already sent other values.",
    {
      field: "press_id",
      rule: "a press_id names one send",
      suggestion:
        "Read what the first press did before sending again, then use a new press_id.",
    },
  );
  // Before the row and the desk are asked about, so it tells nothing of either.
  key("foreign")(made);
  field("desk", "SE")(made);
  expect(await send(made, false)).toEqual({
    status: 409,
    answer,
    audit: [denied("run", "void_deal", { status: 409, answer })],
  });
});

describe("a question about the limits", () => {
  const LIMITS: {
    asked: string;
    query: string;
    break?: (made: Press) => void;
    /** Whether they may; otherwise the refusal. */
    allowed?: boolean;
    no?: Expected;
  }[] = [
    {
      asked: "of an action nobody declared",
      query: "",
      break: (made) => {
        made.name = "absent";
      },
      no: {
        status: 404,
        answer: MISSING,
        dataset: null,
        resource: invalidName("absent"),
      },
    },
    {
      asked: "without the role",
      query: "",
      break: without("account_manager"),
      no: { status: 404, answer: MISSING, reason: "run_not_allowed" },
    },
    {
      asked: "without the dataset",
      query: "",
      break: without("viewer"),
      no: { status: 404, answer: MISSING, reason: "dataset_not_queryable" },
    },
    {
      asked: "with a metric",
      query: "?metric=net&entity_key=foreign",
      no: {
        status: 400,
        answer: no("invalid_body", "void_deal is not about a metric.", {
          field: "metric",
          rule: "no metric",
          suggestion: "Leave metric out.",
        }),
      },
    },
    ...["foreign", "absent", "twice"].map((each) => ({
      asked: `on the row ${each}`,
      query: `?entity_key=${each}`,
      no: HIDDEN,
    })),
    { asked: "on an open row", query: "?entity_key=open", allowed: true },
    {
      asked: "on a row with a masked column",
      query: "?entity_key=status_masked",
      allowed: true,
    },
    { asked: "on a locked row", query: "?entity_key=locked", allowed: false },
    {
      asked: "with no value of theirs to type",
      query: "?entity_key=open",
      break: unassigned("desks"),
      allowed: false,
    },
  ];
  it.each(LIMITS)("$asked", async (each) => {
    const made = press();
    each.break?.(made);
    const { cookie } = await person(made.who);
    const { status, answer, audit } = await whole(
      from(app, `/api/v1/actions/${made.name}${each.query}`, {
        headers: { cookie },
      }),
    );
    if (each.no === undefined) {
      expect(status).toBe(200);
      expect(answer).toMatchObject({ allowed: each.allowed });
      expect(audit).toEqual([
        {
          ...accepted("limits", "void_deal", VOID),
          status: each.allowed === true ? "accepted" : "never_allowed",
        },
      ]);
    } else
      expect({ status, answer, audit }).toEqual({
        status: each.no.status,
        answer: each.no.answer,
        audit: [denied("limits", "void_deal", each.no)],
      });
  });
});

const OWNER = { roles: ["viewer", "finance_budget_owner"], attributes: {} };
const PLANNED = {
  submitted: {
    policy: "budgets",
    fields: ["value"],
    row: [],
    totals: ["planned"],
  },
};
const NOT = refused("set_budget", "budgets", "Set budget");
const saidNo = {
  status: 403,
  answer: NOT,
  reason: "submit_not_allowed",
  after: PLANNED,
};
const nowhere = {
  status: 404,
  answer: MISSING,
  dataset: null,
} as const;
const below = no(
  "records.field_out_of_range",
  "Value must be at least 0 DKK to run Set budget.",
  {
    field: "value",
    value: "-5",
    rule: "at least 0",
    suggestion: "Send a number within the field's limits.",
  },
);

describe("a single budget", () => {
  const WITHHELD = new ServiceError(
    403,
    "masked_field_denied",
    "It is withheld.",
    undefined,
    { value: "pii", rule: "the tag pii" },
  );
  /** To this api the value of every metric is withheld from everyone. */
  const blind = () =>
    appOf(
      budgetActions({
        metricReading: () =>
          Promise.resolve({
            refusal: WITHHELD,
            masking: { unmasked: [], masked: ["pii"] },
          }),
      } as unknown as Pick<QueryService, "queryDataset" | "metricReading">),
    );
  const { sales } = batches;
  const rule = "Records attach to a metric's bare name, without its dataset.";
  const malformed = { ...batches.item("300"), extra: 1 };
  /** May run it, and may query nothing. */
  const unread = { roles: ["finance_budget_owner"], attributes: {} };
  const SINGLES: (Expected & {
    budget: string;
    payload: Record<string, unknown>;
    who?: Who;
    on?: typeof blind;
  })[] = [
    { budget: "over the limit", payload: batches.item("1001"), ...saidNo },
    {
      budget: "below the least",
      payload: batches.item("-5"),
      status: 400,
      answer: below,
    },
    {
      budget: "of another shape",
      payload: malformed,
      status: 400,
      answer: SHAPE,
    },
    {
      budget: "for a value withheld from them, before another shape",
      payload: malformed,
      on: blind,
      status: 403,
      answer: no(
        "masked_field_denied",
        `You cannot set a target for ${sales}, because its value is withheld from you.`,
        {
          field: "metric",
          value: "pii",
          rule: "the tag pii",
          suggestion: `Ask an admin for access to the value of ${sales}.`,
        },
      ),
      after: { unmasked: [], masked: ["pii"] },
    },
    {
      budget: "of a dataset they may not query",
      payload: batches.item("300"),
      who: unread,
      ...nowhere,
      reason: "dataset_not_queryable",
    },
    {
      // Its name with the dataset finds none, so no dataset is asked about.
      budget: "of a qualified metric, though they may not query its dataset",
      payload: batches.item("300", "01", `orders.${sales}`),
      who: unread,
      status: 400,
      answer: no("records.metric_qualified", `attach_metric: ${rule}`, {
        field: "attach_metric",
        value: `orders.${sales}`,
        rule,
        suggestion: `Send attach_metric ${sales}.`,
      }),
      dataset: null,
    },
    {
      budget: "of a qualified metric, without the role",
      payload: batches.item("300", "01", `orders.${sales}`),
      who: { roles: ["viewer"], attributes: {} },
      ...nowhere,
      reason: "run_not_allowed",
    },
  ];
  const set = async (
    payload: Record<string, unknown>,
    who: Who,
    dry: boolean,
    on = budgets,
  ) => {
    const { cookie } = await person(who);
    return whole(post("set_budget", payload, { cookie }, dry, on));
  };
  it.each(SINGLES)("is refused $budget", async (each) => {
    for (const dry of [false, true])
      expect(
        await set(each.payload, each.who ?? OWNER, dry, each.on?.()),
      ).toEqual({
        status: each.status,
        answer: each.answer,
        audit: [denied(dry ? "dry_run" : "run", "set_budget", each, "orders")],
      });
    expect(await batches.count()).toBe(0);
  });

  it("names the policy that said yes where its digits are refused after it", async () => {
    const value = `${"0".repeat(38)}300`;
    for (const dry of [false, true]) {
      const { status, answer, audit } = await set(
        batches.item(value),
        OWNER,
        dry,
      );
      expect([status, answer.error]).toEqual([
        400,
        "records.field_out_of_range",
      ]);
      expect(audit).toEqual([
        denied(
          dry ? "dry_run" : "run",
          "set_budget",
          { status, answer, after: PLANNED },
          "orders",
        ),
      ]);
    }
  });

  it("ends as unknown where the write was never answered, but for a dry run", async () => {
    const lost = appOf(
      budgetActions(undefined, {
        ...batches.store,
        createRecord: () => Promise.reject(new Error("connection lost")),
      }),
    );
    for (const dry of [false, true]) {
      const verb = dry ? "dry_run" : "run";
      const made = await set(batches.item("300"), OWNER, dry, lost);
      expect([made.status, made.answer]).toEqual([
        500,
        // A dry run keeps nothing, so nothing is unknown.
        dry ? { error: "internal" } : MAYBE_SAVED,
      ]);
      expect(made.audit).toEqual([
        accepted(verb, "set_budget", PLANNED, "orders"),
        denied(
          verb,
          "set_budget",
          {
            status: 500,
            answer: { error: "unavailable" },
            reason: dry ? "unavailable" : "outcome_unknown",
          },
          "orders",
        ),
      ]);
    }
  });

  it("is never told to try again where the write may be there and its ending is not on record", async () => {
    const on = appOf(
      budgetActions(
        undefined,
        {
          ...batches.store,
          createRecord: () => Promise.reject(new Error("connection lost")),
        },
        endingFails(),
      ),
    );
    expect(await set(batches.item("300"), OWNER, false, on)).toEqual({
      status: 500,
      answer: MAYBE_SAVED,
      audit: [accepted("run", "set_budget", PLANNED, "orders")],
    });
  });

  it("ends as not saved, and never as unknown, where Postgres itself failed the write", async () => {
    const on = appOf(
      budgetActions(undefined, { ...batches.store, createRecord: failed }),
    );
    expect(await set(batches.item("300"), OWNER, false, on)).toEqual({
      status: 500,
      answer: { error: "internal" },
      audit: [
        accepted("run", "set_budget", PLANNED, "orders"),
        denied(
          "run",
          "set_budget",
          { status: 500, answer: { error: "unavailable" } },
          "orders",
        ),
      ],
    });
  });

  it("is told to try again where it was refused and that is not on record", async () => {
    const on = appOf(budgetActions(undefined, batches.store, endingFails()));
    // Its team does not set the targets of this metric, which the store says.
    expect(
      await set(batches.item("300", "01", batches.spend), OWNER, false, on),
    ).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [accepted("run", "set_budget", PLANNED, "orders")],
    });
    expect(await batches.count()).toBe(0);
  });

  it("ends once where the answer to its accepted row was lost", async () => {
    const on = appOf(budgetActions(undefined, batches.store, acceptedLost()));
    expect(await set(batches.item("300"), OWNER, false, on)).toEqual({
      status: 503,
      answer: UNAVAILABLE,
      audit: [
        accepted("run", "set_budget", PLANNED, "orders"),
        denied(
          "run",
          "set_budget",
          { status: 503, answer: UNAVAILABLE },
          "orders",
        ),
      ],
    });
    expect(await batches.count()).toBe(0);
  });

  it("within both is accepted", async () => {
    expect(await set(batches.item("300"), OWNER, true)).toEqual({
      status: 200,
      answer: { status: "dry_run", record: null },
      audit: [accepted("dry_run", "set_budget", PLANNED, "orders")],
    });
  });
});

describe("a batch", () => {
  const said = (at: number, field: string, answer: ReturnType<typeof no>) => ({
    ...answer,
    message: `items[${String(at)}]: ${answer.message}`,
    field: `items[${String(at)}].${field}`,
  });
  const unasked = no(
    "invalid_body",
    "This action has a policy of its own, which is asked about each budget sent and not about the budgets replace would hide.",
    {
      field: "replace",
      rule: "no replace for an action with a policy",
      suggestion:
        "Leave replace out. Hide each budget at the other grain by its record_id first, then set these.",
    },
  );
  type Batch = {
    batch: string;
    /** Each value, or a metric that is not there. */
    values: string[];
    who?: Who;
    replace?: true;
    status: number;
    answer: Record<string, unknown>;
    /** What each item left behind; "yes" where it was accepted, and then ended. */
    items: ("yes" | Expected)[];
  };
  const BATCHES: Batch[] = [
    {
      batch: "whose second value is over the limit",
      values: ["300", "1001"],
      status: 403,
      answer: said(1, "body", NOT),
      items: ["yes", saidNo],
    },
    {
      batch: "that together is over the total",
      values: ["900", "800"],
      status: 403,
      answer: said(0, "body", NOT),
      items: [saidNo],
    },
    {
      batch: "with a value below the least, before any is asked about",
      values: ["1001", "-5"],
      status: 400,
      answer: said(1, "value", below),
      items: [{ status: 400, answer: below }],
    },
    {
      batch: "with a metric that is not there, before any is asked about",
      values: ["1001", "absent"],
      status: 404,
      answer: MISSING,
      items: [{ ...nowhere, reason: "dataset_not_queryable" }],
    },
    {
      batch: "that replaces what the policy would never see",
      values: ["1001"],
      replace: true,
      status: 400,
      answer: unasked,
      items: [],
    },
    {
      batch: "of somebody without the role, who is told nothing of the policy",
      values: ["1001"],
      who: { roles: ["viewer"], attributes: {} },
      replace: true,
      status: 404,
      answer: MISSING,
      items: [{ ...nowhere, reason: "run_not_allowed" }],
    },
  ];
  const write = async (
    { values, who = OWNER, replace }: Pick<Batch, "values" | "who" | "replace">,
    dry: boolean,
  ) =>
    whole(
      post(
        "set_budget",
        {
          items: values.map((value, at) =>
            value === "absent"
              ? batches.item("1", `0${String(at + 1)}`, "no_such_metric")
              : batches.item(value, `0${String(at + 1)}`),
          ),
          ...(replace && { replace }),
        },
        { cookie: (await person(who)).cookie },
        dry,
        budgets,
      ),
    );
  /** The last row of an item that had a yes, in a batch that was refused. */
  const withTheBatch = (
    verb: string,
    { status, answer }: Pick<Expected, "status" | "answer">,
  ) =>
    denied(
      verb,
      "set_budget",
      { status, answer, reason: "batch_refused" },
      "orders",
    );
  it.each(BATCHES)("$batch", async (each) => {
    for (const dry of [false, true]) {
      const verb = dry ? "dry_run" : "run";
      expect(await write(each, dry)).toEqual({
        status: each.status,
        answer: each.answer,
        audit: [
          ...each.items.map((item) =>
            item === "yes"
              ? accepted(verb, "set_budget", PLANNED, "orders")
              : denied(verb, "set_budget", item, "orders"),
          ),
          ...each.items
            .filter((item) => item === "yes")
            .map(() => withTheBatch(verb, each)),
          // The batch as a whole, under the digest of its name.
          denied(verb, "set_budget", {
            status: each.status,
            answer: each.answer,
            dataset: null,
            resource: invalidName("set_budget"),
          }),
        ],
      });
    }
    expect(await batches.count()).toBe(0);
  });

  it("that the record store refuses ends each of its items, all of them accepted", async () => {
    const { cookie } = await person(OWNER);
    for (const dry of [false, true]) {
      const verb = dry ? "dry_run" : "run";
      const items = [
        batches.item("300"),
        // Another team sets the targets of this metric.
        batches.item("400", "02", batches.spend),
      ];
      const made = await whole(
        post("set_budget", { items }, { cookie }, dry, budgets),
      );
      expect([made.status, made.answer.error]).toEqual([403, "forbidden"]);
      expect(made.audit).toEqual([
        ...items.map(() => accepted(verb, "set_budget", PLANNED, "orders")),
        ...items.map(() => withTheBatch(verb, made)),
        denied(verb, "set_budget", {
          ...made,
          dataset: null,
          resource: invalidName("set_budget"),
        }),
      ]);
    }
    expect(await batches.count()).toBe(0);
  });

  it("within both is accepted item by item", async () => {
    const { status, answer, audit } = await write(
      { values: ["300", "400"] },
      true,
    );
    expect(status).toBe(200);
    expect(answer).toMatchObject({
      status: "dry_run",
      record: null,
      counts: { new: 2, total: 2 },
    });
    expect(audit).toEqual(
      ["300", "400"].map(() =>
        accepted("dry_run", "set_budget", PLANNED, "orders"),
      ),
    );
  });

  const two = async (on: typeof budgets) =>
    whole(
      post(
        "set_budget",
        { items: [batches.item("300", "03"), batches.item("400", "04")] },
        { cookie: (await person(OWNER)).cookie },
        false,
        on,
      ),
    );
  const yes = () => accepted("run", "set_budget", PLANNED, "orders");

  it("ends an item once where the answer to its accepted row was lost", async () => {
    const made = await two(
      appOf(budgetActions(undefined, batches.store, acceptedLost())),
    );
    expect([made.status, made.answer.error]).toEqual([503, "unavailable"]);
    expect(made.audit).toEqual([
      yes(),
      withTheBatch("run", made),
      denied("run", "set_budget", {
        ...made,
        dataset: null,
        resource: invalidName("set_budget"),
      }),
    ]);
    expect(await batches.count()).toBe(0);
  });

  it("is never told to try again where the write may be there and its ending is not on record", async () => {
    const made = await two(
      appOf(
        budgetActions(
          undefined,
          {
            ...batches.store,
            setBudgetBatch: () => Promise.reject(new Error("connection lost")),
          },
          endingFails(),
        ),
      ),
    );
    expect(made).toEqual({
      status: 500,
      answer: MAYBE_SAVED,
      audit: [yes(), yes()],
    });
  });

  it("ends as not saved, and never as unknown, where Postgres itself failed the write", async () => {
    const made = await two(
      appOf(
        budgetActions(undefined, { ...batches.store, setBudgetBatch: failed }),
      ),
    );
    expect([made.status, made.answer]).toEqual([500, { error: "internal" }]);
    const down = { status: 500, answer: { error: "unavailable" } };
    expect(made.audit).toEqual([
      yes(),
      yes(),
      denied("run", "set_budget", down, "orders"),
      denied("run", "set_budget", down, "orders"),
      denied("run", "set_budget", {
        ...down,
        dataset: null,
        resource: invalidName("set_budget"),
      }),
    ]);
  });

  // Last, since its budgets stay.
  it("ends as unknown, never as refused, where the answer to its commit was lost", async () => {
    const store = createRecordStore(
      poolWhere("commit", async (run) => {
        await run();
        throw new Error("connection lost");
      }),
      createAuthorizer(cerbosUrl()),
      { actions: batches.actions, record_types: batches.types },
    );
    const made = await two(appOf(budgetActions(undefined, store)));
    expect([made.status, made.answer]).toEqual([500, MAYBE_SAVED]);
    const unknown = {
      status: 500,
      answer: { error: "unavailable" },
      reason: "outcome_unknown",
    };
    expect(made.audit).toEqual([
      yes(),
      yes(),
      denied("run", "set_budget", unknown, "orders"),
      denied("run", "set_budget", unknown, "orders"),
      denied("run", "set_budget", {
        ...unknown,
        dataset: null,
        resource: invalidName("set_budget"),
      }),
    ]);
    expect(await batches.count()).toBe(2);
  });
});
