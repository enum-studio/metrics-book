import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  addRecordWriter,
  budgetType,
  monthEnd,
  monthStart,
  RECORD_TYPES,
  type RecordWriter,
} from "../../test/records.js";
import { deployRecordTypes } from "./migrate.js";

// A budget is a period record. Postgres alone decides a period's bounds, that
// one live record holds a metric's period, that a closed period does not
// change, and that an owner-decided write carries what it was decided on
// (rule 3, rule 15). Every case calls record_apply as api_rw with no api in
// front, the way a bypassed or broken api would.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const admin = new pg.Pool({ connectionString: superuserUrl() });

const REFUSED = "MBR01";
// A split value may be masked for the writer: the refusal names the record
// holding the spelling, never the spelling itself.
const spellAs = (id: string) =>
  `Send the country value exactly as record ${id} spells it: read that record, then copy its narrow.country.`;
const INSUFFICIENT_PRIVILEGE = "42501";
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const SALES = `period_sales_${suffix}`;
const ORDERS = `period_orders_${suffix}`;
/** Holds the years and quarters that span the closed boundary, apart from the other cases. */
const SPANNED = `period_spanned_${suffix}`;
const ALIAS_PAIRS = [
  ["DK", "dk"],
  ["ＤＫ", "DK"],
  ["DK", "ＤＫ"],
  ["straße", "STRASSE"],
  ["ÆRØ", "ærø"],
  ["ΣΑΣ", "σας"],
  ["ﬀ", "ff"],
  ["①", "1"],
  ["Århus", "århus"],
  ["Ǆ", "ǆ"],
  ["İSTANBUL", "i\u0307stanbul"],
] as const;
const ALIAS_METRICS = ALIAS_PAIRS.map(
  (_, index) => `period_alias_${String(index)}_${suffix}`,
);
const NFC_METRIC = `period_nfc_${suffix}`;
const BUDGET = budgetType([
  { metric: SALES, dataset: "orders" },
  { metric: ORDERS, dataset: "orders" },
  { metric: SPANNED, dataset: "orders" },
  ...[...ALIAS_METRICS, NFC_METRIC].map((metric) => ({
    metric,
    dataset: "orders",
  })),
]);

BUDGET.split_by = { [SALES]: ["country", "channel"], [ORDERS]: ["country"] };
for (const metric of [...ALIAS_METRICS, NFC_METRIC])
  BUDGET.split_by[metric] = ["country"];

let writer: RecordWriter;

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, BUDGET]);
  writer = await addRecordWriter(owner);
});
afterAll(() => Promise.all([owner.end(), api.end(), admin.end()]));

type PgError = { code?: string; detail?: string; constraint?: string };
type Period = {
  metric?: string;
  grain: string | null;
  from: string;
  to: string;
};

/** The decision inputs the api sends for a write to an owner-edited type. */
const inputs = (metric: string) => ({
  owners_from: ["budget"],
  metric,
  metric_tags: ["budget:finance", "rollup:sum"],
  matched_roles: ["finance_budget_owner"],
});

function apply(
  client: pg.Pool | pg.PoolClient,
  operation: "create" | "edit" | "hide",
  target: { id?: string; period?: Period; narrow?: Record<string, unknown> },
  fields: Record<string, unknown> | null,
  decision: Record<string, unknown> | null,
  type = BUDGET.name,
): Promise<{ id: string; version: number }> {
  const { period } = target;
  return client
    .query<{ result: { id: string; version: number } }>(
      `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow',$4,$5,$6,$7,$8,$9) as result`,
      [
        writer.id,
        writer.session,
        randomUUID(),
        operation,
        type,
        target.id ?? null,
        period === undefined
          ? null
          : JSON.stringify({
              attach_metric: period.metric ?? SALES,
              attach_grain: period.grain,
              attach_from: period.from,
              attach_to: period.to,
              ...(target.narrow && { narrow: target.narrow }),
            }),
        fields === null ? null : JSON.stringify(fields),
        decision === null ? null : JSON.stringify(decision),
      ],
    )
    .then(({ rows }) => {
      const [row] = rows;
      if (row === undefined) throw new Error("record_apply returned nothing");
      return row.result;
    });
}

const create = (
  period: Period,
  client: pg.Pool | pg.PoolClient = api,
  narrow?: Record<string, unknown>,
) =>
  apply(
    client,
    "create",
    { period, ...(narrow && { narrow }) },
    { value: 1200.5 },
    inputs(period.metric ?? SALES),
  );

async function failure(work: Promise<unknown>): Promise<PgError> {
  const error: unknown = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (error === null) throw new Error("expected Postgres to refuse");
  return error as PgError;
}

/** The refusal's code, field and value, from the JSON DETAIL record_refuse raises. */
async function refusal(work: Promise<unknown>) {
  const error = await failure(work);
  expect(error.code).toBe(REFUSED);
  const { code, field, value } = JSON.parse(error.detail ?? "{}") as Record<
    string,
    unknown
  >;
  return { code, field, value };
}

