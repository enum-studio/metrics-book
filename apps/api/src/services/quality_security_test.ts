import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  BUILD,
  INSERT_QUALITY_SCORE,
  qualityCheck,
  qualityKey,
  qualityValues,
  seedQuality,
} from "../../test/quality-fixture.js";
import {
  body,
  build,
  from,
  pool as sessionPool,
  signIn,
} from "../../test/service-account.js";
import { createAuthorizer } from "../access/authorize.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  createQualityService,
  encodeCursor,
  type QualityKind,
} from "./quality.js";
import { visibleDatasets } from "./visibility.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const authorizer = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const TABLES = ["quality_score", "quality_score_day", "quality_project_day"];
let fixture: Fixture;

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(() => fixture.remove());
afterAll(() =>
  Promise.all([migrator.end(), auditPool.end(), api.end(), jobs.end()]),
);

const service = () =>
  createQualityService({
    pool: fixture.pool,
    authorizer,
    catalog: fixture.datasetCatalog,
    audit,
  });

async function refusal(answer: Promise<unknown>) {
  const error: unknown = await answer.then(
    () => {
      throw new Error("expected a refusal");
    },
    (cause: unknown) => cause,
  );
  if (!(error instanceof Error)) throw error;
  return JSON.stringify({
    ...Object.fromEntries(Object.entries(error)),
    message: error.message,
  });
}

