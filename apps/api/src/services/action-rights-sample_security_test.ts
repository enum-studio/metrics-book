/**
 * What an administrator reads of the sample project's actions, held against what
 * a press gets. Each line of the table is put to the action service that the
 * route calls, with the project's own policies in the pinned Cerbos and its
 * record types in Postgres, never to the reading that made the line.
 *
 * It is read three times: nobody holds a role, somebody else was given the values
 * that the policies read, and somebody holds each role. A line may say that more
 * rules apply until its role is held; what it does say is never wider or narrower
 * than the answer.
 *
 * Two answers are the test's own: the row of the warehouse, and whether a metric
 * may be seen, which anfra tells. No action of the sample has a running total, so
 * the test adds two to its copy of the project: one that counts for each person and
 * one that counts for everyone. Not here: the other doors.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noLimit } from "../../test/no-limit.js";
import {
  type PolicyCerbos,
  startPolicyCerbos,
} from "../../test/policy-cerbos.js";
import { addRecordWriter, type RecordWriter } from "../../test/records.js";
import { seedTemplateGraph } from "../../test/template-catalog.js";
import { createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadPageCatalog, type PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deployRecordTypes } from "../db/migrate.js";
import { type actionRightsTable, createActionRights } from "./action-rights.js";
import { createActionService } from "./actions.js";
import { createAdminActions } from "./admin-action.js";
import { createAdminPeople } from "./admin-people.js";
import type { QueryService } from "./query.js";
import { createRecordStore, type RecordStore } from "./record-store.js";
import { ServiceError } from "./service-error.js";

const CHECKOUT = fileURLToPath(new URL("../../../../", import.meta.url));
const SAMPLE = join(CHECKOUT, "examples/ecommerce");
const REFUND = join(SAMPLE, "demo/refund_order");
/** What a checkout has built or fetched, and no project file. */
const BUILT = [".git", ".metrics_book", "target", "logs", "dbt_packages"];

/** An action on an order with two running totals, and the policy that caps them. */
const withTotals = (
  name: string,
  per: "person" | "everyone",
  sumWithin: string,
  countWithin: string,
  [each, sum, count]: readonly [string, string, string],
) => ({
  action: `
label: Credit order
entity: fct_orders_base__orders.order
fields:
  - { name: amount, type: number, min: 0, required: true, unit: EUR }
target: { connection: shop, operation: refund_order }
roles: [support]
confirm: true
decide_on: { fields: [amount], totals: [credited, credits] }
totals:
  credited: { sum: amount, per: ${per}, within: ${sumWithin} }
  credits: { count: true, per: ${per}, within: ${countWithin} }
policy: ${name}
`,
  policy: `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${name}
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [support]
      condition:
        match:
          all:
            of:
              - expr: R.attr.fields.amount <= ${each}
              - expr: R.attr.totals.credited <= ${sum}
              - expr: R.attr.totals.credits <= ${count}
`,
});
/**
 * What the test adds to its copy of the project. A sum is full before its count is,
 * and presses of 0 fill the count alone, so each cap refuses by itself. No span is
 * used twice, so none can stand in for another.
 */
const ADDED: Record<string, ReturnType<typeof withTotals>> = {
  credit_order: withTotals("credit_order", "person", "7d", "1d", [
    "60.0",
    "100.0",
    "4.0",
  ]),
  credit_order_shared: withTotals(
    "credit_order_shared",
    "everyone",
    "12h",
    "1h",
    ["50.0", "120.0", "5.0"],
  ),
};

type Values = Record<string, string>;
type Assigned = Record<string, string[]>;
type Person = RecordWriter & { role: string };
/** One change to a press that fits. */
type Differing = {
  target: Values;
  /** Values under which this press fits after all, for a condition on one's own. */
  fitsWith?: Assigned;
  code: string;
};
type RoleProbe = {
  assigned?: Assigned;
  /** What the press is on, beyond what every role's is. */
  target?: Values;
  /** Every condition on what it is on, by the words the table has for it. */
  differs?: Record<string, Differing>;
};
type ActionProbe = {
  /** The body of a press on this, without its fields. */
  on: (who: Person, target: Values) => Values | Promise<Values>;
  fields: Record<string, string | number>;
  /** For each number: the least it goes up by. */
  steps?: Record<string, number>;
  /** The answer to a number past the most. */
  past?: string;
  /** Which rows it is about depends on a metric, so more rules always apply. */
  hangsOnMetric?: true;
  roles: Record<string, RoleProbe>;
};

