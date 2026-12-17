import { randomBytes, randomUUID } from "node:crypto";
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

// Backfill sets a target for a period that has already closed, once. Postgres
// alone decides it (rule 3): only record_apply_unchecked turns it on, for a
// person, on an owner-edited period type, from the decision inputs the api
// sends after Cerbos allowed the backfill action. A closed period that holds
// a target never changes (rule 15). Every case calls record_apply as api_rw
// with no api in front, the way a bypassed or broken api would.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const admin = new pg.Pool({ connectionString: superuserUrl() });

const REFUSED = "MBR01";
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const metricOf = (name: string) => `backfill_${name}_${suffix}`;
const NAMES = [
  "month",
  "plain",
  "kinds",
  "existing",
  "overlap",
  "split",
  "batch",
  "batchset",
  "race",
  "reset",
  "audit",
  "service",
  "other",
] as const;
const BUDGET = budgetType(
  NAMES.map((name) => ({ metric: metricOf(name), dataset: "orders" })),
);
BUDGET.split_by = {
  [metricOf("split")]: ["country"],
  [metricOf("batch")]: ["country"],
  [metricOf("batchset")]: ["country"],
};

let writer: RecordWriter;

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, BUDGET]);
  writer = await addRecordWriter(owner);
});
afterAll(() => Promise.all([owner.end(), api.end(), admin.end()]));

type Period = { grain: string; from: string; to: string };
type Fixed = { id: string; version: number };

/** What the api sends after Cerbos allowed the write, or the backfill action. */
const inputs = (metric: string, backfill = false) => ({
  owners_from: ["budget"],
  metric,
  metric_tags: ["budget:finance", "rollup:sum"],
  matched_roles: ["finance_budget_owner"],
  ...(backfill && { backfill: true }),
});

function apply(
  operation: "create" | "edit" | "hide",
  metric: string,
  target: { id?: string; period?: Period; narrow?: Record<string, string> },
  decision: Record<string, unknown>,
  request = randomUUID(),
  verdict: "allow" | "deny" = "allow",
): Promise<Fixed> {
  const { period } = target;
  return api
    .query<{ result: Fixed }>(
      `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,$4,$5,'budget',$6,$7,$8,$9) as result`,
      [
        writer.id,
        writer.session,
        request,
        verdict,
        operation,
        target.id ?? null,
        period === undefined
          ? null
          : JSON.stringify({
              attach_metric: metric,
              attach_grain: period.grain,
              attach_from: period.from,
              attach_to: period.to,
              ...(target.narrow && { narrow: target.narrow }),
            }),
        operation === "hide" ? null : JSON.stringify({ value: 1200.5 }),
        JSON.stringify(decision),
      ],
    )
    .then(({ rows }) => rows[0]?.result as Fixed);
}

/** The refusal Postgres raised, as record_refuse writes it. */
async function refusal(work: Promise<unknown>) {
  const error = (await work.then(
    () => null,
    (caught: unknown) => caught,
  )) as { code?: string; detail?: string } | null;
  if (error === null) throw new Error("expected Postgres to refuse");
  expect(error.code).toBe(REFUSED);
  const { code, field, value } = JSON.parse(error.detail ?? "{}") as Record<
    string,
    unknown
  >;
  return { code, field, value };
}

const closedMonth = (back: number): Period => ({
  grain: "month",
  from: monthStart(-back),
  to: monthEnd(-back),
});

