import { afterAll, expect, it } from "vitest";
import pg from "pg";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import type { Principal } from "../access/principal.js";
import { AnfraQueueTimeout } from "../semantic/engine.js";
import { readFileSync } from "node:fs";
import { WARM_ACCOUNT_PREFIX } from "../semantic/query-admission.js";
import { createRateLimiter, QUERY_RATE_LIMIT } from "./rate-limit.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { seedCatalog } from "../../test/catalog-fixture.js";
import { createSearchService } from "./search.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const preview: Principal = {
  kind: "service_account",
  id: "report_preview",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: "sa:report_preview",
  connection: {
    kind: "key_pair",
    id: "preview-key",
    expiresAt: Date.now() / 1000 + 600,
  },
};
async function used(principal: Principal, count: number, bucket = "query") {
  await pool.query(
    "insert into query_rate (principal_kind,principal_id,window_start,count,bucket) values ($1,$2,to_timestamp(floor(extract(epoch from now()) / 60) * 60),$3,$4) on conflict (bucket,principal_kind,principal_id,window_start) do update set count=excluded.count",
    [principal.kind, principal.id, count, bucket],
  );
}
// The answer warm-up's own account (answer-warm-up.ts warmPrincipal): the
// service account schema refuses this prefix to every declared account.
const warm: Principal = {
  kind: "service_account",
  id: "answer_warm_up_0123456789abcdef",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};
const counted = async (principal: Principal, bucket = "query") =>
  (
    await pool.query<{ count: number }>(
      "select coalesce(sum(count), 0)::int as count from query_rate where principal_kind = $1 and principal_id = $2 and bucket = $3",
      [principal.kind, principal.id, bucket],
    )
  ).rows[0]?.count;
afterAll(async () => {
  await pool.query("delete from query_rate where principal_id = any($1)", [
    ["report_preview", "preview-allowance-other", warm.id, "answer_warm_upx"],
  ]);
  await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
});
it("keeps a preview token's search at the ordinary limit", async () => {
  const fixture = await seedCatalog(migrator);
  const service = createSearchService({
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    catalog: fixture.datasetCatalog,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool),
    embedder: null,
  });
  try {
    await used(preview, 60);
    await expect(
      service.search(preview, { query: "orders" }),
    ).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
    });
  } finally {
    await fixture.remove();
    await migrator.query("delete from audit_event where principal_id = $1", [
      preview.id,
    ]);
  }
});
it("gives only a preview key pair with one role its bounded query allowance", async () => {
  const limiter = createRateLimiter(pool);
  await used(preview, 60);
  expect((await limiter.peek(preview, "query", "dataset_query")).allowed).toBe(
    true,
  );
  expect((await limiter.take(preview, "query", "dataset_query")).allowed).toBe(
    true,
  );
  await used(preview, 599);
  expect((await limiter.peek(preview, "query", "dataset_query")).allowed).toBe(
    true,
  );
  expect((await limiter.take(preview, "query", "dataset_query")).allowed).toBe(
    true,
  );
  expect((await limiter.peek(preview, "query", "dataset_query")).allowed).toBe(
    false,
  );
  expect(await limiter.take(preview, true, "dataset_query")).toMatchObject({
    allowed: false,
    first: true,
  });
  await used(preview, 120, "ops_request");
  expect((await limiter.take(preview, "ops_request")).allowed).toBe(false);
});
it("keeps the existing quota for people, anonymous, other accounts and other credentials", async () => {
  const limiter = createRateLimiter(pool);
  const others: Principal[] = [
    { ...preview, kind: "person" },
    { ...preview, kind: "anonymous" },
    { ...preview, id: "preview-allowance-other" },
    { ...preview, connection: { kind: "api_key", id: "preview-key" } },
    { ...preview, connection: undefined },
    { ...preview, roles: ["viewer", "finance_viewer"] },
  ];
  for (const principal of others) {
    await used(principal, 60);
    expect(
      (await limiter.peek(principal, "query", "dataset_query")).allowed,
    ).toBe(false);
    expect(
      (await limiter.take(principal, "query", "dataset_query")).allowed,
    ).toBe(false);
  }
  const explicit = createRateLimiter(pool, { limit: 3, windowSeconds: 60 });
  await used(preview, 3);
  expect((await explicit.take(preview, "query", "dataset_query")).allowed).toBe(
    false,
  );
});
it("keeps sixty anonymous reads and the first-refusal contract outside demo admission", async () => {
  const principal: Principal = {
    ...preview,
    kind: "anonymous",
    id: "preview-allowance-other",
  };
  const limiter = createRateLimiter(pool);
  await pool.query(
    "delete from query_rate where principal_kind=$1 and principal_id=$2",
    [principal.kind, principal.id],
  );
  for (let index = 0; index < 60; index++)
    expect(await limiter.take(principal)).toEqual({ allowed: true });
  expect((await limiter.peek(principal)).allowed).toBe(false);
  const retryAfter: unknown = expect.any(Number);
  expect(await limiter.take(principal, true)).toMatchObject({
    allowed: false,
    first: true,
    retryAfter,
  });
  expect(await limiter.take(principal, true)).toMatchObject({
    allowed: false,
    first: false,
  });
});

it("distinguishes a cancelled queue waiter from an engine deadline", () => {
  const abort = new AbortController();
  abort.abort();
  expect(new AnfraQueueTimeout(abort.signal).cancelled).toBe(true);
  expect(new AnfraQueueTimeout(AbortSignal.timeout(30_000)).cancelled).toBe(
    false,
  );
});

it("lets only the warm-up's own account query uncounted, and counts its other buckets", async () => {
  const limiter = createRateLimiter(pool, QUERY_RATE_LIMIT, {
    warmUncounted: true,
  });
  // Past the limit already: the warm account's queries still pass, and add nothing.
  await used(warm, 60);
  expect((await limiter.peek(warm, "query", "dataset_query")).allowed).toBe(
    true,
  );
  expect((await limiter.take(warm, "query", "dataset_query")).allowed).toBe(
    true,
  );
  expect((await limiter.take(warm)).allowed).toBe(true);
  expect(await counted(warm)).toBe(60);
  // Any other bucket is counted and refused as for any account.
  await used(warm, 120, "ops_request");
  expect((await limiter.take(warm, "ops_request")).allowed).toBe(false);
  expect(await counted(warm, "ops_request")).toBe(121);
  // The same id as another kind, and a name beside the prefix, are counted.
  const lookalikes: Principal[] = [
    { ...warm, kind: "person" },
    { ...warm, id: "answer_warm_upx" },
  ];
  for (const principal of lookalikes) {
    await used(principal, 60);
    expect(
      (await limiter.peek(principal, "query", "dataset_query")).allowed,
    ).toBe(false);
    expect(
      (await limiter.take(principal, "query", "dataset_query")).allowed,
    ).toBe(false);
  }
  // A limiter that does not turn it on, as the API key and download ones,
  // counts the warm account too.
  expect((await createRateLimiter(pool).take(warm)).allowed).toBe(false);
  expect(await counted(warm)).toBe(61);
});

it("refuses the warm-up's reserved prefix to a project's service account", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL(
        "../access/schemas/service_accounts.schema.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { items: { properties: { name: { pattern: string } } } };
  const name = new RegExp(schema.items.properties.name.pattern, "u");
  expect(name.test(warm.id)).toBe(false);
  expect(name.test(`${WARM_ACCOUNT_PREFIX}x`)).toBe(false);
  expect(name.test("answer_warm_upx")).toBe(true);
});
