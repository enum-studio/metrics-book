/**
 * A running total is one amount for every door. Postgres holds it: what a press adds
 * is on the total before the action's policy is asked, and stays only when it acts.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  budgetBatchFixture,
  budgetRefusal,
} from "../../test/budget-batches.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { syncDatabase } from "../../test/sync-database.js";
import {
  type Authorizer,
  createAuthorizer,
  type Question,
} from "../access/authorize.js";
import { unitsOf } from "../access/action-question.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionReleases } from "./action-release.js";
import { holdTotals } from "./action-totals.js";
import { createActionService } from "./actions.js";
import { createDeliveryReconciliation } from "./delivery-reconciliation.js";
import { createRecordStore } from "./record-store.js";

const policy = (version: string, condition: string) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${version}
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [account_manager]
      condition: { match: { expr: '${condition}' } }
`;
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const batches = budgetBatchFixture();

const refundAction = {
  label: "Refund",
  does: "create" as const,
  starts_from: "nothing" as const,
  unscoped: "One shop.",
  roles: ["account_manager"],
  target: { connection: "crm", operation: "refund" },
  fields: [
    {
      name: "amount",
      type: "number" as const,
      min: 0,
      required: true,
      unit: "EUR",
    },
    { name: "note", type: "text" as const, max: 100 },
  ],
};
const DAY = "1d";
const actions: CatalogAction[] = [
  {
    ...refundAction,
    name: "refund",
    policy: "refund",
    decide_on: { totals: ["refunded"] },
    totals: { refunded: { sum: "amount", per: "person", within: DAY } },
  },
  {
    ...refundAction,
    name: "refund_shared",
    policy: "refund",
    decide_on: { totals: ["refunded"] },
    totals: { refunded: { sum: "amount", per: "everyone", within: DAY } },
  },
  {
    ...refundAction,
    name: "refund_twice",
    policy: "twice",
    decide_on: { totals: ["times"] },
    totals: { times: { count: true, per: "person", within: DAY } },
  },
  {
    ...refundAction,
    name: "void_order",
    does: "delete",
    policy: "refund",
    decide_on: { totals: ["refunded"] },
    totals: { refunded: { sum: "amount", per: "person", within: DAY } },
  },
];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [{ operation: "refund", method: "POST" as const, path: "/refunds" }],
  },
];

let cerbos: PolicyCerbos;
let authorizer: Authorizer;
const ask = (question: Question) => {
  if (authorizer.ask === undefined) throw new Error("no whole question");
  return authorizer.ask(question);
};
const serve = (by: Partial<Authorizer> = {}, declared = actions) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer: { ...authorizer, ...by },
    audit,
    actions: declared,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, authorizer, {
      actions: declared,
      record_types: [],
    }),
    limiter: noLimit,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
  });
/** Someone who presses, through one door or another. */
const caller = (id: string, via: "api" | "mcp" = "api"): Principal => ({
  kind: "service_account",
  id,
  roles: ["account_manager"],
  attributes: {},
  via,
  client_id: `sa:${id}`,
});
type Press = {
  action?: string;
  press?: string;
  dryRun?: boolean;
  confirm?: string;
  service?: ReturnType<typeof serve>;
};
const refund = (
  who: Principal,
  amount: unknown,
  {
    action = "refund",
    press = randomUUID(),
    dryRun = false,
    confirm,
    service = serve(),
  }: Press = {},
) =>
  service.run(
    who,
    randomUUID(),
    action,
    { fields: { amount }, press_id: press, ...(confirm && { confirm }) },
    dryRun,
  );
/** "sent", or the code of the refusal. */
const outcome = (made: Promise<{ send_id?: string }>) =>
  made.then(
    ({ send_id }) => (send_id === undefined ? "nothing sent" : "sent"),
    (error: unknown) => (error as { code: string }).code,
  );
const sent = async (...args: Parameters<typeof refund>) => {
  const { send_id } = await refund(...args);
  if (send_id === undefined) throw new Error("missing send id");
  return send_id;
};
/** How a send ended, as the sender would write it. */
const ended = (id: string, status: "done" | "failed", reason?: string) =>
  migrator.query(
    `update action_send set status=$2,reason=$3,
        started_at=clock_timestamp(),finished_at=clock_timestamp() where id=$1`,
    [id, status, reason ?? null],
  );
