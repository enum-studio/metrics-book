import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "./ui.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  type AnfraFixture,
  startAnfraFixtureWithDefinitions,
} from "../../test/anfra-fixture.js";
import { randomUUID } from "node:crypto";
import {
  BASE,
  authorizer,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

// Security recheck, 6 December 2026. The natives a dataset's own definitions
// name through a passthrough are that dataset's governed allowance in the
// plan wall. A caller never borrows it: its own passthrough to the same
// native, direct or piped, is refused by the first wall. And the allowance
// is bounded: a governed native that reads beyond its arguments
// (READS_BEYOND_ARGUMENTS) is refused by the plan wall before anfra runs the
// plan, with no row read, for AQL that passes the first wall. So is every
// plan while the definitions cannot be read.

const dataset = "ecommerce_sales";
const order = "fct_orders_base__orders";
const DEFINITIONS = `
  metric zz_governed_channels {
    label: 'ZZ governed channels'
    type: 'number'
    definition: @aql count_distinct(sql_text('regexp_replace', ${order}.channel, '_', ' ')) ;;
  }
  metric zz_governed_setting {
    label: 'ZZ governed setting'
    type: 'number'
    definition: @aql max(sql_number('strpos', sql_text('current_setting', 'threads'), ${order}.channel)) ;;
  }
`;

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let serving: AnfraFixture;
beforeAll(async () => {
  fixture = await alertFixture();
  serving = await startAnfraFixtureWithDefinitions(dataset, DEFINITIONS);
}, 240_000);
afterAll(async () => {
  try {
    serving.close();
  } finally {
    await fixture.close();
  }
});

const reader: Principal = {
  kind: "person",
  id: "governed-natives-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes: {},
};

/** A query service over this test's anfra, counting the rows anfra sends. */
function service(
  options: {
    showFails?: boolean;
    /** Stands before each call to anfra for definitions, by its number from 1. */
    beforeShow?: (call: number) => Promise<void> | void;
  } = {},
) {
  const read = { calls: 0, rows: 0, shows: 0 };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: { ...fixture.datasets, rowRules: () => [], rowJoins: () => [] },
    authorizer,
    audit: fixture.audit,
    engine: {
      ...eachRun(serving.engine, (run, principal, request, onBatch) => {
        read.calls += 1;
        return run(principal, request, async (rows, signal) => {
          read.rows += rows.length;
          await onBatch(rows, signal);
        });
      }),
      show: async (request) => {
        read.shows += 1;
        await options.beforeShow?.(read.shows);
        return options.showFails
          ? Promise.reject(new Error("anfra did not answer"))
          : serving.engine.show(request);
      },
    },
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
  });
  return { queries, read };
}

async function ask(
  queries: ReturnType<typeof service>["queries"],
  aql: string,
): Promise<{
  answer?: string;
  status?: number;
  code?: string;
  field?: string | null;
  value?: unknown;
  suggestion?: string | null;
  detail?: unknown;
}> {
  return queries.queryDataset(reader, { dataset, aql }).then(
    (answer) => ({ answer: JSON.stringify(answer.result.records) }),
    (caught: unknown) => {
      if (!(caught instanceof ServiceError)) throw caught;
      return {
        status: caught.status,
        code: caught.code,
        field: caught.field,
        value: caught.value,
        suggestion: caught.suggestion,
        detail: caught.detail,
      };
    },
  );
}

const audited = async (code: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        "select count(*) as n from audit_event where status=$1",
        [code],
      )
    ).rows[0]?.n,
  );

it("lets a definition's governed native run, and refuses a caller's own passthrough to it, direct or piped", async () => {
  const { queries } = service();
  // The definition's own passthrough runs: regexp_replace is governed here.
  expect(
    await ask(queries, `explore { measures { n: zz_governed_channels } }`),
  ).toHaveProperty("answer");
  const before = await audited("passthrough_not_allowed");
  const direct = `dimension ${order}.zz = sql_text('regexp_replace', ${order}.channel, '_', ' ');\nexplore { dimensions { x: ${order}.zz } measures { n: count(${order}.order_id) } }`;
  expect(await ask(queries, direct)).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
    value: "regexp_replace",
  });
  for (const piped of [
    `explore { measures { n: count(${order}.order_id) } filters { 'regexp_replace' | sql_text(${order}.channel, '_', ' ') == 'paid search' } }`,
    `explore { measures { n: count(${order}.order_id) } filters { ('regexp_replace' | (sql_text(${order}.channel, '_', ' '))) == 'paid search' } }`,
  ])
    expect(await ask(queries, piped), piped).toMatchObject({
      status: 403,
      code: "passthrough_not_allowed",
      field: "aql",
      value: "sql_text",
    });
  expect((await audited("passthrough_not_allowed")) - before).toBe(3);
}, 120_000);

