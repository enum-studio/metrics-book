import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type Fixture,
  person,
  seedCatalog,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { INPUT_BEHIND_HOURS, mergePageFreshness } from "./page-freshness.js";
import { createPageService } from "./pages.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

vi.setConfig({ testTimeout: 60_000 });

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const cerbos = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const principals: string[] = [];
let fixture: Fixture;
/** The run publish() served last. */
let served = "";

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
});
afterEach(async () => {
  await fixture.remove();
});
afterAll(async () => {
  await migrator.query(
    "delete from audit_event where principal_id = any($1::text[])",
    [principals],
  );
  await Promise.all([migrator.end(), auditPool.end(), api.end()]);
});

const caller = (roles: string[]) => {
  const principal = person(roles, "page-freshness-");
  principals.push(principal.id);
  return principal;
};
const hours = (count: number) =>
  new Date(Date.now() - count * 3_600_000).toISOString();
const metricName = (id: string) => id.slice("metric:".length);

/** A published run, a sales input loaded `loaded` ago, and a finance-only input only the margin metric reads. */
async function publish(loaded: string) {
  const { db, id, sales, finance } = fixture;
  const { rows } = await db.query<{ id: string }>(
    "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', $1, 'passed') returning id",
    [fixture.gitSha],
  );
  const run = rows[0]?.id;
  if (run === undefined) throw new Error("missing fixture run");
  await db.query(
    "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1::uuid,'publish','publish','2096-01-01T00:00:00Z',1,'passed',jsonb_build_object('run_id',$1::uuid))",
    [run],
  );
  served = run;
  const restricted = `raw_table:${fixture.prefix}.ledger`;
  await db.query(
    "insert into catalog_node (id,kind,layer,name,datasets,attrs) values ($1,'raw_table','raw','Finance ledger',array[$2::text],jsonb_build_object('freshness_run_id',$3::text,'ingested_at',$4::text))",
    [restricted, finance, run, hours(1)],
  );
  await db.query(
    "insert into catalog_edge (child_id,parent_id,level,edge_type) values ($1,$2,'table','depends_on')",
    [id.martFinance, restricted],
  );
  await db.query(
    "update catalog_node set attrs=attrs || jsonb_build_object('freshness_run_id',$2::text,'transformed_at',$3::text) where id = any($1::text[])",
    [[id.martSales, id.martFinance, id.stg], run, hours(2)],
  );
  await db.query(
    "update catalog_node set datasets=array[$3::text], attrs=attrs || jsonb_build_object('freshness_run_id',$2::text,'ingested_at',$4::text) where id=$1",
    [id.table, run, sales, loaded],
  );
  await db.query(
    "update catalog_node set datasets=array[$2::text] where id=any($1::text[])",
    [[id.stg, id.martSales], sales],
  );
  return restricted;
}

function services() {
  const catalogService = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer: cerbos,
    catalog: fixture.datasetCatalog,
    audit,
  });
  const [salesMetric, financeMetric] = [fixture.id.netSales, fixture.id.margin]
    .map(metricName)
    .map((name) => {
      const [dataset = "", metric = ""] = name.split(".");
      return { dataset, metric };
    });
  if (!salesMetric || !financeMetric) throw new Error("missing metrics");
  const pages: PageCatalog = {
    shell: {
      groups: [{ name: "Sales", pages: ["fresh"] }],
      filters: [],
      exports: [],
      csv: false,
    },
    pages: [
      {
        path: "fresh",
        title: "Fresh",
        subtitle: "",
        parent: null,
        subpages: [],
        tab: "Fresh",
        kind: "dashboard",
        layout_definition: STANDARD_LAYOUT,
        parameter: null,
        dimension: null,
        filters: [],
        exports: [],
        csv: false,
        audience: "everyone",
        sections: [
          {
            blocks: [
              { kpi_tiles: { metrics: [salesMetric] } },
              { chart: { metric: financeMetric } },
            ],
          },
        ],
      },
    ],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
  };
  const pageService = createPageService({
    pages,
    pool: api,
    authorizer: cerbos,
    catalog: fixture.datasetCatalog,
    catalogService,
    audit,
  });
  return { catalogService, pageService };
}