type Reservation = {
  id: string;
  amount: string;
  unit: string;
  send_id: string | null;
  settled: boolean;
};
const reservations = async () =>
  (
    await migrator.query<Reservation>(
      "select id,amount::text,unit,send_id,settled_at is not null as settled from action_total order by reserved_at,unit",
    )
  ).rows;
const sends = async () =>
  (await migrator.query("select from action_send")).rowCount;
/** The api's own call, on a connection of the test's choice. */
const reserve = (
  on: Pick<pg.Pool, "query">,
  who: string,
  amount: string,
  press: string = randomUUID(),
  unit = "EUR",
) =>
  on
    .query<{ id: string; used: string }>(
      "select id,used::text from public.action_total_reserve('refund','service_account',$1,$2,$3)",
      [
        who,
        press,
        JSON.stringify([
          {
            name: "refunded",
            unit,
            only_person: true,
            seconds: 86_400,
            amounts: [amount],
          },
        ]),
      ],
    )
    .then(({ rows }) => {
      const [row] = rows;
      if (row === undefined) throw new Error("nothing was reserved");
      return row;
    });
/** Whether the connection waits for a lock another one holds. */
const waits = async (client: pg.PoolClient) => {
  const { processID } = client as unknown as { processID: number };
  await expect
    .poll(
      async () =>
        (
          await migrator.query<{ waits: boolean }>(
            "select cardinality(pg_blocking_pids($1))>0 as waits",
            [processID],
          )
        ).rows[0]?.waits,
      { timeout: 10_000 },
    )
    .toBe(true);
};
/** Two connections of the api, given back whatever happens. */
async function withTwo(
  work: (first: pg.PoolClient, second: pg.PoolClient) => Promise<void>,
) {
  const [first, second] = [await pool.connect(), await pool.connect()];
  try {
    await work(first, second);
  } finally {
    // Closed, so neither goes on holding a lock.
    first.release(true);
    second.release(true);
  }
}

beforeAll(async () => {
  cerbos = startCerbosPolicy(
    {},
    {
      "actions/refund.yaml": policy(
        "refund",
        "R.attr.totals.refunded <= 5000.0",
      ),
      "actions/lowered.yaml": policy(
        "lowered",
        "R.attr.totals.refunded <= 3000.0",
      ),
      "actions/twice.yaml": policy("twice", "R.attr.totals.times <= 2.0"),
    },
  );
  authorizer = createAuthorizer(cerbos.url);
  await database.start();
  await batches.setup();
}, 120_000);
const clear = async () => {
  await migrator.query("delete from action_total");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
};
beforeEach(clear);
afterAll(async () => {
  await clear();
  await batches.close();
  cerbos.close();
  await Promise.all([
    pool.end(),
    migrator.end(),
    auditPool.end(),
    database.stop(),
  ]);
});