const NET_SALES = "total_net_sales_excl_vat";
const MARKETING_SPEND = "total_marketing_spend_excl_vat";
/** A number that no limit of a real policy reaches. */
const HUGE = 1_000_000_000;
/** The columns of each order, by its key: what the warehouse would answer. */
const warehouse = new Map<string, Values>();

/** A press on a row nobody has seen before. */
const onRow = (_who: Person, row: Values): Values => {
  const key = randomUUID();
  warehouse.set(key, row);
  return { entity_key: key, press_id: randomUUID() };
};
const DAY = { attach_metric: NET_SALES, attach_from: "2026-02-28" };
const nextYear = String(new Date().getUTCFullYear() + 1);
const MONTH = {
  attach_metric: NET_SALES,
  attach_from: `${nextYear}-03-01`,
  attach_to: `${nextYear}-03-31`,
  attach_grain: "month",
};
const refund: RoleProbe = {
  assigned: { markets: ["DK"] },
  target: { financial_status: "paid", shipping_country_code: "DK" },
  differs: {
    "financial status is paid": {
      target: { financial_status: "refunded" },
      code: "actions.refused",
    },
    "own markets": {
      target: { shipping_country_code: "SE" },
      fitsWith: { markets: ["SE"] },
      code: "actions.refused",
    },
  },
};

const credit: ActionProbe = {
  on: onRow,
  fields: { amount: 10 },
  steps: { amount: 0.01 },
  past: "actions.refused",
  roles: { support: {} },
};

const PROBES: Record<string, ActionProbe> = {
  add_annotation: {
    on: (_who, target) => ({ ...DAY, ...target }),
    fields: { text: "A sale began." },
    hangsOnMetric: true,
    roles: { admin: {}, sales_viewer: {} },
  },
  add_order_note: {
    on: onRow,
    fields: { note: "Call the customer." },
    roles: { admin: {}, sales_viewer: {} },
  },
  add_product_note: {
    on: onRow,
    fields: { note: "Order more." },
    roles: { admin: {}, sales_viewer: {} },
  },
  close_metric_follow_up: {
    on: async (who) => ({ record_id: await followUpFor(who) }),
    fields: { text: "A sale began." },
    hangsOnMetric: true,
    roles: { admin: {}, sales_viewer: {} },
  },
  credit_order: credit,
  credit_order_shared: credit,
  follow_up_order: {
    on: onRow,
    fields: { status: "open", note: "Ask the carrier." },
    roles: { admin: {}, sales_viewer: {} },
  },
  refund_order: {
    on: onRow,
    fields: { amount: 10 },
    steps: { amount: 0.01 },
    past: "actions.refused",
    roles: { support: refund, support_lead: refund },
  },
  save_reorder_decision: {
    on: onRow,
    fields: { units: 10, weeks_of_stock: 4 },
    steps: { units: 1, weeks_of_stock: 1 },
    past: "records.field_out_of_range",
    roles: { admin: {}, sales_viewer: {} },
  },
  set_budget: {
    on: (_who, target) => ({ ...MONTH, ...target }),
    fields: { value: "100.50" },
    steps: { value: 0.01 },
    hangsOnMetric: true,
    roles: {
      admin: {},
      finance_budget_owner: {
        differs: {
          "a metric of their team": {
            target: { attach_metric: MARKETING_SPEND },
            code: "forbidden",
          },
        },
      },
      marketing_budget_owner: {
        target: { attach_metric: MARKETING_SPEND },
        differs: {
          "a metric of their team": {
            target: { attach_metric: NET_SALES },
            code: "forbidden",
          },
        },
      },
    },
  },
};
const PAIRS = Object.entries(PROBES).flatMap(([action, { roles }]) =>
  Object.keys(roles).map((role) => [action, role] as const),
);
/** Every value that a role's probes are given, over all its actions. */
const assignedTo = (role: string): Assigned =>
  Object.assign(
    {},
    ...Object.values(PROBES).map(({ roles }) => roles[role]?.assigned),
  ) as Assigned;