it("merges page freshness only over the metrics the viewer may see", async () => {
  const restricted = await publish(hours(1));
  const { catalogService, pageService } = services();
  const admin = caller(["admin"]);
  const viewer = caller(["viewer"]);
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);

  const all = await catalogService.pageDataFreshness(admin, both);
  expect(all?.inputs.map((input) => input.node_id).sort()).toEqual(
    [fixture.id.table, restricted].sort(),
  );

  // Asked directly for the hidden metric, the catalog still leaves its input out.
  const direct = await catalogService.pageDataFreshness(viewer, both);
  const page = await pageService.getPage(viewer, "fresh");
  for (const answer of [direct, page.data_freshness]) {
    expect(answer?.inputs.map((input) => input.node_id)).toEqual([
      fixture.id.table,
    ]);
    expect(JSON.stringify(answer)).not.toContain("Finance ledger");
    expect(JSON.stringify(answer)).not.toContain(restricted);
    expect(answer?.inputs[0]?.behind).toBe(false);
  }
  expect(page.sections.flatMap((section) => section.blocks)).toHaveLength(1);
  expect(
    (await catalogService.pageDataFreshness(viewer, [both[1] ?? ""])) ?? null,
  ).toBeNull();
  expect(
    (await pageService.getPage(admin, "fresh")).data_freshness?.inputs,
  ).toHaveLength(2);
});

it(`marks an input behind after ${String(INPUT_BEHIND_HOURS)} hours without a load`, async () => {
  await publish(hours(INPUT_BEHIND_HOURS + 1));
  const { pageService } = services();
  const page = await pageService.getPage(caller(["viewer"]), "fresh");
  expect(page.data_freshness?.inputs).toEqual([
    expect.objectContaining({ node_id: fixture.id.table, behind: true }),
  ]);
});

/** Another run is served, with no catalog job after it. */
async function serveWithoutCatalog(
  kind: "publish" | "rollback",
  at: string,
  target?: string,
) {
  const { rows } = await fixture.db.query<{ id: string }>(
    "insert into run (job, trigger, git_sha, status) values ($2, 'manual', $1, 'passed') returning id",
    [fixture.gitSha, kind === "publish" ? "records_refresh" : "rollback"],
  );
  const run = rows[0]?.id ?? "";
  await fixture.db.query(
    "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1::uuid,$2,$2,$3,1,'passed',jsonb_build_object('run_id',$4::text))",
    [run, kind, at, target ?? run],
  );
}

it("keeps the warning while a newer publish has no catalog job yet", async () => {
  await publish(hours(INPUT_BEHIND_HOURS + 1));
  const { pageService, catalogService } = services();
  const viewer = caller(["viewer"]);
  const before = (await pageService.getPage(viewer, "fresh")).data_freshness;
  expect(before?.inputs).toEqual([
    expect.objectContaining({ node_id: fixture.id.table, behind: true }),
  ]);

  await serveWithoutCatalog("publish", "2096-01-02T00:00:00Z");

  expect((await pageService.getPage(viewer, "fresh")).data_freshness).toEqual(
    before,
  );
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);
  expect(await catalogService.metricsBehind(viewer, both)).toEqual([
    metricName(fixture.id.netSales),
  ]);
});

it("keeps the last recorded dates when a rebuild fails or stops halfway", async () => {
  await publish(hours(INPUT_BEHIND_HOURS + 1));
  const { pageService } = services();
  const viewer = caller(["viewer"]);
  const before = (await pageService.getPage(viewer, "fresh")).data_freshness;
  expect(before?.inputs[0]?.behind).toBe(true);
  // One loaded and failed its build, one failed as it published, and one was
  // stopped with nothing after its load on record.
  for (const [status, ...steps] of [
    ["failed", ["dbt build", "dbt_build", "failed"]],
    ["failed", ["publish", "publish", "failed"]],
    ["running"],
  ] as const) {
    const { rows } = await fixture.db.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', $1, $2) returning id",
      [fixture.gitSha, status],
    );
    for (const [name, kind, outcome] of [
      ["shop", "dlt_pipeline", "passed"],
      ...steps,
    ])
      await fixture.db.query(
        "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1::uuid,$2,$3,'2096-01-02T00:00:00Z',1,$4,jsonb_build_object('run_id',$1::uuid))",
        [rows[0]?.id, name, kind, outcome],
      );
    expect((await pageService.getPage(viewer, "fresh")).data_freshness).toEqual(
      before,
    );
  }
});