describe("two presses at the same moment", () => {
  it("from two doors cannot both take the last of a total", async () => {
    // Neither is answered before both have asked: each decided on what it saw.
    let asked = 0;
    let both: () => void = () => undefined;
    const met = new Promise<void>((resolve) => {
      both = resolve;
    });
    const service = serve({
      ask: async (question) => {
        asked += 1;
        if (asked === 2) both();
        await met;
        return ask(question);
      },
    });
    const made = await Promise.all(
      (["api", "mcp"] as const).map((via) =>
        outcome(refund(caller("bot", via), 3000, { service })),
      ),
    );
    expect(made.sort()).toEqual(["actions.refused", "sent"]);
    expect(await sends()).toBe(1);
    expect(await reservations()).toEqual([
      expect.objectContaining({ amount: "3000", settled: true }),
    ]);
  });

  it("read the total one after the other, also before the first has committed", async () => {
    await withTwo(async (first, second) => {
      await first.query("begin");
      expect((await reserve(first, "bot", "3000")).used).toBe("3000");
      const later = reserve(second, "bot", "3000");
      await waits(second);
      await first.query("commit");
      // Without the lock this one would have read 3000 as well.
      expect((await later).used).toBe("6000");
    });
  });

  it("cannot count out a reservation that is being kept as it runs out", async () => {
    const id = await sent(caller("bot"), 1);
    await migrator.query("delete from action_total");
    const press = randomUUID();
    const { id: reservation } = await reserve(pool, "bot", "3000", press);
    await migrator.query("update action_send set press_id=$2 where id=$1", [
      id,
      press,
    ]);
    await withTwo(async (first, second) => {
      await first.query("begin");
      await first.query(
        "select public.action_total_settle(array[$1::uuid],$2)",
        [reservation, id],
      );
      const later = reserve(second, "bot", "3000");
      // It waits for the lock, whatever time the first one has left.
      await waits(second);
      await first.query("commit");
      expect((await later).used).toBe("6000");
    });
  });

  it("refuses a transaction that could not see the other", async () => {
    await withTwo(async (first) => {
      await first.query("begin isolation level repeatable read");
      await expect(reserve(first, "bot", "1")).rejects.toMatchObject({
        constraint: "action_total_isolation_check",
      });
    });
  });
});

describe("what counts", () => {
  it.each([
    ["what waits", undefined, undefined, true],
    ["what was done", "done", undefined, true],
    ["what nobody knows the end of", "failed", "sender_failed", true],
    ["what was refused before it left", "failed", "access_changed", false],
    ["what surely failed", "failed", "request_refused", false],
  ] as const)("%s", async (_name, status, reason, counts) => {
    const who = caller("bot");
    const id = await sent(who, 3000);
    if (status !== undefined) await ended(id, status, reason);
    expect(await outcome(refund(who, 3000))).toBe(
      counts ? "actions.refused" : "sent",
    );
    // What was refused now holds nothing: what is left is still there.
    expect(await outcome(refund(who, 2000))).toBe("sent");
  });

  it("is given back by a send that waited too long for the sender", async () => {
    const who = caller("bot");
    const id = await sent(who, 5000);
    // Deployed as the send was queued, so only its age can end it.
    await migrator.query(
      `insert into delivery_configuration(project_name,digest,action_bindings,channels)
       select 'totals_test',repeat('d',64),
         array[action||'/'||connection||'/'||operation||'/'||operation_digest],array['inbox']
       from action_send where id=$1`,
      [id],
    );
    try {
      // Its grant is past its ten minutes, as behind a long handler.
      await migrator.query(
        "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=$1",
        [id],
      );
      expect(await outcome(refund(who, 1))).toBe("actions.refused");
      const reconciliation = createDeliveryReconciliation(
        pool,
        { project: "totals_test", digest: "d".repeat(64) },
        () => undefined,
      );
      await reconciliation.start();
      await reconciliation.stop();
      const { rows } = await migrator.query(
        "select status,reason from action_send where id=$1",
        [id],
      );
      expect(rows).toEqual([{ status: "failed", reason: "grant_expired" }]);
      // The whole total is there to press again.
      expect(await outcome(refund(who, 5000))).toBe("sent");
    } finally {
      await migrator.query(
        "delete from delivery_configuration where project_name='totals_test'",
      );
    }
  });

  it("is each person's own, or everyone's together", async () => {
    expect(await outcome(refund(caller("one"), 5000))).toBe("sent");
    expect(await outcome(refund(caller("two"), 5000))).toBe("sent");
    const shared = { action: "refund_shared" };
    expect(await outcome(refund(caller("one"), 3000, shared))).toBe("sent");
    expect(await outcome(refund(caller("two"), 2000.01, shared))).toBe(
      "actions.refused",
    );
    expect(await outcome(refund(caller("two"), 2000, shared))).toBe("sent");
  });

  it("is how many where the total counts", async () => {
    const made = [];
    for (let press = 0; press < 3; press++)
      made.push(
        await outcome(refund(caller("bot"), 1, { action: "refund_twice" })),
      );
    expect(made).toEqual(["sent", "sent", "actions.refused"]);
  });

  it("leaves the window when it is that old", async () => {
    const who = caller("bot");
    await sent(who, 5000);
    const aged = (span: string) =>
      migrator.query(
        "update action_total set reserved_at=clock_timestamp()-$1::interval,expires_at=clock_timestamp()",
        [span],
      );
    await aged("23 hours 59 minutes");
    expect(await outcome(refund(who, 1))).toBe("actions.refused");
    await aged("24 hours 1 second");
    expect(await outcome(refund(who, 1))).toBe("sent");
  });

  it("is added as exact decimals", async () => {
    const who = caller("bot");
    for (const amount of [0.1, 0.2, 4999.7]) await sent(who, amount);
    expect(await outcome(refund(who, 0.01))).toBe("actions.refused");
  });

  it.each([-1, "a lot", null])(
    "takes no amount of %s, which would count as nothing or take away",
    async (amount) => {
      const made = await outcome(refund(caller("bot"), amount));
      expect([
        "records.field_out_of_range",
        "actions.field_required",
      ]).toContain(made);
      expect(await reservations()).toEqual([]);
    },
  );
});