/** Runs as one role in a transaction that is always rolled back. */
async function asRole<T>(
  role: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await role.connect();
  try {
    await client.query("begin");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

it("refuses both routes without a credential and validates their input", async () => {
  const session = build([]);
  const cookie = await signIn(session, ["admin"]);
  const app = createApp({
    pool: sessionPool,
    gitSha: "3b5aa24".padEnd(40, "0"),
    logger,
    auth: session.auth,
    quality: service(),
  });
  for (const path of [
    "/api/v1/quality",
    "/api/v1/quality?type=metric",
    `/api/v1/quality/metric/${qualityKey(fixture.id.netSales)}`,
  ]) {
    const anonymous = await from(app, path);
    expect(anonymous.status, path).toBe(401);
    const answer = await body(anonymous);
    expect(answer, path).not.toHaveProperty("gaps");
    expect(answer, path).not.toHaveProperty("score");
  }
  const answered = await from(app, "/api/v1/quality", { headers: { cookie } });
  expect(answered.status).toBe(200);
  expect(answered.headers.get("cache-control")).toBe("no-store");
  expect(await body(answered)).toMatchObject({ gaps: [], next_cursor: null });
  for (const path of [
    "/api/v1/quality?limit=201",
    "/api/v1/quality?limit=0",
    "/api/v1/quality?limit=05",
    "/api/v1/quality?who=agent",
    "/api/v1/quality?type=report",
    "/api/v1/quality?cursor=forged",
    // A cursor key the path would refuse: a NUL is invalid input, not a 503.
    `/api/v1/quality?cursor=${encodeCursor({ gain: "1", kind: "metric", key: "a\u0000b" })}`,
    `/api/v1/quality?cursor=${encodeCursor({ gain: "1", kind: "metric", key: "a/b" })}`,
    "/api/v1/quality?unknown=1",
    "/api/v1/quality/report/x",
    "/api/v1/quality/metric/a%20b",
    "/api/v1/quality/metric/a?x=1",
  ]) {
    const refused = await from(app, path, { headers: { cookie } });
    expect(refused.status, path).toBe(400);
    expect((await body(refused)).error, path).toBe("invalid_input");
  }
});

describe("visibility", () => {
  beforeEach(async () => {
    await seedQuality(fixture, [
      {
        kind: "metric",
        key: qualityKey(fixture.id.netSales),
        area: "Sales",
        weight: 1,
        score: 40,
        checks: [qualityCheck("Definition", 10, 0)],
      },
      {
        kind: "metric",
        key: qualityKey(fixture.id.margin),
        area: "Finance",
        weight: 1,
        score: 10,
        checks: [qualityCheck("Definition", 40, 0)],
      },
      {
        kind: "dataset",
        key: qualityKey(fixture.id.financeDataset),
        weight: 2,
        score: 10,
        checks: [qualityCheck("Description", 50, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martFinance),
        weight: 1,
        score: 10,
        checks: [qualityCheck("Grain", 45, 0)],
      },
      {
        kind: "model",
        key: qualityKey(fixture.id.martSales),
        weight: 1,
        score: 60,
        checks: [qualityCheck("Grain", 5, 0)],
      },
      {
        kind: "source",
        key: qualityKey(fixture.id.table),
        weight: 1,
        score: 60,
        checks: [qualityCheck("Description", 5, 0)],
      },
    ]);
  });

  it("leaves a resource the catalog hides out of the gaps and areas, and answers it like a missing one", async () => {
    const viewer = person(["viewer"], "quality-test-");
    const seen = await visibleDatasets(
      authorizer,
      fixture.datasetCatalog,
      viewer,
    );
    expect(seen).toContain(fixture.sales);
    expect(seen).not.toContain(fixture.finance);

    const quality = service();
    const answer = await quality.overview(viewer);
    const named = (kind: QualityKind, id: string) =>
      `${kind}:${qualityKey(id)}`;
    const listed = answer.gaps.map(
      ({ resource }) => `${resource.kind}:${resource.key}`,
    );
    expect(listed.sort()).toEqual(
      [
        named("metric", fixture.id.netSales),
        named("model", fixture.id.martSales),
        named("source", fixture.id.table),
      ].sort(),
    );
    expect(answer.areas.map(({ area }) => area)).toEqual(["Sales"]);
    const text = JSON.stringify(answer);
    for (const hidden of [
      fixture.id.margin,
      fixture.id.martFinance,
      fixture.id.financeDataset,
    ])
      expect(text).not.toContain(qualityKey(hidden));

    const missing = await refusal(
      quality.resource(viewer, { kind: "metric", key: "sales.missing" }),
    );
    expect(JSON.parse(missing)).toMatchObject({
      status: 404,
      code: "node_not_found",
    });
    for (const [kind, id] of [
      ["metric", fixture.id.margin],
      ["model", fixture.id.martFinance],
      ["dataset", fixture.id.financeDataset],
      // A visible node asked for as another kind is not that resource.
      ["dataset", fixture.id.netSales],
    ] as const)
      expect(
        await refusal(quality.resource(viewer, { kind, key: qualityKey(id) })),
        id,
      ).toBe(missing);

    // A model AML hides is hidden from everyone, as the catalog hides it.
    await fixture.db.query(
      "update catalog_node set attrs = attrs || '{\"hidden\":true}' where id = $1",
      [fixture.id.martSales],
    );
    const admin = person(["admin"], "quality-test-");
    expect(
      await refusal(
        quality.resource(admin, {
          kind: "model",
          key: qualityKey(fixture.id.martSales),
        }),
      ),
    ).toBe(missing);
    expect(
      (await quality.overview(admin)).gaps.map(({ resource }) => resource.key),
    ).not.toContain(qualityKey(fixture.id.martSales));
  });

  it("ranks a resource only among the resources of its type the caller sees", async () => {
    const key = qualityKey(fixture.id.netSales);
    // The hidden finance metric now scores above the visible one.
    await fixture.db.query(
      "update quality_score set score = 90 where resource_kind = 'metric' and resource_key = $1",
      [qualityKey(fixture.id.margin)],
    );
    const quality = service();
    expect(
      await quality.resource(person(["viewer"], "quality-test-"), {
        kind: "metric",
        key,
      }),
    ).toMatchObject({ rank: 1, of: 1 });
    expect(
      await quality.resource(person(["admin"], "quality-test-"), {
        kind: "metric",
        key,
      }),
    ).toMatchObject({ rank: 2, of: 2 });
  });

  it("answers the project and type totals to a reader who sees no resource", async () => {
    await fixture.db.query(
      `insert into quality_project_day (day, score, documentation_score, type_scores, build_sha)
       values (current_date, 30, 20, $1, $2)`,
      [
        JSON.stringify({
          metric: { score: 25, documentation_score: 20, count: 2, poor: 2 },
        }),
        BUILD.a,
      ],
    );
    const nobody = createQualityService({
      pool: fixture.pool,
      authorizer: {
        ...authorizer,
        authorize: (_principal, _action, resources) =>
          Promise.resolve(resources.map(() => false)),
      },
      catalog: fixture.datasetCatalog,
      audit,
    });
    const answer = await nobody.overview(person(["viewer"], "quality-test-"));
    expect(answer.project).toMatchObject({ score: 30, band: "poor" });
    expect(answer.types.metric).toMatchObject({ score: 25, count: 2, poor: 2 });
    expect(answer.gaps).toEqual([]);
    expect(answer.areas).toEqual([]);
  });
});

describe("grants", () => {
  // Every role of the cluster but the table's owner, superusers and the
  // predefined pg_ roles, which a login role holds only by membership and
  // then shows up here under its own name.
  const rights = async (table: string) =>
    (
      await migrator.query<{ role: string; privilege: string }>(
        `select role.rolname as role, privilege
           from pg_roles as role
          cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) as privilege
          where not role.rolsuper and not starts_with(role.rolname, 'pg_')
            and role.oid <> (select relowner from pg_class where oid = $1::regclass)
            and (has_table_privilege(role.oid, $1::regclass, privilege)
              or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES')
                 then has_any_column_privilege(role.oid, $1::regclass, privilege) else false end)
          order by role.rolname, privilege`,
        [table],
      )
    ).rows.map(({ role, privilege }) => `${role} ${privilege}`);

  it.each(TABLES)(
    "gives %s exactly: api_rw reads, jobs_rw writes, backup_reader reads, and no other role anything",
    async (table) => {
      expect(await rights(table)).toEqual([
        "api_rw SELECT",
        "backup_reader SELECT",
        "jobs_rw DELETE",
        "jobs_rw INSERT",
        "jobs_rw SELECT",
        "jobs_rw UPDATE",
      ]);
    },
  );

  // Each statement is a literal; only its values take the probe's key.
  const WRITES: { sql: string; values: (key: string) => unknown[] }[] = [
    {
      sql: INSERT_QUALITY_SCORE,
      values: (key) =>
        qualityValues({ kind: "metric", key, weight: 1, score: 1 }),
    },
    {
      sql: "update quality_score set score = 2 where resource_key = $1",
      values: (key) => [key],
    },
    {
      sql: "delete from quality_score where resource_key = $1",
      values: (key) => [key],
    },
    {
      sql: `insert into quality_score_day (day, resource_kind, resource_key, score, documentation_score, weight)
            values (current_date, 'metric', $1, 1, 1, 1)`,
      values: (key) => [key],
    },
    {
      sql: "update quality_score_day set score = 2 where resource_key = $1",
      values: (key) => [key],
    },
    {
      sql: "delete from quality_score_day where resource_key = $1",
      values: (key) => [key],
    },
    {
      sql: `insert into quality_project_day (day, score, documentation_score, type_scores, build_sha)
            values (current_date - 5000, 1, 1, '{}', $1)`,
      values: () => [BUILD.a],
    },
    {
      sql: "update quality_project_day set score = 2 where day = current_date - 5000",
      values: () => [],
    },
    {
      sql: "delete from quality_project_day where day = current_date - 5000",
      values: () => [],
    },
  ];

  it("refuses api_rw every insert, update and delete", async () => {
    const key = `probe.${randomUUID()}`;
    for (const write of WRITES)
      await asRole(api, async (client) => {
        await expect(
          client.query(write.sql, write.values(key)),
          write.sql,
        ).rejects.toMatchObject({ code: "42501" });
      });
  });

  it("lets jobs_rw insert, update and delete all three tables", async () => {
    const key = `probe.${randomUUID()}`;
    await asRole(jobs, async (client) => {
      const counts: (number | null)[] = [];
      for (const write of WRITES)
        counts.push(
          (await client.query(write.sql, write.values(key))).rowCount,
        );
      expect(counts).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
    });
  });

  it("lets jobs_rw read which metrics have an owner, and nothing else of metric_owner", async () => {
    await asRole(jobs, async (client) => {
      await expect(
        client.query("select metric_key from metric_owner"),
      ).resolves.toBeDefined();
    });
    // A refused statement aborts the transaction: one role session each.
    for (const sql of [
      "select email from metric_owner",
      "select assigned_by from metric_owner",
      "select * from metric_owner",
      "delete from metric_owner",
    ])
      await asRole(jobs, async (client) => {
        await expect(client.query(sql), sql).rejects.toMatchObject({
          code: "42501",
        });
      });
  });
});