it("warns with no load record, never with a newer build's dates, after a rollback", async () => {
  const older = await fixture.db.query<{ id: string }>(
    "insert into run (job, trigger, git_sha, status) values ('chain', 'manual', $1, 'passed') returning id",
    [fixture.gitSha],
  );
  const earlier = older.rows[0]?.id ?? "";
  await fixture.db.query(
    "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1::uuid,'publish','publish','2095-01-01T00:00:00Z',1,'passed',jsonb_build_object('run_id',$1::uuid))",
    [earlier],
  );
  await publish(hours(1));
  // A check by the newer run's load says nothing of the older run either.
  await fixture.db.query(
    "update catalog_node set attrs = attrs || jsonb_build_object('checked_at', $2::text) where id = $1",
    [fixture.id.table, hours(1)],
  );
  const { pageService } = services();
  const viewer = caller(["viewer"]);

  await serveWithoutCatalog("rollback", "2096-01-02T00:00:00Z", earlier);
  const unknown = (await pageService.getPage(viewer, "fresh")).data_freshness;
  expect(unknown).toMatchObject({ transformed_at: null, complete: false });
  expect(unknown?.inputs).toEqual([
    expect.objectContaining({
      node_id: fixture.id.table,
      loaded_at: null,
      behind: true,
    }),
  ]);
  expect(JSON.stringify(unknown)).not.toContain("ledger");
  expect(unknown?.inputs[0]).not.toHaveProperty("checked_at");

  // A build published since may be a partial one that still serves the older
  // run's rows, so the dates stay unknown until its catalog job.
  await serveWithoutCatalog("publish", "2096-01-02T12:00:00Z");
  expect((await pageService.getPage(viewer, "fresh")).data_freshness).toEqual(
    unknown,
  );

  // Back on the run the catalog recorded, its dates count again.
  await serveWithoutCatalog("rollback", "2096-01-03T00:00:00Z", served);
  expect(
    (await pageService.getPage(viewer, "fresh")).data_freshness?.inputs,
  ).toEqual([
    expect.objectContaining({ node_id: fixture.id.table, behind: false }),
  ]);
});

it("warns when the catalog recorded no load date at all", async () => {
  await publish(hours(1));
  await fixture.db.query(
    "update catalog_node set attrs = attrs - 'freshness_run_id' - 'ingested_at' - 'transformed_at' where id = any($1::text[])",
    [
      [
        fixture.id.martSales,
        fixture.id.martFinance,
        fixture.id.stg,
        fixture.id.table,
      ],
    ],
  );
  const { pageService } = services();
  const viewer = caller(["viewer"]);
  const page = await pageService.getPage(viewer, "fresh");
  expect(page.data_freshness?.inputs).toEqual([
    expect.objectContaining({
      node_id: fixture.id.table,
      loaded_at: null,
      behind: true,
    }),
  ]);
  expect(JSON.stringify(page.data_freshness)).not.toContain("ledger");
});

it("never counts a frozen input as behind, unless it has no load date", async () => {
  await publish(hours(INPUT_BEHIND_HOURS * 10));
  const { pageService, catalogService } = services();
  const viewer = caller(["viewer"]);
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);
  const mark = (change: string) =>
    fixture.db.query(
      `update catalog_node set attrs = ${change} where id = $1`,
      [fixture.id.table],
    );
  await mark(`attrs || '{"frozen": true}'::jsonb`);
  expect(
    (await pageService.getPage(viewer, "fresh")).data_freshness?.inputs,
  ).toEqual([
    expect.objectContaining({
      node_id: fixture.id.table,
      frozen: true,
      behind: false,
    }),
  ]);
  expect(await catalogService.metricsBehind(viewer, both)).toEqual([]);

  await mark("attrs - 'ingested_at'");
  expect(
    (await pageService.getPage(viewer, "fresh")).data_freshness?.inputs,
  ).toEqual([
    expect.objectContaining({ frozen: true, loaded_at: null, behind: true }),
  ]);
});