describe("each unit", () => {
  /** The refund of a shop whose orders say their currency. */
  const [first] = actions;
  if (first === undefined) throw new Error("missing action");
  const byRow: CatalogAction = {
    ...first,
    starts_from: undefined,
    entity: "orders.order_id",
    decide_on: { row: ["orders.currency"], totals: ["refunded"] },
    fields: refundAction.fields.map((each) =>
      each.name === "amount" ? { ...each, unit: { column: "currency" } } : each,
    ),
  };
  /** A press as the api counts it, on an order that says this currency. */
  const of = (currency: string, amount: number) => {
    const units = unitsOf(byRow, { currency });
    if (units === null) throw new Error("the row says no unit");
    return { typed: { amount }, units };
  };
  const count = async (
    requests: ReturnType<typeof of>[],
    press = randomUUID(),
    dryRun = false,
  ) => {
    const hold = holdTotals(pool, caller("bot"), byRow, dryRun);
    const seen = [];
    for (const { units } of requests) {
      const counted = await hold.count(press, requests, units);
      seen.push(
        counted.refused === undefined
          ? counted.totals.refunded
          : counted.refused.code,
      );
    }
    return { hold, seen };
  };

  it("takes its own full total", async () => {
    expect((await count([of("EUR", 5000)])).seen).toEqual([5000]);
    // Added up, this would be 10,000.
    expect((await count([of("DKK", 5000)])).seen).toEqual([5000]);
    expect((await count([of("EUR", 1)], randomUUID(), true)).seen).toEqual([
      5001,
    ]);
    expect((await count([of("EUR", 1)])).seen).toEqual([5001]);
  });

  it("is one, however the row writes it", async () => {
    for (const [currency, sum] of [
      ["dkk", 100],
      [" DKK ", 200],
      ["Dkk", 300],
    ] as const)
      expect((await count([of(currency, 100)])).seen).toEqual([sum]);
    expect(new Set((await reservations()).map(({ unit }) => unit))).toEqual(
      new Set(["DKK"]),
    );
  });

  it.each([true, false])(
    "of a batch counts as a whole before any is written, in a dry run: %s",
    async (dryRun) => {
      await reserve(pool, "bot", "10");
      const { seen, hold } = await count(
        [of("EUR", 100), of("DKK", 700), of("EUR", 200), of("DKK", 50)],
        randomUUID(),
        dryRun,
      );
      expect(seen).toEqual([310, 750, 310, 750]);
      await hold.drop();
      expect(await reservations()).toEqual([
        expect.objectContaining({ amount: "10", unit: "EUR" }),
      ]);
    },
  );

  it("of a batch is kept with it, all or none", async () => {
    const { hold } = await count([of("EUR", 100), of("DKK", 700)]);
    const client = await pool.connect();
    try {
      await hold.settle(client);
    } finally {
      client.release();
    }
    await hold.drop();
    const kept = await reservations();
    expect(kept).toHaveLength(2);
    expect(kept).toContainEqual(
      expect.objectContaining({ amount: "100", unit: "EUR", settled: true }),
    );
    expect(kept).toContainEqual(
      expect.objectContaining({ amount: "700", unit: "DKK", settled: true }),
    );
  });

  it("is that of the first press, so a repeat on a changed row counts nothing more", async () => {
    const press = randomUUID();
    await count([of("EUR", 100)], press);
    expect((await count([of("DKK", 100)], press)).seen).toEqual([
      "actions.press_reused",
    ]);
    expect(await reservations()).toHaveLength(1);
  });

  it("is kept by the press through the api, and the release reads that one", async () => {
    const id = await sent(caller("bot"), 3000);
    expect(await reservations()).toEqual([
      expect.objectContaining({ unit: "EUR", amount: "3000" }),
    ]);
    const other = await sent(caller("bot"), 1);
    // As if the second had been pressed on an order in another currency.
    await migrator.query(
      "update action_total set unit='DKK' where send_id=$1",
      [other],
    );
    const read = async (send: string) =>
      (
        await pool.query<{ used: string }>(
          "select used::text from public.action_total_of_send($1,$2)",
          [
            send,
            JSON.stringify([
              { name: "refunded", only_person: true, seconds: 86_400 },
            ]),
          ],
        )
      ).rows;
    expect(await read(id)).toEqual([{ used: "3000" }]);
    expect(await read(other)).toEqual([{ used: "1" }]);
  });

  it("is none for how many, so all of them are one count", async () => {
    await sent(caller("bot"), 1, { action: "refund_twice" });
    expect(await reservations()).toEqual([
      expect.objectContaining({ unit: "", amount: "1" }),
    ]);
  });
});