it("refuses a governed native that reads beyond its arguments in the plan, before anfra runs it", async () => {
  const { queries, read } = service();
  const before = await audited("passthrough_not_allowed");
  // The caller's own passthrough is on the list, so the first wall passes
  // it, and naming one proves the plan before anfra runs it.
  const refused = await ask(
    queries,
    `explore { measures { s: zz_governed_setting } filters { sql_truefalse('starts_with', ${order}.channel, 'p') } }`,
  );
  expect(refused).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
    value: "current_setting",
  });
  expect(refused.suggestion).toContain("dbt model");
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  // Without a caller passthrough too: a definition naming a native that
  // reads beyond its arguments proves the plan before anfra runs it.
  expect(
    await ask(queries, `explore { measures { s: zz_governed_setting } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "current_setting",
  });
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  expect((await audited("passthrough_not_allowed")) - before).toBe(2);
}, 120_000);

it("proves every plan before anfra runs it while the definitions cannot be read", async () => {
  // Security review M2, 6 December 2026: unread definitions allow nothing,
  // and a definition's native is refused before it runs, not after.
  const { queries, read } = service({ showFails: true });
  expect(
    await ask(queries, `explore { measures { s: zz_governed_setting } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "current_setting",
  });
  expect(
    await ask(queries, `explore { measures { n: zz_governed_channels } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "regexp_replace",
  });
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  // A plan of bound functions alone is proved, then answered.
  expect(
    await ask(queries, `explore { measures { n: count(${order}.order_id) } }`),
  ).toHaveProperty("answer");
  expect(read.calls).toBe(1);
}, 120_000);

it("reads the definitions behind the allowance again after a passed catalog sync", async () => {
  // Recheck L5: a redeploy without an api restart must not keep an old
  // allowance. A publish ends in a passed catalog sync.
  const { queries, read } = service();
  const aql = `explore { measures { n: zz_governed_channels } }`;
  expect(await ask(queries, aql)).toHaveProperty("answer");
  expect(await ask(queries, aql)).toHaveProperty("answer");
  expect(read.shows).toBe(1);
  const sync = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [sync],
  );
  try {
    expect(await ask(queries, aql)).toHaveProperty("answer");
    expect(read.shows).toBe(2);
    expect(await ask(queries, aql)).toHaveProperty("answer");
    expect(read.shows).toBe(2);
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [sync]);
  }
}, 120_000);

const GOVERNED = `explore { measures { n: zz_governed_channels } }`;

/** A promise and what settles it. */
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * Starts `work`, a query whose dataset's definitions are being read, and ends
 * once it waits on that read: right after it has read the latest passed sync.
 */
async function joined<T>(work: () => Promise<T>): Promise<() => Promise<T>> {
  const spy = vi.spyOn(pool, "query");
  try {
    const done = work();
    const syncRead = () =>
      spy.mock.calls.findIndex(([sql]) =>
        JSON.stringify(sql).includes("catalog_sync"),
      );
    await expect.poll(syncRead).toBeGreaterThanOrEqual(0);
    await (spy.mock.results[syncRead()]?.value as unknown as Promise<unknown>);
    await new Promise((resolve) => setImmediate(resolve));
    return () => done;
  } finally {
    spy.mockRestore();
  }
}

/** Records a passed catalog sync, later than any other, until `work` ends. */
async function underNewSync(work: () => Promise<void>) {
  const sync = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [sync],
  );
  try {
    await work();
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [sync]);
  }
}

it("answers the first queries from definitions read ahead, and asks anfra once for those who come together", async () => {
  const ahead = service();
  expect(await ahead.queries.warmDefinitions?.([dataset])).toBe(1);
  expect(await ask(ahead.queries, GOVERNED)).toHaveProperty("answer");
  expect(ahead.read.shows).toBe(1);

  const together = service();
  const answers = await Promise.all([
    ask(together.queries, GOVERNED),
    ask(
      together.queries,
      `explore { measures { n: count(${order}.order_id) } }`,
    ),
    ask(together.queries, `explore { measures { s: zz_governed_setting } }`),
  ]);
  expect(answers[0]).toHaveProperty("answer");
  expect(answers[1]).toHaveProperty("answer");
  // What is read ahead or shared allows no more than a query's own read.
  expect(answers[2]).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "current_setting",
  });
  expect(together.read.shows).toBe(1);
}, 120_000);

it("asks anfra itself when the read it shared failed, and allows nothing when that fails too", async () => {
  const first = gate();
  const { queries, read } = service({
    beforeShow: async (call) => {
      if (call > 1) return;
      await first.opened;
      throw new Error("anfra did not answer");
    },
  });
  const warming = queries.warmDefinitions?.([dataset]);
  await expect.poll(() => read.shows).toBe(1);
  const asked = await joined(() => ask(queries, GOVERNED));
  first.open();
  expect(await warming).toBe(0);
  expect(await asked()).toHaveProperty("answer");
  expect(read.shows).toBe(2);

  const down = service({ showFails: true });
  expect(await down.queries.warmDefinitions?.([dataset])).toBe(0);
  expect(await ask(down.queries, GOVERNED)).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "regexp_replace",
  });
  expect(down.read).toMatchObject({ calls: 0, rows: 0 });
}, 120_000);

it("keeps no definitions read before anfra restarted or a newer sync passed, however late they land", async () => {
  const late = gate();
  const restarted = service({
    beforeShow: (call) => (call === 1 ? late.opened : undefined),
  });
  const before = restarted.queries.warmDefinitions?.([dataset]);
  await expect.poll(() => restarted.read.shows).toBe(1);
  restarted.queries.forgetDefinitions?.();
  late.open();
  await before;
  expect(await ask(restarted.queries, GOVERNED)).toHaveProperty("answer");
  expect(restarted.read.shows).toBe(2);
  // Kept ones go too: the new anfra may serve other definitions.
  restarted.queries.forgetDefinitions?.();
  expect(await ask(restarted.queries, GOVERNED)).toHaveProperty("answer");
  expect(restarted.read.shows).toBe(3);

  const old = gate();
  const synced = service({
    beforeShow: (call) => (call === 1 ? old.opened : undefined),
  });
  const stale = synced.queries.warmDefinitions?.([dataset]);
  await expect.poll(() => synced.read.shows).toBe(1);
  await underNewSync(async () => {
    // The old sync's read is still running: this query shares none of it.
    expect(await ask(synced.queries, GOVERNED)).toHaveProperty("answer");
    expect(synced.read.shows).toBe(2);
    old.open();
    await stale;
    expect(await ask(synced.queries, GOVERNED)).toHaveProperty("answer");
    expect(synced.read.shows).toBe(2);
    // What is kept for this sync is not read again ahead.
    expect(await synced.queries.warmDefinitions?.([dataset])).toBe(1);
    expect(synced.read.shows).toBe(2);
  });
}, 120_000);

it("gives a reader who waits on another's read its answer when the other leaves, and asks itself when that read hangs", async () => {
  const held = gate();
  const left = service({ beforeShow: () => held.opened });
  const leaving = new AbortController();
  const gone = left.queries
    .queryDataset(
      reader,
      { dataset, aql: GOVERNED },
      {
        responseSignal: leaving.signal,
      },
    )
    .then(
      () => "answered",
      () => "left",
    );
  await expect.poll(() => left.read.shows).toBe(1);
  const stays = await joined(() => ask(left.queries, GOVERNED));
  leaving.abort(new Error("the reader left"));
  expect(await gone).toBe("left");
  held.open();
  expect(await stays()).toHaveProperty("answer");
  expect(left.read.shows).toBe(1);

  const hangs = gate();
  const stalled = service({
    beforeShow: (call) => (call === 1 ? hangs.opened : undefined),
  });
  const warming = stalled.queries.warmDefinitions?.([dataset]);
  await expect.poll(() => stalled.read.shows).toBe(1);
  expect(await ask(stalled.queries, GOVERNED)).toHaveProperty("answer");
  expect(stalled.read.shows).toBe(2);
  hangs.open();
  expect(await warming).toBe(1);

  // The read that answers a failed one can hang too: whoever waits on it
  // leaves it as well.
  const fails = gate();
  const retried = gate();
  const twice = service({
    beforeShow: async (call) => {
      if (call === 2) await retried.opened;
      if (call !== 1) return;
      await fails.opened;
      throw new Error("anfra did not answer");
    },
  });
  const failing = twice.queries.warmDefinitions?.([dataset]);
  await expect.poll(() => twice.read.shows).toBe(1);
  const waiting = [
    (await joined(() => ask(twice.queries, GOVERNED)))(),
    (await joined(() => ask(twice.queries, GOVERNED)))(),
  ];
  fails.open();
  expect(await failing).toBe(0);
  expect(await Promise.race(waiting)).toHaveProperty("answer");
  expect(twice.read.shows).toBe(3);
  retried.open();
  for (const each of await Promise.all(waiting))
    expect(each).toHaveProperty("answer");
}, 120_000);

it("reads no definitions ahead once the api closes", async () => {
  const { queries, read } = service();
  queries.stopWarmingDefinitions?.();
  expect(await queries.warmDefinitions?.([dataset])).toBe(0);
  expect(read.shows).toBe(0);
}, 120_000);