/** A year well inside the open future, so no case meets the closed boundary. */
let year = new Date().getUTCFullYear() + 5;
const nextYear = () => String(++year);
const after = (y: string) => String(Number(y) + 1);

/**
 * The year and the quarter holding last month: each starts on a closed day,
 * and from February on each also ends on an open one.
 */
function spanningPeriods(): Period[] {
  const closed = monthStart(-1);
  const y = closed.slice(0, 4);
  const q = Math.floor((Number(closed.slice(5, 7)) - 1) / 3) * 3;
  const pad = (month: number) => String(month).padStart(2, "0");
  const quarterEnd = new Date(Date.UTC(Number(y), q + 3, 0))
    .toISOString()
    .slice(0, 10);
  return [
    { grain: "year", from: `${y}-01-01`, to: `${y}-12-31` },
    { grain: "quarter", from: `${y}-${pad(q + 1)}-01`, to: quarterEnd },
  ];
}

/** Writes a record as if it had been set before its period closed, past the triggers. */
async function writtenBefore(
  period: Period,
  narrow: Record<string, string> = {},
): Promise<string> {
  const id = randomUUID();
  const client = await admin.connect();
  try {
    await client.query("set session_replication_role = replica");
    await client.query(
      `insert into record(id,type,attach_metric,attach_from,attach_to,attach_grain,created_by,created_by_kind,narrow)
        values ($1,$2,$3,$4,$5,$6,$7,'person',$8)`,
      [
        id,
        BUDGET.name,
        period.metric ?? SALES,
        period.from,
        period.to,
        period.grain,
        writer.id,
        JSON.stringify(narrow),
      ],
    );
    await client.query(
      `insert into record_version(record_id,version,fields,author) values ($1,1,'{"value":10}',$2)`,
      [id, writer.id],
    );
  } finally {
    await client.query("reset session_replication_role");
    client.release();
  }
  return id;
}