describe("a press that does nothing", () => {
  it("holds nothing after a refusal, a missing confirmation or an outage", async () => {
    const who = caller("bot");
    expect(await outcome(refund(who, 5001))).toBe("actions.refused");
    expect(await reservations()).toEqual([]);
    const down = serve({ ask: () => Promise.reject(new Error("down")) });
    expect(await outcome(refund(who, 1, { service: down }))).toBe(
      "unavailable",
    );
    expect(await reservations()).toEqual([]);
    expect(await outcome(refund(who, 1, { action: "void_order" }))).toBe(
      "actions.unconfirmed",
    );
    expect(await reservations()).toEqual([]);
    expect(await sends()).toBe(0);
  });

  it("reserves nothing in a dry run, and is asked with itself included", async () => {
    const who = caller("bot");
    await sent(who, 3000);
    const before = await reservations();
    const dry = { dryRun: true };
    expect(await outcome(refund(who, 2000, dry))).toBe("nothing sent");
    expect(await outcome(refund(who, 2000.01, dry))).toBe("actions.refused");
    expect(await reservations()).toEqual(before);
  });

  it("is not decided without its total", async () => {
    const seen: Question[] = [];
    const service = serve({
      ask: (question) => {
        seen.push(question);
        return Promise.resolve({ allowed: true, outputs: [] });
      },
    });
    // A window no migration knows, as a catalog of another version could have.
    const [first] = actions;
    if (first === undefined) throw new Error("missing action");
    const odd = serve({}, [
      {
        ...first,
        totals: { refunded: { sum: "amount", per: "person", within: "0d" } },
      },
    ]);
    expect(await outcome(refund(caller("bot"), 1, { service: odd }))).toBe(
      "unavailable",
    );
    const { made } = await service.decision.admit(
      {
        principal: caller("bot"),
        requestId: randomUUID(),
        action: first,
        type: undefined,
      },
      {},
      { typed: () => Promise.resolve({ fields: { amount: 1 } }) },
    );
    if (made.refused !== undefined) throw made.refused;
    await expect(
      service.decision.submit(made, undefined),
    ).rejects.toMatchObject({ stage: "submit" });
    expect(seen).toEqual([]);
  });
});