it("takes a source that was asked and had no new rows as up to date as of then", async () => {
  await publish(hours(INPUT_BEHIND_HOURS * 10));
  const { pageService, catalogService } = services();
  const viewer = caller(["viewer"]);
  const netSales = metricName(fixture.id.netSales);
  const record = (attrs: Record<string, unknown>, without = "") =>
    fixture.db.query(
      "update catalog_node set attrs = (attrs - $3::text) || $2::jsonb where id = $1",
      [fixture.id.table, JSON.stringify(attrs), without],
    );
  const read = async () => {
    const page = await pageService.getPage(viewer, "fresh");
    return {
      input: page.data_freshness?.inputs[0],
      complete: page.data_freshness?.complete,
      metrics: await catalogService.metricsBehind(viewer, [netSales]),
    };
  };
  // A read on record that brought nothing is no check: a load may have failed
  // since, or the resource asked nobody (catalog/freshness.py).
  await record({ read_at: hours(1) });
  const unchecked = await read();
  expect(unchecked.input).toMatchObject({ behind: true });
  expect(unchecked.input).not.toHaveProperty("checked_at");
  expect(unchecked.metrics).toEqual([netSales]);

  const checked = hours(1);
  await record({ checked_at: checked });
  const quiet = await read();
  expect(quiet.input).toMatchObject({ checked_at: checked, behind: false });
  expect(quiet.input?.loaded_at).toMatch(/Z$/u);
  expect(quiet.metrics).toEqual([]);

  // Never a row, and asked: its age is known, so nothing is missing.
  await record({}, "ingested_at");
  const never = await read();
  expect(never.input).toMatchObject({
    loaded_at: null,
    checked_at: checked,
    behind: false,
  });
  expect(never.metrics).toEqual([]);
  expect(never.complete).toBe(quiet.complete);

  // Not asked for too long either.
  await record({ checked_at: hours(INPUT_BEHIND_HOURS + 1) });
  expect(await read()).toMatchObject({
    input: { behind: true },
    metrics: [netSales],
  });

  // Neither time on record, as after a failed load.
  await record({}, "checked_at");
  expect(await read()).toMatchObject({
    input: { loaded_at: null, behind: true },
    complete: false,
    metrics: [netSales],
  });
});

it("orders and cuts a list by the time each input is up to date as of", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const input = (
    node_id: string,
    loaded_at: string | null,
    checked_at?: string,
  ) => ({
    node_id,
    label: node_id,
    loaded_at,
    source_updated_at: null,
    ...(checked_at !== undefined && { checked_at }),
  });
  const today = Array.from({ length: 22 }, (_, index) =>
    input(`raw:new_${String(index)}`, "2026-11-30T06:00:00Z"),
  );
  const merged = mergePageFreshness(
    ["metric:a.x"],
    new Map([
      [
        "metric:a.x",
        {
          transformed_at: null,
          inputs: [
            input("raw:quiet", "2026-01-10T00:00:00Z", "2026-11-30T07:00:00Z"),
            input("raw:never", null, "2026-11-30T07:00:00Z"),
            ...today,
            input("raw:late", "2026-11-20T00:00:00Z"),
            input(
              "raw:unasked",
              "2026-01-01T00:00:00Z",
              "2026-11-21T00:00:00Z",
            ),
            input("raw:unknown", null),
          ],
          complete: true,
        },
      ],
    ]),
    now,
  );
  expect(merged?.inputs.slice(0, 3).map(({ node_id }) => node_id)).toEqual([
    "raw:unknown",
    "raw:late",
    "raw:unasked",
  ]);
  expect(merged?.inputs.filter(({ behind }) => behind)).toHaveLength(3);
  // The two checked last are the ones a cut leaves out.
  expect(merged?.inputs).toHaveLength(24);
  expect(
    merged?.inputs.filter(({ node_id }) =>
      ["raw:quiet", "raw:never"].includes(node_id),
    ),
  ).toEqual([]);
});

it("keeps late and undated inputs in a cut list, and puts dated frozen ones last", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const input = (node_id: string, loaded_at: string | null, frozen?: true) => ({
    node_id,
    label: node_id,
    loaded_at,
    source_updated_at: null,
    ...(frozen && { frozen }),
  });
  const copies = Array.from({ length: 30 }, (_, index) =>
    input(`raw:old_${String(index)}`, "2025-01-01T00:00:00Z", true),
  );
  const today = Array.from({ length: 30 }, (_, index) =>
    input(`raw:new_${String(index)}`, "2026-11-30T06:00:00Z"),
  );
  const merged = mergePageFreshness(
    ["metric:a.x"],
    new Map([
      [
        "metric:a.x",
        {
          transformed_at: null,
          inputs: [
            ...copies,
            ...today,
            input("raw:late", "2026-11-20T00:00:00Z"),
            input("raw:undated_copy", null, true),
          ],
          complete: true,
        },
      ],
    ]),
    now,
  );
  expect(
    merged?.inputs.filter(({ behind }) => behind).map((each) => each.node_id),
  ).toEqual(["raw:undated_copy", "raw:late"]);
  expect(
    merged?.inputs.some((each) => each.node_id.startsWith("raw:old")),
  ).toBe(false);
});

