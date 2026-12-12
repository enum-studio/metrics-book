import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { warmPageOrder } from "./answer-warm-up.js";

// The warm-up's page order on real Postgres, read as the api_rw role reads
// it: the heaviest page by its reads' engine time first. The most viewed
// pages after those are proved in answer-warm-up.test.ts.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id like 'warm-order%' or principal_id like 'answer\\_warm\\_up\\_warm-order%'",
  );
  await pool.end();
  await migrator.end();
});

/** One page read: its page's audit row and a row per query, sharing a request. */
async function read(
  path: string,
  queryMs: number[],
  ago = "1 hour",
  who = "warm-order",
  pageRows = 1,
) {
  const request = randomUUID();
  await migrator.query(
    `insert into audit_event(principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, status, at)
     select 'person', $4, 'browser', $1, 'view', 'page', $2, 'allow', 'ok', now() - $3::interval
       from generate_series(1, $5::int)`,
    [request, `page:${path}`, ago, who, pageRows],
  );
  for (const ms of queryMs)
    await migrator.query(
      `insert into audit_event(principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, status, duration_ms, at)
       values ('person', $4, 'browser', $1, 'query', 'dataset', 'sales', 'allow', 'ok', $2, now() - $3::interval)`,
      [request, ms, ago, who],
    );
}

it("reads the heaviest page first by its reads' engine time, and every other page after", async () => {
  const run = randomUUID().slice(0, 8);
  const [light, heavy, viewed, quiet, old] = [
    "light",
    "heavy",
    "viewed",
    "quiet",
    "old",
  ].map((name) => `warm-order-${run}/${name}`) as [
    string,
    string,
    string,
    string,
    string,
  ];
  // Heavy: one cold read of 3 s across its queries, then cheap warm ones.
  await read(heavy, [1500, 900, 600]);
  for (let at = 0; at < 3; at += 1) await read(heavy, [5, 5]);
  await read(light, [200, 100]);
  await read(light, [250]);
  // A read older than 7 days counts for nothing.
  await read(old, [60000], "8 days");
  // The warm-up's own reads wait behind everyone: they count for nothing.
  await read(quiet, [60000], "1 hour", "answer_warm_up_warm-order");
  // A request that audits its page twice counts its queries once: 270 ms,
  // under light's 90th percentile of 295 ms; counted twice it would lead.
  await read(viewed, [150, 120], "1 hour", "warm-order", 2);
  const order = await warmPageOrder(pool, [quiet, old, viewed, light, heavy]);
  expect(order.slice(0, 3)).toEqual([heavy, light, viewed]);
  expect(order).toHaveLength(5);
  expect(new Set(order)).toEqual(new Set([quiet, old, viewed, light, heavy]));
});