describe("the same press again", () => {
  it("counts once, and is never refused for what it took itself", async () => {
    const who = caller("bot");
    const press = randomUUID();
    const id = await sent(who, 5000, { press });
    expect(await refund(who, 5000, { press })).toMatchObject({
      send_id: id,
      repeated: true,
    });
    expect(await reservations()).toHaveLength(1);
  });

  it("sent twice at once is one send with one amount", async () => {
    const who = caller("bot");
    const press = randomUUID();
    const made = await Promise.all([
      sent(who, 5000, { press }),
      sent(who, 5000, { press }),
    ]);
    expect(new Set(made).size).toBe(1);
    expect(await sends()).toBe(1);
    expect(await reservations()).toEqual([
      expect.objectContaining({ amount: "5000", send_id: made[0] }),
    ]);
  });

  it("answers with the send when it was accepted while this one was refused", async () => {
    const who = caller("bot");
    const press = randomUUID();
    let id: string | undefined;
    const service = serve({
      ask: async () => {
        id = await sent(who, 100, { press });
        return { allowed: false, outputs: [] };
      },
    });
    expect(await refund(who, 100, { press, service })).toMatchObject({
      send_id: id,
      repeated: true,
    });
    expect(await reservations()).toEqual([
      expect.objectContaining({ send_id: id }),
    ]);
  });

  it("answers with the send when it was accepted while this one was not confirmed", async () => {
    const who = caller("bot");
    const press = randomUUID();
    const action = "void_order";
    const { confirm } = await refund(who, 100, { action, dryRun: true });
    let id: string | undefined;
    const service = serve({
      ask: async (question) => {
        id = await sent(who, 100, { action, press, confirm });
        return ask(question);
      },
    });
    expect(await refund(who, 100, { action, press, service })).toMatchObject({
      send_id: id,
      repeated: true,
    });
    expect(id).toBeDefined();
    expect(await reservations()).toEqual([
      expect.objectContaining({ send_id: id, settled: true }),
    ]);
  });

  it("cannot pass on the amount of the first with a larger one", async () => {
    const who = caller("bot");
    const press = randomUUID();
    const service = serve({
      ask: async (question) => {
        // Beside a press of 1 that is not decided yet.
        expect(await outcome(refund(who, 9000, { press }))).toBe(
          "actions.press_reused",
        );
        return ask(question);
      },
    });
    expect(await outcome(refund(who, 1, { press, service }))).toBe("sent");
    const { rows } = await migrator.query(
      "select fields->>'amount' as amount from action_send",
    );
    expect(rows).toEqual([{ amount: "1" }]);
  });
});

describe("a reservation a crash left", () => {
  const left = async (who: string, press = randomUUID()) => {
    const { id } = await reserve(pool, who, "5000", press);
    return {
      id,
      runOut: () =>
        migrator.query(
          "update action_total set reserved_at=reserved_at-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second' where id=$1",
          [id],
        ),
    };
  };

  it("counts for a few minutes and then no more", async () => {
    const { runOut } = await left("bot");
    expect(await outcome(refund(caller("bot"), 1))).toBe("actions.refused");
    await runOut();
    expect(await outcome(refund(caller("bot"), 5000))).toBe("sent");
  });

  it.each([false, true])(
    "serves the same press again, run out: %s",
    async (late) => {
      const press = randomUUID();
      const { runOut } = await left("bot", press);
      if (late) await runOut();
      expect(await outcome(refund(caller("bot"), 5000, { press }))).toBe(
        "sent",
      );
      expect(await reservations()).toHaveLength(1);
    },
  );

  it("says that the press is held, not sent, when another amount comes with it", async () => {
    const press = randomUUID();
    await left("bot", press);
    await expect(refund(caller("bot"), 1, { press })).rejects.toMatchObject({
      code: "actions.press_reused",
      message: "This press is still held with another amount or unit.",
      suggestion: expect.stringContaining("new press_id") as string,
    });
    expect(await sends()).toBe(0);
  });

  it("fails the send that comes too late, and nothing is queued", async () => {
    const service = serve({
      ask: async (question) => {
        const answer = await ask(question);
        await migrator.query(
          "update action_total set reserved_at=reserved_at-interval '10 minutes',expires_at=clock_timestamp()-interval '1 second'",
        );
        return answer;
      },
    });
    expect(await outcome(refund(caller("bot"), 100, { service }))).toBe(
      "unavailable",
    );
    expect(await sends()).toBe(0);
  });
});

