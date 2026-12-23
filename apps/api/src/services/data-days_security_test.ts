import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { createDataDays } from "./data-days.js";
import { daysAhead, dayIn } from "./clock-days.js";

// The last complete day, over a real catalog and real run steps: each test
// writes its own in a transaction that is rolled back.
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
let client: pg.PoolClient;
beforeAll(async () => {
  client = await pool.connect();
});
afterAll(async () => {
  client.release();
  await pool.end();
});
beforeEach(async () => {
  await client.query("begin");
  return async () => {
    await client.query("rollback");
  };
});

type Table = { read?: string; frozen?: boolean };
type Metric = { reads: string[]; hidden?: boolean };

/**
 * A served run whose dbt build began at `built`, with the raw tables it read
 * and the metrics over them, each named `dataset.metric`.
 */
async function serve(
  tables: Record<string, Table>,
  metrics: Record<string, Metric>,
  { built = "2026-12-09T03:00:00Z", recorded = true } = {},
) {
  const run = randomUUID();
  await client.query("delete from catalog_node");
  await client.query(
    "insert into run (id, job, trigger, git_sha, status) values ($1, 'chain', 'manual', $2, 'passed')",
    [run, "0".repeat(40)],
  );
  await client.query(
    `insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail)
     values ($1, 'dbt build', 'dbt_build', $2, 1, 'passed', '{}'),
            ($1, 'publish', 'publish', now() + interval '1 day', 1, 'passed', jsonb_build_object('run_id', $1::text))`,
    [run, built],
  );
  const node = (
    id: string,
    kind: string,
    dataset: string | null,
    attrs: object,
  ) =>
    client.query(
      `insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        kind,
        kind === "raw_table" ? "raw" : "semantic",
        id.slice(id.lastIndexOf(".") + 1),
        dataset,
        dataset === null ? [] : [dataset],
        attrs,
      ],
    );
  for (const [name, { read, frozen }] of Object.entries(tables))
    await node(`raw_table:${name}`, "raw_table", null, {
      ...(recorded && { freshness_run_id: run }),
      ...(read !== undefined && { read_at: read }),
      ...(frozen === true && { frozen }),
    });
  for (const [name, { reads, hidden }] of Object.entries(metrics)) {
    const [dataset = "", metric = ""] = name.split(".");
    await node(`dbt_model:${metric}`, "dbt_model", null, {});
    await node(`model:${metric}`, "model", dataset, {});
    await node(`metric:${name}`, "metric", dataset, {
      ...(hidden === true && { hidden }),
    });
    await client.query(
      `insert into catalog_edge (child_id, parent_id, level, edge_type)
       select * from unnest($1::text[], $2::text[], $3::text[], $4::text[])`,
      [
        [
          `metric:${name}`,
          `model:${metric}`,
          ...reads.map(() => `dbt_model:${metric}`),
        ],
        [
          `model:${metric}`,
          `dbt_model:${metric}`,
          ...reads.map((table) => `raw_table:${table}`),
        ],
        ["table", "table", ...reads.map(() => "table")],
        ["uses", "reads", ...reads.map(() => "depends_on")],
      ],
    );
  }
}

const at = (now: string, timeZone = "UTC") =>
  createDataDays({ pool: client, timeZone, now: () => new Date(now) });
const ALL = { datasets: new Set(["shop", "web"]) };
const SHOP = { "shop.orders": { reads: ["raw_shop.orders"] } };

describe("the last complete day", () => {
  it("is yesterday after a night load, and a load at noon leaves it there", async () => {
    await serve({ "raw_shop.orders": { read: "2026-12-09T02:00:00Z" } }, SHOP);
    const days = { today: "2026-12-09", through: "2026-12-08" };
    expect(await at("2026-12-09T08:00:00Z").read(ALL)).toEqual(days);
    await serve({ "raw_shop.orders": { read: "2026-12-09T12:00:00Z" } }, SHOP, {
      built: "2026-12-09T12:05:00Z",
    });
    expect(await at("2026-12-09T13:00:00Z").read(ALL)).toEqual(days);
    expect(await at("2026-12-09T23:59:59Z").read(ALL)).toEqual(days);
    // Past midnight the noon load has still not seen the whole of the 9th.
    expect(await at("2026-12-10T00:10:00Z").read(ALL)).toEqual({
      today: "2026-12-10",
      through: "2026-12-08",
    });
  });

  it("goes by when the source was read, not by when the build ran", async () => {
    // A chain that asked its source before midnight and built after it.
    await serve({ "raw_shop.orders": { read: "2026-12-08T23:50:00Z" } }, SHOP, {
      built: "2026-12-09T00:20:00Z",
    });
    expect((await at("2026-12-09T08:00:00Z").read(ALL)).through).toBe(
      "2026-12-07",
    );
  });

  it("holds back only the metrics with the source that is behind", async () => {
    await serve(
      {
        "raw_shop.orders": { read: "2026-12-09T02:00:00Z" },
        "raw_web.visits": { read: "2026-12-07T02:00:00Z" },
      },
      {
        "shop.orders": { reads: ["raw_shop.orders"] },
        "shop.returns": { reads: ["raw_shop.orders"] },
        "web.conversion": { reads: ["raw_shop.orders", "raw_web.visits"] },
      },
    );
    expect(await at("2026-12-09T08:00:00Z").read(ALL)).toEqual({
      today: "2026-12-09",
      through: "2026-12-08",
      late: { "web.conversion": "2026-12-06" },
    });
  });

  it("does not wait for a frozen table, nor for one with no read on record", async () => {
    await serve(
      {
        "raw_shop.orders": { read: "2026-12-09T02:00:00Z" },
        "raw_shop.archive": { read: "2025-01-01T02:00:00Z", frozen: true },
        "raw_shop.regions": {},
      },
      {
        "shop.orders": {
          reads: ["raw_shop.orders", "raw_shop.archive", "raw_shop.regions"],
        },
      },
    );
    expect(await at("2026-12-09T08:00:00Z").read(ALL)).toEqual({
      today: "2026-12-09",
      through: "2026-12-08",
    });
  });

  it("falls back to the build where the catalog holds no reads of the served run", async () => {
    await serve({ "raw_shop.orders": {} }, SHOP, {
      built: "2026-12-08T03:00:00Z",
      recorded: false,
    });
    expect((await at("2026-12-09T08:00:00Z").read(ALL)).through).toBe(
      "2026-12-07",
    );
  });

  it("turns with the day of the project's time zone, not with UTC's", async () => {
    // 21:30 UTC is half past six in the morning in Tokyo: the 9th is over there.
    await serve({ "raw_shop.orders": { read: "2026-12-09T21:30:00Z" } }, SHOP, {
      built: "2026-12-09T21:40:00Z",
    });
    const now = "2026-12-09T22:00:00Z";
    expect(await at(now, "Asia/Tokyo").read(ALL)).toEqual({
      today: "2026-12-10",
      through: "2026-12-09",
    });
    expect(await at(now).read(ALL)).toEqual({
      today: "2026-12-09",
      through: "2026-12-08",
    });
    expect(dayIn(new Date("2026-03-01T02:00:00Z"), "America/New_York")).toBe(
      "2026-02-28",
    );
  });

  it("compiles a coming day as it will be once its load has passed", async () => {
    expect(await daysAhead("2027-01-01").read(ALL)).toEqual({
      today: "2027-01-01",
      through: "2026-12-31",
    });
  });
});

describe("what a reader learns of a source that is behind", () => {
  const late = async () => {
    await serve(
      {
        "raw_shop.orders": { read: "2026-12-09T02:00:00Z" },
        "raw_web.visits": { read: "2026-12-07T02:00:00Z" },
      },
      {
        "shop.orders": { reads: ["raw_shop.orders"] },
        "shop.returns": { reads: ["raw_shop.orders"] },
        "shop.refunds": { reads: ["raw_shop.orders"] },
        "shop.rate": { reads: ["raw_shop.orders", "raw_web.visits"] },
        "shop.secret_rate": { reads: ["raw_web.visits"], hidden: true },
        "web.visits": { reads: ["raw_web.visits"] },
      },
    );
    return at("2026-12-09T08:00:00Z");
  };

  it("gives the same day to a reader who may not see that source", async () => {
    const days = await late();
    const both = await days.read(ALL);
    const shop = await days.read({ datasets: new Set(["shop"]) });
    expect(shop.through).toBe(both.through);
    expect(shop.late?.["shop.rate"]).toBe(both.late?.["shop.rate"]);
  });

  it("names no metric of a dataset they may not see, no hidden one and no source", async () => {
    const days = await late();
    const shop = await days.read({ datasets: new Set(["shop"]) });
    expect(shop).toEqual({
      today: "2026-12-09",
      through: "2026-12-08",
      late: { "shop.rate": "2026-12-06" },
    });
    expect(await days.read({ datasets: new Set() })).toEqual({
      today: "2026-12-09",
      through: "2026-12-08",
    });
    // Naming one of another dataset does not open it; a page that draws a
    // hidden metric of a dataset they may see gets its day.
    const named = await days.read({
      datasets: new Set(["shop"]),
      named: ["web.visits", "shop.secret_rate"],
    });
    expect(named.late).toEqual({
      "shop.rate": "2026-12-06",
      "shop.secret_rate": "2026-12-06",
    });
  });
});