it("names an owned metric behind for the home only when an input it reads is, and never one the viewer may not see", async () => {
  await publish(hours(INPUT_BEHIND_HOURS + 1));
  const { catalogService } = services();
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);
  const netSales = both[0] ?? "";
  expect(await catalogService.metricsBehind(caller(["admin"]), both)).toContain(
    netSales,
  );
  expect(await catalogService.metricsBehind(caller(["viewer"]), both)).toEqual([
    netSales,
  ]);
  // Asked only for the hidden metric, the viewer learns nothing.
  expect(
    await catalogService.metricsBehind(caller(["viewer"]), [both[1] ?? ""]),
  ).toEqual([]);
});

it("reads a hidden metric's evidence for a page under the same access, and never names it", async () => {
  await publish(hours(INPUT_BEHIND_HOURS + 1));
  const { catalogService, pageService } = services();
  const viewer = caller(["viewer"]);
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);
  const listed = (await pageService.getPage(viewer, "fresh")).data_freshness;
  expect(listed?.inputs).toHaveLength(1);
  await fixture.db.query(
    `update catalog_node set attrs = attrs || '{"hidden": true}'::jsonb where id = any($1::text[])`,
    [[fixture.id.netSales, fixture.id.margin]],
  );

  const page = await pageService.getPage(viewer, "fresh");
  expect(page.data_freshness).toEqual(listed);
  expect(
    (await catalogService.pageDataFreshness(viewer, [both[1] ?? ""])) ?? null,
  ).toBeNull();
  expect(await catalogService.metricsBehind(caller(["admin"]), both)).toEqual(
    [],
  );
});

it("names no metric behind while every input it reads is within the rule", async () => {
  await publish(hours(1));
  const { catalogService } = services();
  const both = [fixture.id.netSales, fixture.id.margin].map(metricName);
  expect(await catalogService.metricsBehind(caller(["admin"]), both)).toEqual(
    [],
  );
});

it("merges the oldest build and loads, and an unknown build stays unknown", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const input = (node_id: string, loaded_at: string | null) => ({
    node_id,
    label: node_id,
    loaded_at,
    source_updated_at: null,
  });
  const found = new Map([
    [
      "metric:a.x",
      {
        transformed_at: "2026-11-30T10:00:00Z",
        inputs: [input("raw:a", "2026-11-30T09:00:00Z")],
        complete: true,
      },
    ],
    [
      "metric:a.y",
      {
        transformed_at: "2026-11-29T10:00:00Z",
        inputs: [
          input("raw:a", "2026-11-30T09:00:00Z"),
          input("raw:b", "2026-11-28T23:59:59Z"),
          input("raw:c", null),
        ],
        complete: false,
      },
    ],
  ]);
  expect(mergePageFreshness(["metric:a.x", "metric:a.y"], found, now)).toEqual({
    transformed_at: "2026-11-29T10:00:00Z",
    inputs: [
      { ...input("raw:c", null), behind: true },
      { ...input("raw:b", "2026-11-28T23:59:59Z"), behind: true },
      { ...input("raw:a", "2026-11-30T09:00:00Z"), behind: false },
    ],
    complete: false,
  });
  expect(
    mergePageFreshness(["metric:a.x", "metric:a.z"], found, now),
  ).toMatchObject({ transformed_at: null, complete: false });
  expect(mergePageFreshness(["metric:a.z"], found, now)).toBeUndefined();
  // One metric with a live input left out is enough for the page to say so.
  const told = new Map(
    [...found].map(([id, evidence]) => [
      id,
      id === "metric:a.y"
        ? { ...evidence, live_input_withheld: true as const }
        : evidence,
    ]),
  );
  expect(
    mergePageFreshness(["metric:a.x", "metric:a.y"], told, now)
      ?.live_input_withheld,
  ).toBe(true);
});