describe("the release before sending", () => {
  const release = (declared = actions) =>
    createActionReleases({
      actions: declared,
      connections,
      pool,
      listener: () => pool.connect(),
      decision: serve({}, declared).decision,
      access: {
        serviceAccounts: new Map([
          [
            "bot",
            {
              name: "bot",
              owner: "shop@example.com",
              roles: ["account_manager"],
              attributes: {},
              credential_kinds: ["api_key"],
              max_key_age_days: 90,
            },
          ],
        ]),
      },
      audit,
      logger,
    }).drain();
  const wanted = () =>
    database.consumer.query("select id from public.action_send_next()");

  it("lets all go that were within the limit when they were pressed", async () => {
    await sent(caller("bot"), 3000);
    await sent(caller("bot"), 2000);
    await wanted();
    expect(await release()).toEqual(["released", "released"]);
  });

  it("holds each to the limit of now, by what counted when it was pressed", async () => {
    const who = caller("bot");
    const first = await sent(who, 3000);
    const second = await sent(who, 2000);
    await wanted();
    const lowered = actions.map((each) => ({ ...each, policy: "lowered" }));
    // The first is at the limit without the one that came after it.
    expect(await release(lowered)).toEqual(["released", "refused"]);
    const { rows } = await migrator.query(
      "select id,status,reason from action_send order by requested_at",
    );
    expect(rows).toEqual([
      { id: first, status: "pending", reason: null },
      { id: second, status: "failed", reason: "access_changed" },
    ]);
    // It never left, so it counts no longer.
    expect(await outcome(refund(who, 2000))).toBe("sent");
  });

  it("ends a send that has no part in a total its action has now", async () => {
    await sent(caller("bot"), 1);
    await migrator.query("delete from action_total");
    await wanted();
    expect(await release()).toEqual(["refused"]);
    const { rows } = await migrator.query(
      "select reason from audit_event where resource_kind='action' and action='release' order by id desc limit 1",
    );
    expect(rows).toEqual([{ reason: "total_not_reserved" }]);
  });

  const sums = (field: string) => ({ sum: field });
  const times = { count: true } as const;
  it.each([
    ["how many", times, "a sum", sums("amount"), "refused"],
    ["a sum", sums("amount"), "how many", times, "refused"],
    ["one field", sums("amount"), "another", sums("fee"), "refused"],
    ["a sum", sums("amount"), "the same", sums("amount"), "released"],
    ["how many", times, "the same", times, "released"],
  ])(
    "ends or lets go a send by what it counted: %s, %j, by now %s, %j: %s",
    async (_, before, __, after, outcome) => {
      const counting = (what: typeof times | { sum: string }) =>
        actions.map((each) =>
          each.name === "refund"
            ? {
                ...each,
                // Both are decided on, so neither unit is new to the send.
                decide_on: { ...each.decide_on, fields: ["amount", "fee"] },
                fields: [
                  ...each.fields,
                  {
                    name: "fee",
                    type: "number" as const,
                    min: 0,
                    required: true,
                    unit: "EUR",
                  },
                ],
                totals: {
                  refunded: { ...what, per: "person" as const, within: DAY },
                },
              }
            : each,
        );
      await serve({}, counting(before)).run(
        caller("bot"),
        randomUUID(),
        "refund",
        { fields: { amount: 100.1, fee: 5 }, press_id: randomUUID() },
        false,
      );
      await wanted();
      expect(await release(counting(after))).toEqual([outcome]);
      const { rows } = await migrator.query(
        "select reason from audit_event where resource_kind='action' and action='release' order by id desc limit 1",
      );
      expect(rows).toEqual([
        { reason: outcome === "refused" ? "unit_changed" : null },
      ]);
    },
  );
});