/** Writes a record as if it had been set before its period closed, past the triggers. */
async function writtenBefore(
  metric: string,
  period: Period,
  narrow: Record<string, string> = {},
): Promise<string> {
  const id = randomUUID();
  const client = await admin.connect();
  try {
    await client.query("set session_replication_role = replica");
    await client.query(
      `insert into record(id,type,attach_metric,attach_from,attach_to,attach_grain,created_by,created_by_kind,narrow)
        values ($1,'budget',$2,$3,$4,$5,$6,'person',$7)`,
      [
        id,
        metric,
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

const CLOSED = (value: string) => ({
  code: "records.period_closed",
  field: "attach_from",
  value,
});

describe("backfill of a closed period with no target", () => {
  it("is refused without the backfill flag, as before", async () => {
    const metric = metricOf("plain");
    expect(
      await refusal(
        apply("create", metric, { period: closedMonth(2) }, inputs(metric)),
      ),
    ).toEqual(CLOSED(monthStart(0)));
  });

  it("writes the record, its first version and an audit row that says it was a backfill", async () => {
    const metric = metricOf("audit");
    const period = closedMonth(3);
    const request = randomUUID();
    const written = await apply(
      "create",
      metric,
      { period },
      inputs(metric, true),
      request,
    );
    expect(written.version).toBe(1);
    const { rows } = await owner.query<{
      action: string;
      decision: string;
      after: Record<string, unknown>;
    }>("select action, decision, after from audit_event where request_id=$1", [
      request,
    ]);
    expect(rows).toEqual([
      {
        action: "record_create",
        decision: "allow",
        after: expect.objectContaining({
          backfill: true,
          attach_from: period.from,
          authorization: expect.objectContaining({ backfill: true }) as unknown,
        }) as unknown,
      },
    ]);
  });

  it("fills a closed quarter, a closed year and a split, as it fills a month", async () => {
    const metric = metricOf("kinds");
    const year = new Date().getUTCFullYear() - 3;
    for (const period of [
      {
        grain: "year",
        from: `${String(year)}-01-01`,
        to: `${String(year)}-12-31`,
      },
      {
        grain: "quarter",
        from: `${String(year + 1)}-01-01`,
        to: `${String(year + 1)}-03-31`,
      },
    ])
      await expect(
        apply("create", metric, { period }, inputs(metric, true)),
      ).resolves.toMatchObject({ version: 1 });
    const split = metricOf("split");
    await expect(
      apply(
        "create",
        split,
        { period: closedMonth(4), narrow: { country: "DK" } },
        inputs(split, true),
      ),
    ).resolves.toMatchObject({ version: 1 });
  });

  it("refuses a second split value beside a closed split target: the month's total would move", async () => {
    const metric = metricOf("split");
    const period = closedMonth(7);
    const first = await writtenBefore(metric, period, { country: "SE" });
    expect(
      await refusal(
        apply(
          "create",
          metric,
          { period, narrow: { country: "DK" } },
          inputs(metric, true),
        ),
      ),
    ).toEqual({
      code: "records.period_closed_has_target",
      field: "attach_from",
      value: first,
    });
    // The same value again and a total beside it are refused alike.
    for (const target of [{ period, narrow: { country: "SE" } }, { period }])
      expect(
        (await refusal(apply("create", metric, target, inputs(metric, true))))
          .code,
      ).toBe("records.period_closed_has_target");
  });

  it("fills an empty closed period with a whole set of split values in one transaction", async () => {
    const metric = metricOf("batch");
    const period = closedMonth(8);
    const client = await api.connect();
    try {
      await client.query("begin isolation level read committed");
      for (const country of ["DK", "SE", "NO"])
        await client.query(
          `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
          [
            writer.id,
            writer.session,
            randomUUID(),
            JSON.stringify({
              attach_metric: metric,
              attach_grain: period.grain,
              attach_from: period.from,
              attach_to: period.to,
              narrow: { country },
            }),
            JSON.stringify({ value: 5 }),
            JSON.stringify(inputs(metric, true)),
          ],
        );
      await client.query("commit");
    } finally {
      client.release();
    }
    const { rows } = await admin.query<{ count: string }>(
      "select count(*) from record where attach_metric=$1",
      [metric],
    );
    expect(rows[0]?.count).toBe("3");
    // A later backfill of the same period, a new transaction, is refused.
    expect(
      (
        await refusal(
          apply(
            "create",
            metric,
            { period, narrow: { country: "FI" } },
            inputs(metric, true),
          ),
        )
      ).code,
    ).toBe("records.period_closed_has_target");
  });

  it("fills an empty closed period through record_budget_set, where every write runs in a savepoint", async () => {
    const metric = metricOf("batchset");
    const period = closedMonth(10);
    const client = await api.connect();
    try {
      await client.query("begin isolation level read committed");
      for (const country of ["DK", "SE", "NO"])
        await client.query(
          `select record_budget_set('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
          [
            writer.id,
            writer.session,
            randomUUID(),
            JSON.stringify({
              attach_metric: metric,
              attach_grain: period.grain,
              attach_from: period.from,
              attach_to: period.to,
              narrow: { country },
            }),
            JSON.stringify({ value: "5" }),
            JSON.stringify(inputs(metric, true)),
          ],
        );
      await client.query("commit");
    } finally {
      client.release();
    }
    const { rows } = await admin.query<{ count: string }>(
      "select count(*) from record where attach_metric=$1",
      [metric],
    );
    expect(rows[0]?.count).toBe("3");
    expect(
      (
        await refusal(
          apply(
            "create",
            metric,
            { period, narrow: { country: "FI" } },
            inputs(metric, true),
          ),
        )
      ).code,
    ).toBe("records.period_closed_has_target");
  });

  it("makes a second backfill of the same period wait for the first, then refuses it", async () => {
    const metric = metricOf("race");
    const period = closedMonth(9);
    const application = `backfill_race_${suffix}`;
    const text = `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`;
    const values = () => [
      writer.id,
      writer.session,
      randomUUID(),
      JSON.stringify({
        attach_metric: metric,
        attach_grain: period.grain,
        attach_from: period.from,
        attach_to: period.to,
      }),
      JSON.stringify({ value: 1 }),
      JSON.stringify(inputs(metric, true)),
    ];
    const first = await api.connect();
    const second = new pg.Client({
      connectionString: roleUrl("api_rw"),
      application_name: application,
    });
    await second.connect();
    try {
      await first.query("begin isolation level read committed");
      await first.query(text, values());
      // The first backfill is written but not committed. The second waits on
      // the metric's lock; it does not read past it and write beside it.
      const waiting = second.query(text, values()).then(
        () => null,
        (caught: unknown) => caught,
      );
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        const { rows } = await admin.query<{ waiting: boolean }>(
          `select exists(select from pg_stat_activity
            where application_name=$1 and wait_event_type='Lock') as waiting`,
          [application],
        );
        blocked = rows[0]?.waiting === true;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(blocked).toBe(true);
      await first.query("commit");
      const error = (await waiting) as {
        code?: string;
        detail?: string;
      } | null;
      expect(error?.code).toBe(REFUSED);
      expect((JSON.parse(error?.detail ?? "{}") as { code: string }).code).toBe(
        "records.period_closed_has_target",
      );
    } finally {
      await first.query("rollback").catch(() => undefined);
      first.release();
      await second.end();
    }
    const { rows } = await admin.query<{ count: string }>(
      "select count(*) from record where attach_metric=$1",
      [metric],
    );
    expect(rows[0]?.count).toBe("1");
  });

  it("leaves no setting behind: the next write in the same transaction is refused as before", async () => {
    const metric = metricOf("reset");
    const client = await api.connect();
    try {
      await client.query("begin isolation level read committed");
      await client.query(
        `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
        [
          writer.id,
          writer.session,
          randomUUID(),
          JSON.stringify({
            attach_metric: metric,
            attach_grain: "month",
            attach_from: monthStart(-5),
            attach_to: monthEnd(-5),
          }),
          JSON.stringify({ value: 1 }),
          JSON.stringify(inputs(metric, true)),
        ],
      );
      expect(
        (
          await client.query<{ setting: string }>(
            "select current_setting('metrics_book.record_backfill',true) as setting",
          )
        ).rows[0]?.setting,
      ).toBe("off");
      await client.query("savepoint next");
      expect(
        await refusal(
          client.query(
            `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
            [
              writer.id,
              writer.session,
              randomUUID(),
              JSON.stringify({
                attach_metric: metric,
                attach_grain: "month",
                attach_from: monthStart(-6),
                attach_to: monthEnd(-6),
              }),
              JSON.stringify({ value: 1 }),
              JSON.stringify(inputs(metric)),
            ],
          ),
        ),
      ).toEqual(CLOSED(monthStart(0)));
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("cannot be switched on by the caller: a setting api_rw makes itself changes nothing", async () => {
    const metric = metricOf("other");
    const client = await api.connect();
    try {
      await client.query("begin isolation level read committed");
      await client.query(
        "select set_config('metrics_book.record_backfill','on',true)",
      );
      await client.query("savepoint refused");
      expect(
        await refusal(
          client.query(
            `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
            [
              writer.id,
              writer.session,
              randomUUID(),
              JSON.stringify({
                attach_metric: metric,
                attach_grain: "month",
                attach_from: monthStart(-2),
                attach_to: monthEnd(-2),
              }),
              JSON.stringify({ value: 1 }),
              JSON.stringify(inputs(metric)),
            ],
          ),
        ),
      ).toEqual(CLOSED(monthStart(0)));
      await client.query("rollback to savepoint refused");
      await expect(
        client.query(
          `insert into record(type,attach_metric,attach_from,attach_to,attach_grain,created_by,created_by_kind)
           values ('budget',$1,$2,$3,'month',$4,'person')`,
          [metric, monthStart(-7), monthEnd(-7), writer.id],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});

describe("backfill of a closed period that has a target", () => {
  it("refuses a create over the same period with records.period_closed_has_target and the holder's id", async () => {
    const metric = metricOf("existing");
    const period = closedMonth(2);
    const held = await writtenBefore(metric, period);
    expect(
      await refusal(apply("create", metric, { period }, inputs(metric, true))),
    ).toEqual({
      code: "records.period_closed_has_target",
      field: "attach_from",
      value: held,
    });
  });

  it("refuses an edit and a hide of a closed target, backfill or not", async () => {
    const metric = metricOf("existing");
    const period = closedMonth(3);
    const held = await writtenBefore(metric, period);
    for (const operation of ["edit", "hide"] as const) {
      expect(
        await refusal(
          apply(operation, metric, { id: held }, inputs(metric, true)),
        ),
      ).toEqual({
        code: "records.period_closed_has_target",
        field: "attach_from",
        value: held,
      });
      expect(
        await refusal(apply(operation, metric, { id: held }, inputs(metric))),
      ).toEqual(CLOSED(monthStart(0)));
    }
  });

  it("refuses a closed period that overlaps a closed target at another grain", async () => {
    const metric = metricOf("overlap");
    const year = new Date().getUTCFullYear() - 2;
    const februaryEnd = new Date(Date.UTC(year, 2, 0))
      .toISOString()
      .slice(0, 10);
    const held = await writtenBefore(metric, {
      grain: "quarter",
      from: `${String(year)}-01-01`,
      to: `${String(year)}-03-31`,
    });
    expect(
      await refusal(
        apply(
          "create",
          metric,
          {
            period: {
              grain: "month",
              from: `${String(year)}-02-01`,
              to: februaryEnd,
            },
          },
          inputs(metric, true),
        ),
      ),
    ).toMatchObject({ code: "records.period_closed_has_target", value: held });
  });

  it("leaves the target as it was", async () => {
    const metric = metricOf("existing");
    const period = closedMonth(4);
    const held = await writtenBefore(metric, period);
    await refusal(apply("create", metric, { period }, inputs(metric, true)));
    const { rows } = await owner.query<{ version: number; fields: unknown }>(
      "select version, fields from record_version where record_id=$1",
      [held],
    );
    expect(rows).toEqual([{ version: 1, fields: { value: 10 } }]);
  });
});

describe("who backfill is for", () => {
  it("refuses a service account, which never writes a budget", async () => {
    const metric = metricOf("service");
    const account = `backfill_${suffix}`;
    await owner.query(
      "insert into service_account(name,api_keys_allowed) values ($1,true) on conflict (name) do nothing",
      [account],
    );
    const {
      rows: [key],
    } = await owner.query<{ id: string }>(
      `insert into service_account_api_key(account,slot,key_digest,created_by,expires_at)
        values ($1,1,$2,'test',now()+interval '1 day') returning id`,
      [account, randomBytes(32).toString("hex")],
    );
    expect(
      await refusal(
        api.query(
          `select record_apply('service_account',$1,'{finance_budget_owner}','api',null,'api_key',$2,$3,'allow','create','budget',null,$4,$5,$6)`,
          [
            account,
            key?.id,
            randomUUID(),
            JSON.stringify({
              attach_metric: metric,
              attach_grain: "month",
              attach_from: monthStart(-2),
              attach_to: monthEnd(-2),
            }),
            JSON.stringify({ value: 1 }),
            JSON.stringify(inputs(metric, true)),
          ],
        ),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "backfill" });
  });

  it("refuses a type that is not owner-edited or not a period type", async () => {
    expect(
      await refusal(
        api.query(
          `select record_apply('person',$1,'{finance_budget_owner}','browser',null,'session',$2,$3,'allow','create','annotation',null,$4,$5,$6)`,
          [
            writer.id,
            writer.session,
            randomUUID(),
            JSON.stringify({
              attach_metric: "net_sales",
              attach_from: monthStart(-2),
            }),
            JSON.stringify({ text: "x" }),
            JSON.stringify({ backfill: true }),
          ],
        ),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "backfill" });
  });

  it("audits a denied backfill as one and writes nothing", async () => {
    const metric = metricOf("audit");
    const request = randomUUID();
    const period = closedMonth(6);
    await expect(
      apply(
        "create",
        metric,
        { period },
        inputs(metric, true),
        request,
        "deny",
      ),
    ).resolves.toBeNull();
    const { rows } = await owner.query<{
      decision: string;
      after: Record<string, unknown>;
    }>("select decision, after from audit_event where request_id=$1", [
      request,
    ]);
    expect(rows).toEqual([
      {
        decision: "deny",
        after: expect.objectContaining({ backfill: true }) as unknown,
      },
    ]);
    const { rowCount } = await owner.query(
      "select 1 from record where attach_metric=$1 and attach_from=$2",
      [metric, period.from],
    );
    expect(rowCount).toBe(0);
  });
});