describe("a period's bounds", () => {
  it("refuses a start off its grain's boundary", async () => {
    const y = nextYear();
    for (const [grain, from, to] of [
      ["month", `${y}-01-02`, `${y}-02-01`],
      ["quarter", `${y}-02-01`, `${y}-04-30`],
      ["year", `${y}-04-01`, `${after(y)}-03-31`],
    ] as const)
      expect(await refusal(create({ grain, from, to }))).toMatchObject({
        code: "records.target_invalid",
        field: "attach_from",
      });
  });

  it("refuses an end that is not the period's last day", async () => {
    const y = nextYear();
    for (const [grain, from, to] of [
      ["month", `${y}-01-01`, `${y}-01-30`],
      ["month", `${y}-01-01`, `${y}-02-01`],
      ["quarter", `${y}-01-01`, `${y}-04-30`],
      ["year", `${y}-01-01`, `${y}-12-30`],
    ] as const)
      expect(await refusal(create({ grain, from, to }))).toMatchObject({
        code: "records.target_invalid",
        field: "attach_to",
      });
    expect(
      await refusal(
        create({ grain: "month", from: "2096-02-01", to: "2096-02-28" }),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "attach_to" });
    await expect(
      create({ grain: "month", from: "2096-02-01", to: "2096-02-29" }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it("refuses a grain the type does not take, no grain, a dimension and a grain on a dated type", async () => {
    const y = nextYear();
    for (const grain of ["week", "day", "fortnight", null])
      expect(
        await refusal(create({ grain, from: `${y}-01-05`, to: `${y}-01-11` })),
      ).toMatchObject({
        code: "records.target_invalid",
        field: "attach_grain",
      });
    expect(
      await refusal(
        create({ grain: "month", from: `${y}-03-01`, to: `${y}-03-31` }, api, {
          "orders.country": "DK",
        }),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "narrow" });
    expect(
      await refusal(
        apply(
          api,
          "create",
          {
            period: {
              grain: "month",
              from: `${y}-03-01`,
              to: `${y}-03-31`,
              metric: "net_sales",
            },
          },
          { text: "launch" },
          null,
          "annotation",
        ),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "attach_grain" });
  });
});

describe("one live record per metric and period", () => {
  it("refuses a second record for the same period until the first is hidden", async () => {
    const y = nextYear();
    const march = { grain: "month", from: `${y}-03-01`, to: `${y}-03-31` };
    const first = await create(march);
    expect(await refusal(create(march))).toEqual({
      code: "records.period_taken",
      field: "attach_from",
      value: first.id,
    });
    await expect(create({ ...march, metric: ORDERS })).resolves.toMatchObject({
      version: 1,
    });
    await apply(api, "hide", { id: first.id }, null, inputs(SALES));
    await expect(create(march)).resolves.toMatchObject({ version: 1 });
  });

  it("refuses a period that overlaps another grain's, either way round", async () => {
    const y = nextYear();
    const may = await create({
      grain: "month",
      from: `${y}-05-01`,
      to: `${y}-05-31`,
    });
    for (const period of [
      { grain: "quarter", from: `${y}-04-01`, to: `${y}-06-30` },
      { grain: "year", from: `${y}-01-01`, to: `${y}-12-31` },
    ])
      expect(await refusal(create(period))).toEqual({
        code: "records.period_overlaps",
        field: "attach_from",
        value: may.id,
      });
    const q4 = await create({
      grain: "quarter",
      from: `${y}-10-01`,
      to: `${y}-12-31`,
    });
    expect(
      await refusal(
        create({ grain: "month", from: `${y}-11-01`, to: `${y}-11-30` }),
      ),
    ).toEqual({
      code: "records.period_overlaps",
      field: "attach_from",
      value: q4.id,
    });
    await expect(
      create({ grain: "quarter", from: `${y}-07-01`, to: `${y}-09-30` }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it("lets one of two concurrent writers take a period, and refuses the other", async () => {
    const y = nextYear();
    const june = { grain: "month", from: `${y}-06-01`, to: `${y}-06-30` };
    const [one, two] = await Promise.all([api.connect(), api.connect()]);
    try {
      await one.query("begin");
      await two.query("begin");
      const first = await create(june, one);
      const second = failure(create(june, two));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await one.query("commit");
      const error = await second;
      expect(error.code).toBe(REFUSED);
      expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
        code: "records.period_taken",
        value: first.id,
      });
    } finally {
      await two.query("rollback");
      one.release();
      two.release();
    }
  });
});

describe("a closed period", () => {
  it("refuses a create that starts before the current month, with the boundary as the value", async () => {
    const boundary = monthStart(0);
    expect(
      await refusal(
        create({ grain: "month", from: monthStart(-1), to: monthEnd(-1) }),
      ),
    ).toEqual({
      code: "records.period_closed",
      field: "attach_from",
      value: boundary,
    });
    expect(
      await refusal(
        create({ grain: "year", from: "2020-01-01", to: "2020-12-31" }),
      ),
    ).toEqual({
      code: "records.period_closed",
      field: "attach_from",
      value: boundary,
    });
  });

  it("refuses a year or a quarter that holds a closed month, though it ends in an open one (rule 15)", async () => {
    const boundary = monthStart(0);
    for (const period of spanningPeriods())
      expect(await refusal(create({ ...period, metric: SPANNED }))).toEqual({
        code: "records.period_closed",
        field: "attach_from",
        value: boundary,
      });
  });

  it("refuses an edit and a hide of a year or a quarter once its first month has closed", async () => {
    const boundary = monthStart(0);
    for (const period of spanningPeriods()) {
      const id = await writtenBefore({ ...period, metric: SPANNED });
      for (const [operation, fields] of [
        ["edit", { value: 11 }],
        ["hide", null],
      ] as const)
        expect(
          await refusal(apply(api, operation, { id }, fields, inputs(SPANNED))),
        ).toEqual({
          code: "records.period_closed",
          field: "attach_from",
          value: boundary,
        });
    }
  });

  it("takes the current month, which is still open", async () => {
    const current = await create({
      grain: "month",
      from: monthStart(0),
      to: monthEnd(0),
      metric: ORDERS,
    });
    await expect(
      apply(api, "edit", { id: current.id }, { value: 99 }, inputs(ORDERS)),
    ).resolves.toEqual({ id: current.id, version: 2 });
  });

  it("refuses an edit and a hide of a record whose period has closed since it was written", async () => {
    // A period closes as time passes: write the record as if it had been set
    // last year, past the triggers, then change it the way the api would.
    const id = await writtenBefore({
      grain: "month",
      from: "2020-01-01",
      to: "2020-01-31",
    });
    const boundary = monthStart(0);
    for (const [operation, fields] of [
      ["edit", { value: 11 }],
      ["hide", null],
    ] as const)
      expect(
        await refusal(apply(api, operation, { id }, fields, inputs(SALES))),
      ).toEqual({
        code: "records.period_closed",
        field: "attach_from",
        value: boundary,
      });
  });
});

describe("a period write's transaction", () => {
  it("is refused under REPEATABLE READ, whose snapshot can hide a period a concurrent writer committed", async () => {
    const y = nextYear();
    const client = await api.connect();
    try {
      await client.query("begin isolation level repeatable read");
      expect(
        await failure(
          create(
            { grain: "month", from: `${y}-03-01`, to: `${y}-03-31` },
            client,
          ),
        ),
      ).toMatchObject({ code: "25000", constraint: "record_period_isolation" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("is refused under SERIALIZABLE, which does not fail an overlapping pair against an autocommit writer", async () => {
    const y = nextYear();
    const client = await api.connect();
    try {
      await client.query("begin isolation level serializable");
      expect(
        await failure(
          create(
            { grain: "month", from: `${y}-03-01`, to: `${y}-03-31` },
            client,
          ),
        ),
      ).toMatchObject({ code: "25000", constraint: "record_period_isolation" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});

describe("an owner-decided write", () => {
  it("is refused without decision inputs, or with inputs for another metric", async () => {
    const y = nextYear();
    const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
    const target = { period };
    for (const decision of [
      null,
      { ...inputs(SALES), metric: ORDERS },
      { ...inputs(SALES), metric_tags: "budget:finance" },
      { owners_from: ["budget"], metric: SALES, metric_tags: [] },
      // An allow that names no owner or admin role, as an older project's
      // writers rule gives, or names a role the principal does not hold.
      { ...inputs(SALES), matched_roles: [] },
      { ...inputs(SALES), matched_roles: ["marketing_budget_owner"] },
      { ...inputs(SALES), matched_roles: [7] },
    ])
      expect(
        await failure(apply(api, "create", target, { value: 1 }, decision)),
      ).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_owner_decision",
      });
    const written = await apply(
      api,
      "create",
      target,
      { value: 1 },
      inputs(SALES),
    );
    expect(
      await failure(apply(api, "edit", { id: written.id }, { value: 2 }, null)),
    ).toMatchObject({ constraint: "record_owner_decision" });
    expect(
      await failure(
        apply(api, "edit", { id: written.id }, { value: 2 }, inputs(ORDERS)),
      ),
    ).toMatchObject({ constraint: "record_owner_decision" });
  });

  it("keeps the decision inputs and the grain in the write's audit row", async () => {
    const y = nextYear();
    const request = randomUUID();
    const { rows } = await api.query<{ result: { id: string } }>(
      `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6) as result`,
      [
        writer.id,
        writer.session,
        request,
        JSON.stringify({
          attach_metric: SALES,
          attach_grain: "quarter",
          attach_from: `${y}-01-01`,
          attach_to: `${y}-03-31`,
        }),
        JSON.stringify({ value: 300 }),
        JSON.stringify(inputs(SALES)),
      ],
    );
    const id = rows[0]?.result.id;
    const audit = await owner.query<{
      resource_id: string;
      after: Record<string, unknown>;
    }>("select resource_id, after from audit_event where request_id=$1", [
      request,
    ]);
    expect(audit.rows).toEqual([
      {
        resource_id: id,
        after: expect.objectContaining({
          attach_metric: SALES,
          attach_grain: "quarter",
          attach_from: `${y}-01-01`,
          attach_to: `${y}-03-31`,
          authorization: inputs(SALES),
        }) as unknown,
      },
    ]);
  });
});

describe("one budget level per metric and period", () => {
  const period = () => {
    const y = nextYear();
    return { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
  };

  it.each([
    { undeclared: "DK" },
    { country: "DK", channel: "web" },
    { country: 7 },
    { country: "" },
    { country: "x".repeat(201) },
  ])("refuses an invalid split directly through SQL: %j", async (narrow) => {
    expect(await refusal(create(period(), api, narrow))).toMatchObject({
      code: "records.target_invalid",
      field: "narrow",
    });
  });

  it.each([true, false])(
    "refuses a total beside a split in either order: %s",
    async (splitFirst) => {
      const month = period();
      const first = await create(
        month,
        api,
        splitFirst ? { country: "DK" } : {},
      );
      expect(
        await refusal(create(month, api, splitFirst ? {} : { country: "DK" })),
      ).toEqual({
        code: "records.split_and_total",
        field: "narrow",
        value: first.id,
      });
    },
  );

  it("refuses two dimensions for overlapping periods", async () => {
    const month = period();
    const first = await create(month, api, { country: "DK" });
    expect(await refusal(create(month, api, { channel: "web" }))).toEqual({
      code: "records.split_conflict",
      field: "narrow",
      value: first.id,
    });
  });

  it("allows aligned different values, checks every holder, and refuses each duplicate", async () => {
    const month = period();
    const first = await create(month, api, { country: "DK" });
    const second = await create(month, api, { country: "SE" });
    expect(first.id).not.toBe(second.id);
    for (const [value, id] of [
      ["DK", first.id],
      ["SE", second.id],
    ])
      expect(await refusal(create(month, api, { country: value }))).toEqual({
        code: "records.period_taken",
        field: "attach_from",
        value: id,
      });
  });

  it.each([true, false])(
    "refuses unaligned quarters and months of different values: %s",
    async (quarterFirst) => {
      const month = period();
      const quarter = {
        ...month,
        grain: "quarter",
        to: `${month.from.slice(0, 4)}-03-31`,
      };
      const first = await create(quarterFirst ? quarter : month, api, {
        country: "DK",
      });
      expect(
        await refusal(
          create(quarterFirst ? month : quarter, api, { country: "SE" }),
        ),
      ).toEqual({
        code: "records.period_overlaps",
        field: "attach_from",
        value: first.id,
      });
    },
  );

  it("audits a split write and keeps its target immutable on edit", async () => {
    const month = period();
    const first = await create(month, api, { country: "DK" });
    await apply(
      api,
      "edit",
      { id: first.id, period: month, narrow: { channel: "web" } },
      { value: 99 },
      inputs(SALES),
    );
    const { rows } = await owner.query<{
      narrow: unknown;
      after: { narrow: unknown };
    }>(
      `select r.narrow,a.after from record r join audit_event a on a.resource_id=r.id::text
        where r.id=$1 and a.action='record_edit'`,
      [first.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.narrow).toEqual({ country: "DK" });
    expect(rows[0]?.after).toMatchObject({ narrow: { country: "DK" } });
    expect(await refusal(create(month, api, { country: "DK" }))).toMatchObject({
      code: "records.period_taken",
    });
  });

  it("serializes writers choosing competing levels", async () => {
    const month = period();
    const one = await api.connect();
    const two = await api.connect();
    try {
      await one.query("begin");
      await two.query("begin");
      const first = await create(month, one, { country: "DK" });
      const second = failure(create(month, two, { channel: "web" }));
      await one.query("commit");
      const error = await second;
      expect(error.code).toBe(REFUSED);
      expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
        code: "records.split_conflict",
        value: first.id,
      });
    } finally {
      await one.query("rollback");
      await two.query("rollback");
      one.release();
      two.release();
    }
  });
});

it("applies the closed-period lock to a split create, edit and hide", async () => {
  const period = {
    grain: "month",
    from: monthStart(-1),
    to: monthEnd(-1),
    metric: ORDERS,
  };
  expect(await refusal(create(period, api, { country: "DK" }))).toMatchObject({
    code: "records.period_closed",
    field: "attach_from",
    value: monthStart(0),
  });
  const id = await writtenBefore(period, { country: "DK" });
  for (const operation of ["edit", "hide"] as const)
    expect(
      await refusal(
        apply(api, operation, { id }, { value: 11 }, inputs(ORDERS)),
      ),
    ).toMatchObject({
      code: "records.period_closed",
      field: "attach_from",
      value: monthStart(0),
    });
});

it.each(["repeatable read", "serializable"])(
  "refuses split writes under %s",
  async (isolation) => {
    const y = nextYear();
    const client = await api.connect();
    try {
      if (isolation === "serializable")
        await client.query("begin isolation level serializable");
      else await client.query("begin isolation level repeatable read");
      expect(
        await failure(
          create(
            { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` },
            client,
            { country: "DK" },
          ),
        ),
      ).toMatchObject({
        code: "25000",
        constraint: "record_period_isolation",
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  },
);

it.each([
  " DK",
  "DK ",
  "\tDK",
  "DK\n",
  "x\u0001y",
  "x\u007fy",
  "x\u0085y",
  "\u00a0DK",
  "DK\u2007",
  "   ",
])(
  "refuses whitespace padding and controls in split values through SQL: %j",
  async (value) => {
    const y = nextYear();
    const error = await failure(
      create({ grain: "month", from: `${y}-01-01`, to: `${y}-01-31` }, api, {
        country: value,
      }),
    );
    expect(error.code).toBe(REFUSED);
    const detail: unknown = JSON.parse(error.detail ?? "{}");
    expect(detail).toMatchObject({
      code: "records.target_invalid",
      field: "narrow",
    });
    expect(detail).toHaveProperty(
      "rule",
      expect.stringContaining(
        "no leading or trailing whitespace or control characters",
      ),
    );
  },
);

it.each([
  ["DK", "dk"],
  ["dk", "DK"],
])(
  "refuses a case alias of a live overlapping value: %s then %s",
  async (base, aliasBase) => {
    const y = nextYear();
    // Hide releases this spelling only when no other live period holds it.
    const existing = `${base}_${y}`;
    const alias = `${aliasBase}_${y}`;
    const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
    const first = await create(period, api, { country: existing });
    for (const candidate of [
      period,
      { ...period, grain: "quarter", to: `${y}-03-31` },
    ]) {
      const error = await failure(create(candidate, api, { country: alias }));
      expect(error.code).toBe(REFUSED);
      expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
        code: "records.split_value_case",
        field: "narrow",
        value: first.id,
        suggestion: spellAs(first.id),
      });
    }
    await apply(api, "hide", { id: first.id }, null, inputs(SALES));
    await expect(
      create(period, api, { country: alias }),
    ).resolves.toMatchObject({ version: 1 });
  },
);

it("refuses changing the date kind with live records, but permits it after hiding them", async () => {
  const y = nextYear();
  const live = await create(
    { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` },
    api,
    { country: "DK" },
  );
  const changed = {
    name: BUDGET.name,
    fields: BUDGET.fields,
    edit: BUDGET.edit,
    owners_from: BUDGET.owners_from,
    publish: BUDGET.publish,
    attach: {
      metrics: [{ metric: SALES, dataset: "orders" }],
      date: "point" as const,
      narrow_by: [],
    },
  };
  await expect(
    deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, changed]),
  ).rejects.toMatchObject({
    code: "records.declaration_narrowed",
    field: "attach.date",
    type: BUDGET.name,
  });
  await apply(api, "hide", { id: live.id }, null, inputs(SALES));
  // Other cases hold live budget records, so use a private type for the hide-and-change proof.
  const privateType = { ...BUDGET, name: `changing_${suffix}` };
  await deployRecordTypes(roleUrl("migrator"), [
    ...RECORD_TYPES,
    BUDGET,
    privateType,
  ]);
  const record = await apply(
    api,
    "create",
    { period: { grain: "month", from: `${y}-03-01`, to: `${y}-03-31` } },
    { value: 1 },
    inputs(SALES),
    privateType.name,
  );
  await apply(
    api,
    "hide",
    { id: record.id },
    null,
    inputs(SALES),
    privateType.name,
  );
  await expect(
    deployRecordTypes(roleUrl("migrator"), [
      ...RECORD_TYPES,
      BUDGET,
      { ...changed, name: privateType.name },
    ]),
  ).resolves.toBeUndefined();
});

it("refuses rollback past splits while a live split exists", async () => {
  const y = nextYear();
  await create({ grain: "month", from: `${y}-01-01`, to: `${y}-01-31` }, api, {
    country: "DK",
  });
  const client = await owner.connect();
  try {
    await client.query("begin");
    const sql = await readFile(
      "drizzle/down/0107_record_budget_splits.sql",
      "utf8",
    );
    await expect(client.query(sql)).rejects.toMatchObject({
      code: "55000",
      constraint: "record_budget_splits_down",
    });
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("refuses redeclaring a live point record as a period", async () => {
  const y = nextYear();
  const name = `point_${suffix}`;
  const original = {
    name,
    fields: BUDGET.fields,
    edit: "role" as const,
    attach: {
      metrics: [{ metric: SALES, dataset: "orders" }],
      date: "point" as const,
      narrow_by: ["country", "channel"],
    },
    publish: true,
  };
  await deployRecordTypes(roleUrl("migrator"), [
    ...RECORD_TYPES,
    BUDGET,
    original,
  ]);
  await api.query(
    `select public.record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create',$4,null,$5,$6,null)`,
    [
      writer.id,
      writer.session,
      randomUUID(),
      name,
      JSON.stringify({
        attach_metric: SALES,
        attach_from: `${y}-05-10`,
        narrow: { country: "DK", channel: "web" },
      }),
      JSON.stringify({ value: 10 }),
    ],
  );
  await expect(
    deployRecordTypes(roleUrl("migrator"), [
      ...RECORD_TYPES,
      BUDGET,
      {
        ...original,
        attach: {
          metrics: [{ metric: SALES, dataset: "orders" }],
          date: "period",
          grains: ["month"],
        },
        split_by: { [SALES]: ["country"] },
      },
    ]),
  ).rejects.toMatchObject({
    code: "records.declaration_narrowed",
    field: "attach.date",
    type: name,
  });
  const { rows } = await owner.query<{ date: string }>(
    "select attach->>'date' as date from public.record_type where name=$1",
    [name],
  );
  expect(rows[0]?.date).toBe("point");
});

// These are refused anywhere, including when a pasted value is only invisible
// characters. Keep every code point, rather than only the ends of each range.
const FORMAT_POINTS = [
  0x00ad,
  0x034f,
  0x061c,
  ...Array.from({ length: 0x1160 - 0x115f + 1 }, (_, index) => 0x115f + index),
  ...Array.from({ length: 0x17b5 - 0x17b4 + 1 }, (_, index) => 0x17b4 + index),
  ...Array.from({ length: 0x180f - 0x180b + 1 }, (_, index) => 0x180b + index),
  ...Array.from({ length: 0x200f - 0x200b + 1 }, (_, index) => 0x200b + index),
  ...Array.from({ length: 0x202e - 0x202a + 1 }, (_, index) => 0x202a + index),
  ...Array.from({ length: 0x206f - 0x2060 + 1 }, (_, index) => 0x2060 + index),
  0x3164,
  ...Array.from({ length: 0xfe0f - 0xfe00 + 1 }, (_, index) => 0xfe00 + index),
  0xfeff,
  0xffa0,
  ...Array.from({ length: 0xfffb - 0xfff9 + 1 }, (_, index) => 0xfff9 + index),
  ...Array.from(
    { length: 0xe007f - 0xe0000 + 1 },
    (_, index) => 0xe0000 + index,
  ),
];

it.each(
  FORMAT_POINTS.map(
    (point) => [point.toString(16), String.fromCodePoint(point)] as const,
  ),
)(
  "refuses invisible format/filler/variation character U+%s through SQL",
  async (_label, character) => {
    const y = nextYear();
    const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
    for (const value of [
      character,
      `${character}DK`,
      `D${character}K`,
      `DK${character}`,
    ]) {
      const error = await failure(create(period, api, { country: value }));
      expect(error.code).toBe(REFUSED);
      const detail: unknown = JSON.parse(error.detail ?? "{}");
      expect(detail).toMatchObject({
        code: "records.target_invalid",
        field: "narrow",
      });
      expect(detail).toHaveProperty(
        "rule",
        expect.stringContaining(
          "without format characters, fillers or variation selectors",
        ),
      );
    }
  },
);

// Refused by general category, not by a list: variation selectors 17 to 256,
// braille blank, private use and an ideographic space anywhere in the value.
it.each(
  [0xe0100, 0xe01ef, 0x2800, 0xe000, 0xf0000, 0x3000, 0x00a0, 0x2007].map(
    (point) => [point.toString(16), String.fromCodePoint(point)] as const,
  ),
)(
  "refuses category-invisible character U+%s anywhere through SQL",
  async (_label, character) => {
    const y = nextYear();
    const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
    for (const value of [
      character,
      `${character}DK`,
      `D${character}K`,
      `DK${character}`,
    ]) {
      const error = await failure(create(period, api, { country: value }));
      expect(error.code).toBe(REFUSED);
      const detail: unknown = JSON.parse(error.detail ?? "{}");
      expect(detail).toMatchObject({
        code: "records.target_invalid",
        field: "narrow",
        value: { country: value },
      });
      expect(detail).toHaveProperty(
        "rule",
        expect.stringContaining("spaces other than U+0020"),
      );
    }
  },
);

it("refuses a combining mark with nothing to combine with, and keeps one after a base", async () => {
  const y = nextYear();
  const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
  for (const value of ["́", "́DK", "⃗", "\u{1e94a}Q"]) {
    const error = await failure(create(period, api, { country: value }));
    expect(error.code).toBe(REFUSED);
    expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
      code: "records.target_invalid",
      field: "narrow",
      rule: expect.stringContaining("a leading combining mark") as unknown,
    });
  }
  // No precomposed Q with an acute exists, so this is NFC and allowed.
  await expect(
    create(period, api, { country: `Q́ ${suffix}` }),
  ).resolves.toMatchObject({ version: 1 });
  await expect(
    create(period, api, { country: `New York ${suffix}` }),
  ).resolves.toMatchObject({ version: 1 });
});

// Reserved default-ignorable code points render as nothing, so each of these
// would sit beside a real "DK" as a second split that looks the same.
it.each([
  ["DK+U+E0080", "DK\u{e0080}"],
  ["DK+U+FFF0", "DK\u{fff0}"],
  ["U+E01F0+DK", "\u{e01f0}DK"],
])(
  "refuses %s, an unassigned code point, through SQL",
  async (_label, value) => {
    const y = nextYear();
    const period = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
    const error = await failure(create(period, api, { country: value }));
    expect(error.code).toBe(REFUSED);
    expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
      code: "records.target_invalid",
      field: "narrow",
      value: { country: value },
      rule: expect.stringContaining("unassigned code points") as unknown,
    });
  },
);

it("refuses exactly the Unicode categories it names, in the Unicode version Postgres ships", async () => {
  const sql = await readFile("drizzle/0107_record_budget_splits.sql", "utf8");
  // The two classes as the migration writes them, with U& escapes resolved.
  const unescape = (text: string) =>
    text.replace(/\\\+([0-9A-F]{6})|\\([0-9A-F]{4})/gu, (_match, long, short) =>
      String.fromCodePoint(parseInt(String(long ?? short), 16)),
    );
  const anywhere = /~ U&'(\[\\00A0[^']*\])'/u.exec(sql)?.[1];
  const leading = /~ \(\s*U&'\^\['((?:\s*\|\|U&'[^']*')+)\s*\|\|'\]'\)/u.exec(
    sql,
  )?.[1];
  if (anywhere === undefined || leading === undefined)
    throw new Error("0102 no longer holds the two category classes");
  const leadingClass = `^[${[...leading.matchAll(/U&'([^']*)'/gu)]
    .map((part) => unescape(part[1] ?? ""))
    .join("")}]`;
  const listed = new Set([
    0x00ad,
    0x034f,
    0x061c,
    0x115f,
    0x1160,
    0x17b4,
    0x17b5,
    0x2800,
    0x3164,
    0xfeff,
    0xffa0,
    ...[
      0x180b, 0x200b, 0x202a, 0x2060, 0xfe00, 0xfff9, 0xe0000, 0xe0100,
    ].flatMap((start, index) => {
      const end =
        [0x180f, 0x200f, 0x202e, 0x206f, 0xfe0f, 0xfffb, 0xe007f, 0xe01ef][
          index
        ] ?? start;
      return Array.from({ length: end - start + 1 }, (_, at) => start + at);
    }),
  ]);
  const invisible = /^[\p{gc=Cf}\p{gc=Co}\p{gc=Zs}]$/u;
  const ranges = (test: (point: number) => boolean) => {
    const found: string[] = [];
    let start: number | null = null;
    for (let point = 0; point <= 0x110000; point += 1) {
      const inside =
        point <= 0x10ffff &&
        !(point >= 0xd800 && point <= 0xdfff) &&
        test(point);
      if (inside && start === null) start = point;
      if (!inside && start !== null) {
        found.push(`[${String(start)},${String(point)})`);
        start = null;
      }
    }
    return `{${found.join(",")}}`;
  };
  const expectedAnywhere = ranges(
    (point) =>
      point !== 0x20 &&
      (listed.has(point) || invisible.test(String.fromCodePoint(point))),
  );
  const expectedLeading = ranges((point) =>
    /^\p{gc=Mn}$/u.test(String.fromCodePoint(point)),
  );
  const { rows } = await api.query<{
    version: string;
    mismatches: { point: number; anywhere: boolean; leading: boolean }[];
  }>(
    `select pg_catalog.unicode_version() as version, coalesce((
       select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('point',p,'anywhere',anywhere_hit,'leading',leading_hit))
       from (select p,
           pg_catalog.chr(p) collate pg_catalog.pg_unicode_fast ~ $1 as anywhere_hit,
           pg_catalog.chr(p) collate pg_catalog.pg_unicode_fast ~ $2 as leading_hit
         from pg_catalog.generate_series(1,1114111) p
         where p not between 55296 and 57343
           and pg_catalog.unicode_assigned(pg_catalog.chr(p))) c
       where anywhere_hit <> ($3::int4multirange @> p) or leading_hit <> ($4::int4multirange @> p)
       limit 20),'[]'::jsonb) as mismatches`,
    [unescape(anywhere), leadingClass, expectedAnywhere, expectedLeading],
  );
  // A Postgres with another Unicode version needs the ranges regenerated.
  expect(rows[0]?.version).toBe("16.0");
  expect(rows[0]?.mismatches).toEqual([]);
});

it("refuses decomposed Århus beside its composed spelling through SQL", async () => {
  const y = nextYear();
  const period = {
    metric: NFC_METRIC,
    grain: "month",
    from: `${y}-01-01`,
    to: `${y}-01-31`,
  };
  await expect(
    create(period, api, { country: "Århus" }),
  ).resolves.toMatchObject({ version: 1 });
  const error = await failure(create(period, api, { country: "A\u030arhus" }));
  expect(error.code).toBe(REFUSED);
  const detail: unknown = JSON.parse(error.detail ?? "{}");
  expect(detail).toMatchObject({
    code: "records.target_invalid",
    field: "narrow",
  });
  expect(detail).toHaveProperty("rule", expect.stringContaining("in NFC"));
});

it.each(
  ALIAS_PAIRS.map(
    ([existing, alias], index) =>
      [existing, alias, ALIAS_METRICS[index]] as const,
  ),
)(
  "refuses NFKC casefold aliases across periods through SQL: %s then %s",
  async (existing, alias, metric) => {
    if (metric === undefined) throw new Error("missing alias metric");
    const y = nextYear();
    const january = {
      metric,
      grain: "month",
      from: `${y}-01-01`,
      to: `${y}-01-31`,
    };
    const february = {
      ...january,
      from: `${y}-02-01`,
      to: new Date(Date.UTC(Number(y), 2, 0)).toISOString().slice(0, 10),
    };
    const written = await create(january, api, { country: existing });
    for (const candidate of [january, february]) {
      const error = await failure(create(candidate, api, { country: alias }));
      expect(error.code).toBe(REFUSED);
      expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
        code: "records.split_value_case",
        field: "narrow",
        value: written.id,
        suggestion: spellAs(written.id),
      });
    }
    const second = await create(february, api, { country: existing });
    expect(second.version).toBe(1);
    await apply(api, "hide", { id: written.id }, null, inputs(metric));
    // February still holds the spelling even after January is hidden.
    expect(
      await refusal(create(january, api, { country: alias })),
    ).toMatchObject({ code: "records.split_value_case" });
    await apply(api, "hide", { id: second.id }, null, inputs(metric));
    await expect(
      create(january, api, { country: alias }),
    ).resolves.toMatchObject({ version: 1 });
  },
);

it("uses Postgres 18's builtin Unicode folding even for C-collated input", async () => {
  const { rows } = await api.query<{
    version: number;
    encoding: string;
    folded: string;
    libc: string;
  }>(
    `select pg_catalog.current_setting('server_version_num')::integer as version,
      pg_catalog.current_setting('server_encoding') as encoding,
      pg_catalog.casefold(pg_catalog.normalize($1::text collate pg_catalog."C",'NFKC') collate pg_catalog.pg_unicode_fast) as folded,
      pg_catalog.lower($1::text collate pg_catalog."C") as libc`,
    ["ÆRØ Straße"],
  );
  expect(rows[0]?.version).toBeGreaterThanOrEqual(180000);
  expect(rows[0]?.version).toBeLessThan(190000);
  expect(rows[0]?.encoding).toBe("UTF8");
  expect(rows[0]?.folded).toBe("ærø strasse");
  expect(rows[0]?.libc).toBe("ÆrØ straße");
});

it("serializes competing spellings in disjoint periods", async () => {
  const y = nextYear();
  const january = { grain: "month", from: `${y}-01-01`, to: `${y}-01-31` };
  const february = {
    ...january,
    from: `${y}-02-01`,
    to: new Date(Date.UTC(Number(y), 2, 0)).toISOString().slice(0, 10),
  };
  const existing = `Race_${y}`;
  const alias = `race_${y}`;
  const one = await api.connect();
  const two = await api.connect();
  try {
    await one.query("begin");
    await two.query("begin");
    const first = await create(january, one, { country: existing });
    const second = failure(create(february, two, { country: alias }));
    await one.query("commit");
    const error = await second;
    expect(error.code).toBe(REFUSED);
    expect(JSON.parse(error.detail ?? "{}")).toMatchObject({
      code: "records.split_value_case",
      value: first.id,
      suggestion: spellAs(first.id),
    });
  } finally {
    await one.query("rollback");
    await two.query("rollback");
    one.release();
    two.release();
  }
});