describe("budgets", () => {
  /**
   * The batch's own action, with a total of 500 a day. `held` is what was on any
   * total each time an item's dataset was looked up, before its policy is asked.
   */
  const planner = (asked: number[] = [], held: number[] = []) =>
    createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      logger,
      actions: batches.actions.map((each) => ({
        ...each,
        fields: [
          {
            name: "value",
            type: "number" as const,
            min: 0,
            required: true,
            unit: "DKK",
          },
        ],
        policy: "budgets",
        decide_on: { totals: ["planned"] },
        totals: { planned: { sum: "value", per: "person", within: DAY } },
      })),
      recordTypes: batches.types,
      pool: batches.api,
      authorizer: {
        ...createAuthorizer(cerbosUrl()),
        ask: ({ resource }) => {
          const { planned } = resource.attr.totals as { planned: number };
          asked.push(planned);
          return Promise.resolve({ allowed: planned <= 500, outputs: [] });
        },
      },
      records: batches.store,
      audit,
      catalog: {
        names: () => ["orders"],
        attributes: async () => {
          held.push((await reservations()).length);
          return datasetAttributes(["domain:sales"]);
        },
      },
    });
  const set = (
    service: ReturnType<typeof planner>,
    values: string[],
    dryRun = false,
  ) =>
    service.run(
      batches.principal(),
      randomUUID(),
      "set_budget",
      {
        items: values.map((value, index) =>
          batches.item(value, String(index + 1).padStart(2, "0")),
        ),
      },
      dryRun,
    );

  it("sent together count as a whole before any is written", async () => {
    const asked: number[] = [];
    const service = planner(asked);
    const before = await batches.count();
    // Each alone is within the limit.
    expect(await budgetRefusal(set(service, ["300", "300"]))).toMatchObject({
      code: "actions.refused",
    });
    expect(asked).toEqual([600]);
    expect(await batches.count()).toBe(before);
    expect(await reservations()).toEqual([]);

    asked.length = 0;
    await set(service, ["200", "200.5"], true);
    expect(asked).toEqual([400.5, 400.5]);
    expect(await reservations()).toEqual([]);

    await set(service, ["200", "200.5"]);
    expect(await batches.count()).toBe(before + 2);
    expect(await reservations()).toEqual([
      expect.objectContaining({
        amount: "400.5",
        settled: true,
        send_id: null,
      }),
    ]);
    expect(await budgetRefusal(set(service, ["100"]))).toMatchObject({
      code: "actions.refused",
    });
  });

  it("are all checked before any of it is on the total", async () => {
    const asked: number[] = [];
    const held: number[] = [];
    const service = planner(asked, held);
    const before = await batches.count();
    const refused = await budgetRefusal(
      service.run(
        batches.principal(),
        randomUUID(),
        "set_budget",
        {
          items: [
            batches.item("100", "07"),
            batches.item("100", "08"),
            batches.item("100", "09", "no_such_metric"),
          ],
        },
        false,
      ),
    );
    expect(refused.code).toBe("action_not_found");
    // The policy is asked with the total, so nothing was on it yet.
    expect(asked).toEqual([]);
    expect(await batches.count()).toBe(before);

    await set(service, ["100", "100"]);
    expect(asked).toEqual([200, 200]);
    expect(held.length).toBeGreaterThanOrEqual(4);
    expect(new Set(held)).toEqual(new Set([0]));
  });

  it("written one at a time count each time, whatever press they name", async () => {
    const service = planner();
    const write = () =>
      service.run(
        batches.principal(),
        randomUUID(),
        "set_budget",
        batches.item("250", "05"),
        false,
      );
    await write();
    await write();
    expect(await reservations()).toHaveLength(2);
    expect(await budgetRefusal(write())).toMatchObject({
      code: "actions.refused",
    });
  });

  it("that could not be written count for nothing", async () => {
    const item = batches.item("100", "06", batches.spend);
    expect(
      await budgetRefusal(
        planner().run(
          batches.principal(),
          randomUUID(),
          "set_budget",
          { items: [item] },
          false,
        ),
      ),
    ).toMatchObject({ code: "forbidden" });
    expect(await reservations()).toEqual([]);
  });
});

it("puts the totals' names on record, and never a value", async () => {
  await sent(caller("bot"), 1234.5);
  const { rows } = await migrator.query<{ after: unknown }>(
    "select after from audit_event where resource_kind='action' and action='run' and status='accepted' order by id desc limit 1",
  );
  expect(rows).toEqual([
    {
      after: {
        submitted: {
          policy: "refund",
          fields: [],
          row: [],
          totals: ["refunded"],
        },
      },
    },
  ]);
});
