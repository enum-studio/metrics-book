import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { person } from "../../test/catalog-fixture.js";
import { createRateLimiter } from "./rate-limit.js";

// The api's role, and a count of the statements it sends.
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const statements: string[] = [];
const query = pool.query.bind(pool) as (
  ...request: unknown[]
) => Promise<unknown>;
(pool as { query: unknown }).query = (...request: unknown[]) => {
  statements.push(String(request[0]));
  return query(...request);
};
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });

afterAll(async () => {
  await pool.end();
  await migrator.end();
});

const reader = () => person(["viewer"], "rate-");

it("counts concurrent takes together and allows exactly the limit, as takes one by one would", async () => {
  const limiter = createRateLimiter(pool, { limit: 60, windowSeconds: 3600 });
  const principal = reader();
  statements.length = 0;
  const taken = await Promise.all(
    Array.from({ length: 70 }, () => limiter.take(principal, true)),
  );
  expect(taken.filter((take) => take.allowed)).toHaveLength(60);
  const refused = taken.filter((take) => !take.allowed);
  expect(refused).toHaveLength(10);
  // The first refusal is reported once, as the 61st take alone would be.
  expect(refused.filter((take) => "first" in take && take.first)).toHaveLength(
    1,
  );
  for (const take of refused)
    expect(take).toMatchObject({ retryAfter: expect.any(Number) as number });
  // Every take is counted, refused ones included.
  const { rows } = await migrator.query<{ count: number }>(
    "select count from query_rate where principal_kind = 'person' and principal_id = $1 and bucket = 'query'",
    [principal.id],
  );
  expect(rows).toEqual([{ count: 70 }]);
  // Fewer round trips than takes: takes that waited went in together.
  const counts = statements.filter((sql) =>
    sql.includes("insert into query_rate"),
  );
  expect(counts.length).toBeLessThan(70);
  expect(counts.length).toBeGreaterThan(0);
});

it("keeps two readers' counts apart when they take at once", async () => {
  const limiter = createRateLimiter(pool, { limit: 3, windowSeconds: 3600 });
  const [first, second] = [reader(), reader()];
  const taken = await Promise.all(
    Array.from({ length: 8 }, (_, at) =>
      limiter.take(at % 2 === 0 ? first : second),
    ),
  );
  // Each reader asked four times: three allowed, one refused.
  for (const owner of [0, 1])
    expect(
      taken.filter((take, at) => at % 2 === owner && take.allowed),
    ).toHaveLength(3);
});

it("refuses the takes that waited behind a count that failed, and counts again after", async () => {
  const limiter = createRateLimiter(pool, { limit: 60, windowSeconds: 3600 });
  const principal = reader();
  // Hold the reader's counter row so the first count waits on its lock.
  await limiter.take(principal);
  const lock = await migrator.connect();
  try {
    await lock.query("begin");
    await lock.query(
      "select count from query_rate where principal_id = $1 for update",
      [principal.id],
    );
    const stalled = new pg.Pool({
      connectionString: roleUrl("api_rw"),
      statement_timeout: 300,
    });
    const deadlined = createRateLimiter(stalled, {
      limit: 60,
      windowSeconds: 3600,
    });
    try {
      const started = performance.now();
      const first = deadlined.take(principal);
      // Asked while the first count waits: it goes behind it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const behind = deadlined.take(principal);
      await expect(first).rejects.toThrow();
      await expect(behind).rejects.toThrow();
      // Refused with the first count, not after a statement of its own.
      expect(performance.now() - started).toBeLessThan(1000);
    } finally {
      await stalled.end();
    }
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  expect(await limiter.take(principal)).toEqual({ allowed: true });
  const { rows } = await migrator.query<{ count: number }>(
    "select count from query_rate where principal_id = $1",
    [principal.id],
  );
  // The two refused takes were never counted.
  expect(rows).toEqual([{ count: 2 }]);
});
