import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { createOpsAction } from "./ops-action.js";
import type { DatasetCatalog } from "./query.js";
import { loadReverseEtlCatalog } from "./pipeline-catalog.js";
import { createRateLimiter } from "./rate-limit.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, reader);
const authorizer = createAuthorizer(cerbosUrl());

afterAll(async () => {
  await Promise.all([migrator.end(), writer.end(), reader.end()]);
});

it("shows only authorized sources and nested raw tables, and audits the read", async () => {
  const fixture = await seedCatalog(migrator);
  const viewer = person(["viewer"]);
  const admin = person(["admin"]);
  const none = person([]);
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
    authorizer,
    audit,
  });
  const tableId = `raw_table:${fixture.prefix}_private`;
  try {
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, datasets)
         values ($1, 'raw_table', 'raw', 'nested_private', array[$2::text])`,
      [tableId, fixture.finance],
    );
    await fixture.db.query(
      `insert into catalog_edge (child_id, parent_id, level, edge_type)
         values ($1, $2, 'table', 'child_table')`,
      [tableId, fixture.id.table],
    );
    await fixture.db.query(
      "update catalog_node set description = $2, attrs = attrs || jsonb_build_object('schedule','0 3 * * * UTC') where id = $1",
      [fixture.id.source, `See [[${fixture.id.margin}]].`],
    );
    const runId = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$2,'passed')",
      [runId, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,rows,status) select $1,'dlt_resource',s.name||'.'||r.name,now(),5,47,'passed' from catalog_node s,catalog_node r where s.id=$2 and r.id=$3",
      [runId, fixture.id.source, fixture.id.resource],
    );
    const olderRun = randomUUID();
    const unrelatedRun = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'load','manual',$3,'passed'),($2,'load','manual',$4,'passed')",
      [olderRun, unrelatedRun, fixture.gitSha, "0".repeat(40)],
    );
    await fixture.db.query(
      `insert into run_step(run_id,kind,name,started_at,wall_ms,status)
       select $1::uuid,'dlt_pipeline',name,'2025-01-01 01:00Z'::timestamptz,500,'passed'
         from catalog_node where id=$4
       union all select $2,'dlt_pipeline',name,'2025-01-01 02:00Z',500,'failed'
         from catalog_node where id=$4
       union all select $3,'dlt_pipeline',name,now(),500,'passed'
         from catalog_node where id=$4`,
      [olderRun, runId, unrelatedRun, fixture.id.source],
    );
    await fixture.db.query(
      `insert into run_step(run_id,kind,name,started_at,wall_ms,status)
       select $1,'dlt_resource',s.name||'.'||r.name,
              now()-step * interval '1 second',5,'passed'
         from catalog_node s,catalog_node r,generate_series(1,100) step
         where s.id=$2 and r.id=$3`,
      [runId, fixture.id.source, fixture.id.resource],
    );
    const visible = await service.catalogSources(viewer);
    expect(visible).toMatchObject({
      sources: [
        {
          id: fixture.id.source,
          resources: [
            { id: fixture.id.resource, tables: [{ id: fixture.id.table }] },
          ],
        },
      ],
      truncated: false,
    });
    const asAdmin = await service.catalogSources(admin);
    expect(JSON.stringify(visible)).not.toContain(tableId);
    expect(visible.sources[0]?.description).toBe("See another metric.");
    expect(JSON.stringify(asAdmin)).toContain(tableId);
    expect(visible.sources[0]?.history_visible).toBeFalsy();
    expect(visible.sources[0]?.execution).toBeUndefined();
    expect(visible.sources[0]?.resource_loads).toBeUndefined();
    expect(visible.sources[0]?.recent_runs).toBeUndefined();
    const currentRun = asAdmin.sources[0]?.recent_runs?.find(
      (entry) => entry.run_id === runId,
    );
    expect(currentRun).toMatchObject({
      resource_count: 101,
      loaded_rows: 47,
      status: "failed",
      duration_ms: 500,
    });
    expect(currentRun?.steps).toHaveLength(100);
    expect(asAdmin.sources[0]?.resource_loads?.[0]).toMatchObject({
      rows: 47,
      status: "passed",
    });
    expect(
      asAdmin.sources[0]?.resource_loads?.[0]?.last_received_at,
    ).toBeTruthy();
    expect(
      asAdmin.sources[0]?.recent_runs?.some(
        (entry) => entry.run_id === unrelatedRun,
      ),
    ).toBe(false);
    expect(asAdmin.sources[0]?.execution).toEqual({
      latest_status: "failed",
      last_success_at: "2025-01-01T01:00:00.500Z",
    });
    expect(asAdmin.sources[0]?.refresh_schedules).toBeUndefined();
    expect(asAdmin.sources[0]?.schedule).toBe("0 3 * * * UTC");
    expect(asAdmin.sources[0]?.history).toHaveLength(100);
    expect(asAdmin.sources[0]?.history?.every((entry) => entry.resource)).toBe(
      true,
    );
    expect(asAdmin.sources[0]?.history).toContainEqual(
      expect.objectContaining({ run_id: runId, rows: 47 }),
    );
    expect(await service.catalogSources(none)).toEqual({
      sources: [],
      truncated: false,
      can_start_run: false,
    });
    expect(
      (
        await migrator.query(
          "select decision, status from audit_event where principal_id = $1 and resource_id = 'sources'",
          [viewer.id],
        )
      ).rows,
    ).toEqual([{ decision: "allow", status: "ok" }]);
    // A source's owner is free text: an address reaches a browser session and
    // never this connector, and a team handle reaches both.
    const browser = {
      ...viewer,
      via: "browser" as const,
      connection: { kind: "session" as const, id: "source-owner" },
    };
    for (const [owner, told] of [
      ["Jane <jane@example.com>", undefined],
      ["jane@example.com", undefined],
      ["@acme/data", "@acme/data"],
      ["Data team (@acme)", "Data team (@acme)"],
    ] as const) {
      await fixture.db.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('owner',$2::text) where id=$1",
        [fixture.id.source, owner],
      );
      expect((await service.catalogSources(viewer)).sources[0]?.owner).toBe(
        told,
      );
      expect((await service.catalogSources(browser)).sources[0]?.owner).toBe(
        owner,
      );
    }
  } finally {
    await fixture.remove();
    await migrator.query(
      "delete from audit_event where principal_id = any($1::text[])",
      [[viewer.id, admin.id, none.id]],
    );
  }
});

it("requires every source dataset for each sync and shows only examples anonymously", async () => {
  const fixture = await seedCatalog(migrator);
  const viewer = person(["viewer"]);
  const operator = person(["viewer", "ops_reader"]);
  const admin = person(["admin"]);
  const none = person([]);
  const anonymous = anonymousPrincipal(
    { version: 1, roles: ["viewer"] },
    "browser",
  );
  const ids: string[] = [];
  const ops = createOpsAction({
    authorizer,
    audit,
    limiter: createRateLimiter(reader),
  });
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit: {
      ...audit,
      record: (row) => {
        ids.push(row.requestId);
        return audit.record(row);
      },
    },
    reverseEtl: {
      definitionDigest: "a".repeat(64),
      syncs: [
        {
          name: "sales_updates",
          model: "model.shop.sales",
          trigger: "after_publish",
          datasets: [fixture.sales],
          example: false,
        },
        {
          name: "profit_updates",
          model: "model.shop.profit",
          trigger: "manual",
          datasets: [fixture.sales, fixture.finance],
          example: false,
        },
        {
          name: "inventory_example",
          model: "model.shop.inventory",
          trigger: "manual",
          datasets: [fixture.sales],
          example: true,
        },
      ],
    },
  });
  const shown = async (principal: typeof viewer) => {
    const browser = { ...principal, via: "browser" as const };
    const requestId = randomUUID();
    ids.push(requestId);
    const result = await service.catalogSyncs(browser, () =>
      ops({ principal: browser, requestId }, "read", "sync_list", () =>
        Promise.resolve(
          new Set(
            principal.id === operator.id
              ? ["sales_updates", "profit_updates"]
              : ["sales_updates"],
          ),
        ),
      ),
    );
    for (const entry of result.syncs) {
      if (entry.name === "sales_updates") {
        expect(entry.execution).toEqual({
          latest_status: "queued",
          last_success_at: "2025-01-01T04:00:01.000Z",
        });
        expect(entry.history).toHaveLength(25);
        expect(entry.history?.[0]).toMatchObject({
          status: "queued",
          mode: "send",
          rows: null,
        });
        expect(entry.history?.[1]).toMatchObject({
          status: "passed",
          mode: "discard_preview",
        });
        expect(entry.history?.some((request) => request.mode === "run")).toBe(
          false,
        );
      } else {
        expect(entry.history).toEqual([]);
        expect(entry.execution).toBeUndefined();
      }
    }
    return result.syncs.map((entry) => entry.name);
  };
  try {
    for (const [mode, digest, requested, finished] of [
      ["run", "a", "2025-01-01T04:00:00Z", "2025-01-01T04:00:01Z"],
      ["run", "b", "2025-01-01T05:00:00Z", "2025-01-01T05:00:01Z"],
      ["discard", "a", "2025-01-01T06:00:00Z", "2025-01-01T06:00:01Z"],
    ] as const) {
      const runId = randomUUID();
      await fixture.db.query(
        "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'sync','manual',$2,'passed',$3,$4)",
        [runId, fixture.gitSha, requested, finished],
      );
      await fixture.db.query(
        "insert into job_request(job,trigger,args,requested_by,requested_at,run_id) values('sync','manual',$1,'scheduler',$2,$3)",
        [
          {
            sync_name: "sales_updates",
            definition_digest: digest.repeat(64),
            source_run_id: randomUUID(),
            mode,
            ...(mode === "discard"
              ? { failed_run_id: randomUUID(), dry_run: true }
              : {}),
          },
          requested,
          runId,
        ],
      );
    }
    await fixture.db.query(
      `insert into job_request(job,trigger,args,requested_by,requested_at)
       select 'sync','manual',jsonb_build_object('sync_name','sales_updates','definition_digest',$1::text,
                      'source_run_id',gen_random_uuid(),'mode','preview'),
              'scheduler','2025-01-01 05:30Z'::timestamptz + step * interval '1 second'
         from generate_series(1,24) step`,
      ["a".repeat(64)],
    );
    for (const digest of ["a", "b"])
      await fixture.db.query(
        "insert into job_request(job,trigger,args,requested_by) values('sync','manual',jsonb_build_object('sync_name','sales_updates','definition_digest',$1::text,'source_run_id',$2::text),'scheduler')",
        [digest.repeat(64), randomUUID()],
      );
    expect(await shown(viewer)).toEqual(["inventory_example"]);
    expect(await shown(operator)).toEqual([
      "sales_updates",
      "inventory_example",
    ]);
    expect(await shown(admin)).toEqual(["sales_updates", "inventory_example"]);
    expect(await shown(anonymous)).toEqual(["inventory_example"]);
    expect(await shown(none)).toEqual([]);
  } finally {
    await fixture.remove();
    await migrator.query(
      "delete from query_rate where principal_id = any($1::text[])",
      [[viewer.id, operator.id, admin.id, none.id]],
    );
    await migrator.query(
      "delete from audit_event where request_id = any($1::uuid[])",
      [ids],
    );
  }
});

it("shows pinned synthetic delivery history without a live sync or operations access", async () => {
  const fixture = await seedCatalog(migrator);
  const anonymous = anonymousPrincipal(
    { version: 1, roles: ["viewer"] },
    "browser",
  );
  const names = ["customer_marketing_preferences", "variant_grades"];
  const definitions = loadReverseEtlCatalog(
    ".",
    false,
    names.map((name) => ({
      name,
      model: "model.shop.orders",
      trigger: "after_publish",
      datasets: [fixture.sales],
    })),
  );
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: fixture.datasetCatalog,
    authorizer,
    audit,
    reverseEtl: definitions,
  });
  try {
    const response = await service.catalogSyncs(anonymous, () => {
      throw new Error("Synthetic deliveries do not need operations access");
    });
    expect(response.syncs.map((sync) => sync.name)).toEqual(names);
    for (const sync of response.syncs) {
      expect(sync.example).toBe(true);
      expect(sync.history).toHaveLength(4);
      expect(
        sync.history?.some(
          (record) => record.status === "passed" && (record.rows ?? 0) > 0,
        ),
      ).toBe(true);
      expect(
        sync.history?.some(
          (record) => record.status === "failed" && record.rows === 0,
        ),
      ).toBe(true);
      expect(sync.execution?.latest_status).toBe(sync.history?.[0]?.status);
      expect(sync.execution?.last_success_at).toMatch(/^2026-11-2[4-6]T/);
    }
    const denied = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      catalog: fixture.datasetCatalog,
      authorizer,
      audit,
      reverseEtl: loadReverseEtlCatalog(".", false, [
        {
          name: "customer_marketing_preferences",
          model: "model.shop.orders",
          trigger: "after_publish",
          datasets: [fixture.sales, fixture.finance],
        },
      ]),
    });
    expect(await denied.catalogSyncs(anonymous)).toEqual({ syncs: [] });
    expect(loadReverseEtlCatalog(".", false, [])).toEqual({ syncs: [] });
  } finally {
    await fixture.remove();
  }
});

it("tells only a signed-in person who may read load history of a source that never loaded", async () => {
  const fixture = await seedCatalog(migrator);
  const never = `never_${fixture.prefix}`;
  const unused = `unused_${fixture.prefix}`;
  const hidden = `hidden_${fixture.prefix}`;
  const viewer = person(["viewer"]);
  const admin = person(["admin"]);
  const operator = person(["ops_reader"]);
  const none = person([]);
  const impersonated = {
    ...person(["admin"]),
    impersonation: {
      id: randomUUID(),
      actor_person_id: randomUUID(),
      actor_session_id: randomUUID(),
      expires_at: new Date(Date.now() + 900_000).toISOString(),
    },
  };
  const service = serviceOf(fixture);
  // The access audit path of an impersonated read has its own tests.
  const accepting = {
    ...audit,
    record: () => Promise.resolve(),
    recordAll: () => Promise.resolve(),
  } as typeof audit;
  try {
    await fixture.db.query(
      `insert into catalog_node (id, kind, layer, name, description, datasets, attrs) values
         ('source:'||$1,'source','source',$1,'Card payments.','{}','{"loaded":false,"owner":"@acme/data"}'),
         ('source:'||$2,'source','source',$2,'Payroll.','{}','{"loaded":true}'),
         ('source:'||$3,'source','source',$3,'Trial.','{}','{"loaded":false,"hidden":true}')`,
      [never, unused, hidden],
    );
    for (const told of [admin, operator]) {
      const answer = await service.catalogSources(told);
      const names = answer.sources.map((entry) => entry.name);
      expect(names).toContain(never);
      const shown = answer.sources.map((entry) => entry.label ?? entry.name);
      expect(shown).toEqual(
        [...shown].sort((left, right) => left.localeCompare(right, "en")),
      );
      const entry = answer.sources.find(({ name }) => name === never);
      expect(entry).toMatchObject({
        description: "Card payments.",
        owner: "@acme/data",
        resources: [],
        freshness: { state: "never", last_success_at: null },
      });
      // One that loaded and feeds nothing holds rows nobody was given.
      expect(JSON.stringify(answer)).not.toContain(unused);
      expect(JSON.stringify(answer)).not.toContain(hidden);
    }
    // A source beside it whose every dataset has a row rule keeps its loads.
    const ruled = await serviceOf(fixture, {
      rowRules: (() => [{}]) as unknown as DatasetCatalog["rowRules"],
    }).catalogSources(admin);
    const beside = ruled.sources.find(({ id }) => id === fixture.id.source);
    expect(beside).toBeDefined();
    expect(beside?.history_visible).toBeFalsy();
    expect(beside).not.toHaveProperty("freshness");
    expect(ruled.sources.some(({ name }) => name === never)).toBe(true);
    const anonymous = anonymousPrincipal(
      { version: 1, roles: ["viewer"] },
      "browser",
    );
    const machine = { ...person(["admin"]), kind: "service_account" as const };
    const refusing = {
      ...authorizer,
      authorize: ((caller, action, resources) =>
        resources[0]?.id === "source_history"
          ? Promise.resolve(resources.map(() => false))
          : authorizer.authorize(
              caller,
              action,
              resources,
            )) as typeof authorizer.authorize,
    };
    const outside = [
      ["a viewer", viewer, service],
      ["no role", none, service],
      ["a service account", machine, serviceOf(fixture, { audit: accepting })],
      [
        "an impersonated admin",
        impersonated,
        serviceOf(fixture, { audit: accepting }),
      ],
      ["a visitor", anonymous, service],
      [
        "a visitor of the open demo",
        anonymous,
        serviceOf(fixture, { allowAnonymousModelPaths: true }),
      ],
      [
        "an admin refused load history",
        admin,
        serviceOf(fixture, { authorizer: refusing }),
      ],
    ] as const;
    const read = async () => {
      const answers = new Map<string, string>();
      for (const [who, caller, from] of outside)
        answers.set(
          who,
          JSON.stringify(
            await from.catalogSources(caller, { day: "2026-12-18" }),
            // The moment of the read is the one thing that differs by itself.
            (key, value: unknown) =>
              key === "generated_at" ? undefined : value,
          ),
        );
      return answers;
    };
    const withThem = await read();
    await fixture.db.query(
      "delete from catalog_node where name = any($1::text[])",
      [[never, unused, hidden]],
    );
    // Not a name, a count or a flag of any answer changes with them gone.
    expect(withThem).toEqual(await read());
    // A decision that cannot be made lists nothing in part.
    const failing = {
      ...authorizer,
      authorize: ((caller, action, resources) =>
        resources[0]?.id === "source_history"
          ? Promise.reject(new Error("no decision"))
          : authorizer.authorize(
              caller,
              action,
              resources,
            )) as typeof authorizer.authorize,
    };
    await expect(
      serviceOf(fixture, { authorizer: failing }).catalogSources(admin),
    ).rejects.toThrow();
  } finally {
    await fixture.remove();
    await migrator.query(
      "delete from audit_event where principal_id = any($1::text[])",
      [[viewer.id, admin.id, operator.id, none.id]],
    );
  }
});

function serviceOf(
  fixture: Awaited<ReturnType<typeof seedCatalog>>,
  more: {
    audit?: typeof audit;
    authorizer?: typeof authorizer;
    allowAnonymousModelPaths?: boolean;
    rowRules?: DatasetCatalog["rowRules"];
  } = {},
) {
  const { rowRules, ...rest } = more;
  return createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: { ...fixture.datasetCatalog, rowRules: rowRules ?? (() => []) },
    authorizer,
    audit,
    ...rest,
  });
}