let project: string;
let pages: PageCatalog;
let cerbos: PolicyCerbos;
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let store: RecordStore;
let service: ReturnType<typeof createActionService>;
let admin: ReturnType<typeof createAdminPeople>;
/** One person for each role of the sample, who holds it in the last reading only. */
const people = new Map<string, Person>();

/**
 * The sample with the refund copied in, as its README says, the test's own actions,
 * and what a build bakes.
 */
function sampleProject(): string {
  const root = join(mkdtempSync(join(tmpdir(), "mb-sample-rights-")), "shop");
  cpSync(SAMPLE, root, {
    recursive: true,
    filter: (path) => !BUILT.includes(basename(path)),
  });
  cpSync(REFUND, root, { recursive: true });
  // Its secret goes under the project's own, which the copy replaced.
  const secrets = [SAMPLE, REFUND].map((from) =>
    readFileSync(join(from, "secrets.yml"), "utf8"),
  );
  writeFileSync(join(root, "secrets.yml"), secrets.join("\n"));
  for (const [name, { action, policy }] of Object.entries(ADDED)) {
    writeFileSync(join(root, "actions", `${name}.yml`), action);
    writeFileSync(
      join(root, "access/policies/actions", `${name}.yaml`),
      policy,
    );
  }
  // The build's own readers, so the roles are the ones that the api is given.
  execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
from pathlib import Path
import json, sys
from metrics_book.dataset_catalog import catalog_json
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.domains import load_domains
from metrics_book.project.model_domains import model_domains_document
project = Path(sys.argv[1])
catalog = project / "catalog"
catalog.mkdir()
(catalog / "datasets.json").write_text(catalog_json(project))
(catalog / "pages.json").write_text(page_catalog_json(project))
flags = {name: each.restricted for name, each in load_domains(project).items()}
(catalog / "model_domains.json").write_text(
    json.dumps(model_domains_document({}, flags))
)
`,
      root,
    ],
    { cwd: CHECKOUT },
  );
  return root;
}

/** The governed read of one row: its key and the columns that were asked for. */
const queryDataset = (
  _reader: Principal,
  {
    aql,
    input,
  }: { aql: string; input: { filters: { values: readonly string[] }[] } },
) => {
  const columns = [...aql.matchAll(/(\w+): \w+\.(\w+)/gu)].map(
    ([, name = "", column = ""]) => ({ name, column }),
  );
  const key = input.filters[0]?.values[0] ?? "";
  const row = warehouse.get(key);
  return Promise.resolve({
    has_more: false,
    next_cursor: null,
    columns: columns.map(({ name }) => ({ name, semantic_type: "text" })),
    result: {
      fields: columns.map(({ name }) => name),
      records:
        row === undefined
          ? []
          : [
              columns.map(({ name, column }) =>
                name === "row_key" ? key : (row[column] ?? null),
              ),
            ],
    },
  });
};

/** An open follow-up of theirs, opened as an alert opens one. */
async function followUpFor({ id }: Person): Promise<string> {
  const [run, check] = [randomUUID(), randomUUID()];
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
    [run],
  );
  await owner.query(
    "insert into alert_check(id,run_id,datasets) values($1,$2,array['ecommerce_sales'])",
    [check, run],
  );
  const opened = await store.openAlertFollowUp(
    check,
    `sample_${run}`,
    DAY.attach_from,
    {},
    "metric_follow_up",
    NET_SALES,
    id,
  );
  if (opened === null) throw new Error("no follow-up was opened");
  return opened;
}

const probeOf = (action: string, role: string) => {
  const probe = PROBES[action];
  const held = probe?.roles[role];
  const who = people.get(role);
  if (probe === undefined || held === undefined || who === undefined)
    throw new Error(`no probe for ${action} as ${role}`);
  return { probe, held, who };
};
type Pressing = {
  roles?: readonly string[];
  assigned?: Assigned;
  target?: Values;
  fields?: Record<string, string | number>;
  /** A real press, and not a dry run. */
  real?: true;
  /** Somebody else with the role, in place of the role's person. */
  by?: Person;
};
/** One press by the role's person that fits, but for what is changed. */
async function press(
  action: string,
  role: string,
  { roles, assigned, target, fields, real, by }: Pressing = {},
): Promise<string> {
  const { probe, held, who: holder } = probeOf(action, role);
  const who = by ?? holder;
  const body = await probe.on(who, { ...held.target, ...target });
  const principal: Principal = {
    kind: "person",
    id: who.id,
    // A viewer reads what every action of the sample is about.
    roles: [...(roles ?? [role, "viewer"])],
    attributes: assigned ?? assignedTo(role),
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: who.session },
  };
  return service
    .run(
      principal,
      randomUUID(),
      action,
      { ...body, fields: { ...probe.fields, ...fields } },
      real !== true,
    )
    .then(
      () => "allowed",
      (error: unknown) => {
        if (error instanceof ServiceError) return error.code;
        throw error;
      },
    );
}

type Table = z.infer<typeof actionRightsTable>["actions"];
const asked: Principal = {
  kind: "person",
  id: "administrator",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const readTable = async (): Promise<Table> =>
  (await admin.actionRights(asked, randomUUID())).actions;

/** They hold these roles from now on. */
async function assign({ id }: RecordWriter, roles: string[], given: Assigned) {
  await owner.query(
    `insert into access_assignment(email,provider,roles,attributes,created_by,accepted_user_id,accepted_at)
     select email,provider,$2::text[],$3::jsonb,'test',id,now() from "user" where id=$1`,
    [id, roles, JSON.stringify(given)],
  );
}

const MORE = "More rules apply";
/** The parts of a column. The comma of a figure has no space behind it. */
const partsOf = (text: string) =>
  text
    .split(", ")
    .filter((part) => part.toLowerCase() !== MORE.toLowerCase())
    .map((part) => part.charAt(0).toLowerCase() + part.slice(1));
type Most = { figure: number; under: boolean; unit: string | undefined };
/** The figure of each number that one press may take, as the column says it. */
function mostOf(text: string, numbers: readonly string[]): Map<string, Most> {
  const found = new Map<string, Most>();
  if (text === "No limit") return found;
  for (const part of partsOf(text)) {
    // One press names one row, whatever it says of it.
    if (numbers.length === 0 && /^1 [a-z ]+$/u.test(part)) continue;
    const said =
      /^(?:(?!under )([a-z][a-z ]*) )?(under )?(\d[\d,]*(?:\.\d+)?)(?: (\S+))?$/u.exec(
        part,
      );
    const name =
      said?.[1]?.replaceAll(" ", "_") ??
      (numbers.length === 1 ? numbers[0] : undefined);
    if (said === null || name === undefined || !numbers.includes(name))
      throw new Error(`each_time says "${part}", which has no probe here`);
    found.set(name, {
      figure: Number(said[3]?.replaceAll(",", "")),
      under: said[2] !== undefined,
      unit: said[4],
    });
  }
  return found;
}

type InTotal = Table[number]["roles"][number]["in_total"][number];
type Capped = {
  /** The most that all presses together may reach. */
  most: number;
  under: boolean;
  /** The unit of a sum; null for how many presses. */
  unit: string | null;
  everyone: boolean;
  /** As Postgres reads it: "7 days". */
  span: string;
};
/** A running total as the column says it, and never as the action declares it. */
function cappedOf({ amount, span }: InTotal): Capped {
  const said = /^(under )?(\d[\d,]*(?:\.\d+)?) (\S+)( for everyone)?$/iu.exec(
    amount,
  );
  const window = /^(?:an?|in (\d+)) (hour|day)s?$/u.exec(span ?? "");
  const unit = said?.[3];
  if (unit === undefined || window === null)
    throw new Error(
      `in_total says "${amount}" and "${String(span)}", which has no probe here`,
    );
  return {
    most: Number(said?.[2]?.replaceAll(",", "")),
    under: said?.[1] !== undefined,
    unit: /^times?$/u.test(unit) ? null : unit,
    everyone: said?.[4] !== undefined,
    span: `${window[1] ?? "1"} ${window[2] ?? ""}`,
  };
}

/** Nothing counts in a total any more, and nobody has a send that waits. */
async function clearPresses() {
  await owner.query("delete from action_total");
  await owner.query("delete from action_send_grant");
  await owner.query("delete from action_send");
}

/**
 * Real presses up to exactly what the column says and one past it, by two people
 * who hold the role, and again as the span runs out.
 */
async function proveTotal(
  action: string,
  role: string,
  { most, under, unit, everyone, span }: Capped,
  /** The most that one press takes. */
  eachMost: number,
) {
  const [[field, step] = ["", 0], ...rest] = Object.entries(
    probeOf(action, role).probe.steps ?? {},
  );
  if (field === "" || rest.length > 0)
    throw new Error(`${action} needs one number for the probe of its total`);
  const second: Person = { ...(await addRecordWriter(owner)), role };
  const give = (amount: number, by?: Person) =>
    press(action, role, {
      fields: { [field]: amount },
      real: true,
      ...(by && { by }),
    });
  // A press of 0 adds to how many, and nothing to a sum.
  const past = unit === null ? 0 : step;
  const upTo: number[] = [];
  if (unit === null)
    upTo.push(...Array<number>(under ? most - 1 : most).fill(0));
  else
    for (let left = under ? most - step : most; left > 0; left -= eachMost)
      upTo.push(Math.min(left, eachMost));
  expect(upTo.length).toBeGreaterThan(1);
  const fill = async (by?: Person) => {
    for (const [nth, amount] of upTo.entries())
      expect(await give(amount, by), `press ${String(nth + 1)}`).toBe(
        "allowed",
      );
    expect(await give(past, by), "one past it").toBe("actions.refused");
  };
  const pressedAgo = (ago: string) =>
    owner.query(
      "update action_total set reserved_at=clock_timestamp()-$2::interval where action=$1",
      [action, ago],
    );

  await clearPresses();
  await fill();
  // It was this sum that refused, and not how many there were.
  if (unit !== null)
    expect(await press(action, role, { fields: { [field]: 0 } })).toBe(
      "allowed",
    );
  if (everyone)
    expect(await give(past, second), "somebody else").toBe("actions.refused");
  // Theirs is whole, whatever the first one used.
  else await fill(second);

  await pressedAgo(`${span} -1 minute`);
  expect(await give(past), `within ${span}`).toBe("actions.refused");
  await pressedAgo(`${span} 1 second`);
  expect(await give(past), `after ${span}`).toBe("allowed");
}

beforeAll(async () => {
  project = sampleProject();
  pages = loadPageCatalog(project);
  const catalog = loadDatasetCatalog(project);
  const policies = join(project, "access/policies");
  // Cerbos reads it as a user of its own.
  chmodSync(policies, 0o755);
  cerbos = startPolicyCerbos({ policies });
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  await deployRecordTypes(isolated.url("migrator"), pages.record_types);
  await seedTemplateGraph(owner, catalog.semanticSourceDigest ?? "", project);
  for (const role of new Set(PAIRS.map(([, name]) => name)))
    people.set(role, { ...(await addRecordWriter(owner)), role });

  const authorizer = createAuthorizer(cerbos.url);
  const audit = createAuditLog(auditPool, pool);
  store = createRecordStore(pool, authorizer, pages);
  service = createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer,
    audit,
    actions: pages.actions,
    connections: pages.connections,
    recordTypes: pages.record_types,
    records: store,
    limiter: noLimit,
    queries: {
      queryDataset,
      metricReading: () => Promise.resolve({ refusal: null }),
    } as unknown as Pick<QueryService, "queryDataset" | "metricReading">,
    catalog,
  });
  admin = createAdminPeople({
    authorizer,
    accessRoles: noAccessRoles,
    assistantRights: noAssistantRights,
    // Each read asks again, since people are given roles between the readings.
    actionRights: createActionRights({
      pool,
      authorizer,
      catalog,
      pages,
      keptMs: 0,
    }),
    metricOwners: undefined as never,
    pool,
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    logger,
    audit,
    act: createAdminActions({
      baseUrl: new URL("http://localhost:3000"),
      authorizer,
      audit,
    }),
  });
}, 180_000);
afterAll(async () => {
  cerbos.close();
  await Promise.all([pool.end(), owner.end(), auditPool.end()]);
  await isolated.close();
  rmSync(join(project, ".."), { recursive: true, force: true });
});

it("has probes for every action and role of the project, and for no other", () => {
  const files = [SAMPLE, REFUND].flatMap((from) =>
    readdirSync(join(from, "actions")).map((file) => basename(file, ".yml")),
  );
  expect(Object.keys(PROBES).sort()).toEqual(
    [...files, ...Object.keys(ADDED)].sort(),
  );
  const pairs = (all: (readonly [string, string])[]) =>
    all.map((pair) => pair.join(" as ")).sort();
  expect(pairs(PAIRS)).toEqual(
    pairs(
      pages.actions.flatMap(({ name, roles }) =>
        [roles].flat().map((role) => [name, role] as const),
      ),
    ),
  );
});

describe.each([
  {
    reading: "while nobody holds a role",
    held: false,
    arrange: () => Promise.resolve(),
  },
  {
    reading: "while somebody without the role was given the values",
    held: false,
    arrange: async () => {
      const every: Assigned = {};
      for (const role of people.keys()) Object.assign(every, assignedTo(role));
      await assign(await addRecordWriter(owner), ["viewer"], every);
    },
  },
  {
    reading: "while somebody holds each role",
    held: true,
    arrange: async () => {
      for (const [role, who] of people)
        await assign(who, [role, "viewer"], assignedTo(role));
    },
  },
])("$reading", ({ held: roleHeld, arrange }) => {
  let table: Table;
  const lineOf = (action: string, role: string) => {
    const found = table
      .find((each) => each.action === action)
      ?.roles.filter((line) => line.role === role);
    const [line] = found ?? [];
    if (line === undefined || found?.length !== 1)
      throw new Error(`not one line for ${action} as ${role}`);
    return line;
  };
  beforeAll(async () => {
    await arrange();
    table = await readTable();
  }, 120_000);

  it("has one line for each role of each action", () => {
    expect(
      table
        .flatMap(({ action, roles }) =>
          roles.map(({ role }) => `${action} as ${role}`),
        )
        .sort(),
    ).toEqual(PAIRS.map((pair) => pair.join(" as ")).sort());
  });

  describe.each(PAIRS)("%s as %s", (action, role) => {
    beforeEach(clearPresses);

    it("says who may", async () => {
      const line = lineOf(action, role);
      const { probe } = probeOf(action, role);
      expect(line).toMatchObject({ everyone: false, people: roleHeld ? 1 : 0 });
      expect(await press(action, role)).toBe("allowed");
      // Every other role of the project together is not enough.
      const others = [...people.keys()].filter(
        (each) => !Object.hasOwn(probe.roles, each),
      );
      expect(await press(action, role, { roles: [...others, "viewer"] })).toBe(
        "action_not_found",
      );
      // Whether the role alone reads the data, or no answer without a metric.
      expect(line.reads_data === null).toBe(probe.hangsOnMetric === true);
      if (line.reads_data !== null)
        expect(await press(action, role, { roles: [role] })).toBe(
          line.reads_data ? "allowed" : "action_not_found",
        );
    }, 60_000);

    it("says that more rules apply only where they do", () => {
      const { on, each_time, in_total, more_rules } = lineOf(action, role);
      const hangs = probeOf(action, role).probe.hangsOnMetric === true;
      // Exact wherever somebody holds the role, so a line that turned vague for
      // no reason fails here. Vague where nobody does, or where nobody can tell
      // which metric it will be.
      expect(more_rules).toBe(hangs || !roleHeld);
      const said = [on, each_time, ...in_total.map(({ amount }) => amount)];
      if (said.some((text) => /more rules apply/iu.test(text)))
        expect(more_rules).toBe(true);
    });

    it("says which rows", async () => {
      const { on, more_rules } = lineOf(action, role);
      const { held } = probeOf(action, role);
      const differs = held.differs ?? {};
      const every = ["Every row", "No limit"].includes(on);
      if (every) expect(Object.keys(differs)).toEqual([]);
      const said = every ? [] : partsOf(on);
      // A condition that this test does not know has to get its probe first.
      expect(Object.keys(differs)).toEqual(expect.arrayContaining(said));
      for (const [condition, { target, fitsWith, code }] of Object.entries(
        differs,
      )) {
        expect(await press(action, role, { target }), condition).toBe(code);
        if (fitsWith !== undefined)
          expect(
            await press(action, role, { target, assigned: fitsWith }),
            condition,
          ).toBe("allowed");
        // What the column leaves out, it must say that it leaves out.
        if (!said.includes(condition)) expect(more_rules, condition).toBe(true);
      }
      // Each press is on a row of its own, so this is any row that fits.
      expect(await press(action, role)).toBe("allowed");
    }, 60_000);

    it("says how much one press takes", async () => {
      const { each_time, more_rules } = lineOf(action, role);
      const { probe } = probeOf(action, role);
      const numbers =
        pages.actions
          .find(({ name }) => name === action)
          ?.fields.filter(({ type }) => type === "number") ?? [];
      expect(Object.keys(probe.steps ?? {}).sort()).toEqual(
        numbers.map(({ name }) => name).sort(),
      );
      const stated = mostOf(
        each_time,
        numbers.map(({ name }) => name),
      );
      for (const { name, unit } of numbers) {
        const most = stated.get(name);
        const taking = (value: number) =>
          press(action, role, { fields: { [name]: value } });
        if (most !== undefined) {
          const step = probe.steps?.[name] ?? 0;
          const { figure, under } = most;
          expect(most.unit, name).toBe(unit);
          expect(await taking(under ? figure - step : figure), name).toBe(
            "allowed",
          );
          expect(await taking(under ? figure : figure + step), name).toBe(
            probe.past,
          );
        } else if (!more_rules || each_time === "No limit")
          // Nothing is said of it, so nothing holds it.
          expect(await taking(HUGE), name).toBe("allowed");
      }
    }, 60_000);

    it("says how much in total", async () => {
      const { in_total, each_time, more_rules } = lineOf(action, role);
      const { probe } = probeOf(action, role);
      const totals = Object.values(
        pages.actions.find(({ name }) => name === action)?.totals ?? {},
      );
      if (totals.length > 0) {
        const unsaid = in_total.filter(({ span }) => span === null);
        const capped = in_total
          .filter(({ span }) => span !== null)
          .map(cappedOf);
        // Every total has its figure, unless the line says that it leaves some out.
        if (roleHeld || !more_rules) {
          expect(unsaid).toEqual([]);
          expect(capped).toHaveLength(totals.length);
        }
        for (const { amount } of unsaid) expect(amount).toBe(MORE);
        const [field = ""] = Object.keys(probe.steps ?? {});
        const each = mostOf(each_time, [field]).get(field);
        for (const total of capped) {
          if (each === undefined || each.under)
            throw new Error(`${action} needs a plain most of one press`);
          await proveTotal(action, role, total, each.figure);
        }
        return;
      }
      expect(in_total).toEqual([
        { amount: more_rules ? MORE : "No limit", span: null },
      ]);
      if (more_rules) return;
      // As much as one press takes, again and again, and each one counts.
      const stated = mostOf(each_time, Object.keys(probe.steps ?? {}));
      const fields = Object.fromEntries(
        Object.entries(probe.steps ?? {}).map(([name, step]) => {
          const most = stated.get(name);
          return [
            name,
            most === undefined ? HUGE : most.figure - (most.under ? step : 0),
          ];
        }),
      );
      for (const nth of [1, 2, 3])
        expect(
          await press(action, role, { fields, real: true }),
          `press ${String(nth)}`,
        ).toBe("allowed");
    }, 120_000);
  });
});
