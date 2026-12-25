import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { addSourceActivity } from "./source-activity.js";
import { resolvePeriod } from "./source-period.js";
import type { SourceCatalog } from "./pipeline-catalog.js";

// The sources read takes a period and returns runs, stages and freshness. What
// it returns is the pipeline's history, so it follows the history's rule.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, reader);
const authorizer = createAuthorizer(cerbosUrl());

afterEach(() => vi.useRealTimers());
afterAll(async () => {
  await Promise.all([migrator.end(), writer.end(), reader.end()]);
});

async function seeded() {
  const fixture = await seedCatalog(migrator);
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2026-12-19T09:00:00Z"),
  });
  const runId = randomUUID();
  await fixture.db.query(
    "update run set job='noop' where job in ('load','chain','feeds','transform','publish','rollback')",
  );
  await fixture.db.query(
    "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'passed','2026-12-18T02:00:10Z','2026-12-18T02:10:00Z')",
    [runId, fixture.gitSha],
  );
  await fixture.db.query(
    `insert into run_step(run_id,kind,name,started_at,wall_ms,status)
     select $1,'dlt_pipeline',name,'2026-12-18T02:00:10Z',60000,'passed'
       from catalog_node where id=$2`,
    [runId, fixture.id.source],
  );
  const serviceFor = (
    allowAnonymousModelPaths?: boolean,
    log: typeof audit = audit,
  ) =>
    createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
      authorizer,
      audit: log,
      ...(allowAnonymousModelPaths === undefined
        ? {}
        : { allowAnonymousModelPaths }),
    });
  return { fixture, serviceFor, runId };
}

it("gives a period's runs and freshness only to a caller who may read a pipeline's history", async () => {
  const { fixture, serviceFor, runId } = await seeded();
  const viewer = person(["viewer"]);
  const admin = person(["admin"]);
  const service = serviceFor();
  const query = {
    since: "2026-12-17",
    until: "2026-12-18",
    tz: "Europe/Copenhagen",
  };
  try {
    const asViewer = await service.catalogSources(viewer, query);
    const asAdmin = await service.catalogSources(admin, { day: "2026-12-18" });
    for (const denied of [asViewer]) {
      expect(denied.sources).toHaveLength(1);
      expect(denied.sources[0]?.activity).toBeUndefined();
      expect(denied.sources[0]?.freshness).toBeUndefined();
      expect(denied.sources[0]?.history_visible).toBeFalsy();
      expect(denied).not.toHaveProperty("models");
      expect(JSON.stringify(denied)).not.toContain(runId);
    }
    expect(asAdmin.sources[0]?.activity?.runs.map((run) => run.run_id)).toEqual(
      [runId],
    );
    expect(asAdmin.sources[0]?.freshness?.last_success_at).toBeTruthy();
    expect(asAdmin.models?.state).toBe("current");
  } finally {
    await fixture.remove();
    await migrator.query(
      "delete from audit_event where principal_id = any($1::text[])",
      [[viewer.id, admin.id]],
    );
  }
});

it("gives the anonymous demo no more of a period than it had before", async () => {
  const { fixture, serviceFor, runId } = await seeded();
  const anonymous = anonymousPrincipal(
    { version: 1, roles: ["viewer"] },
    "browser",
  );
  const query = { since: "2026-12-12", until: "2026-12-18", tz: "Asia/Tokyo" };
  try {
    // Without the demo's open model paths there is no history, so no activity.
    for (const open of [undefined, false, true]) {
      const read = await serviceFor(open).catalogSources(anonymous, query);
      for (const entry of read.sources) {
        // The demo's runs belong to the one sample pipeline, never another.
        expect(entry.activity).toBeUndefined();
        expect(entry.freshness).toBeUndefined();
      }
      expect(read).not.toHaveProperty("models");
      expect(JSON.stringify(read)).not.toContain(runId);
    }
  } finally {
    await fixture.remove();
  }
});

it("gives an impersonated admin no run history, as it gives a viewer none", async () => {
  const { fixture, serviceFor, runId } = await seeded();
  const impersonated = {
    ...person(["admin"]),
    impersonation: {
      id: randomUUID(),
      actor_person_id: randomUUID(),
      actor_session_id: randomUUID(),
      expires_at: "2026-12-19T09:15:00Z",
    },
  };
  // The access audit path of an impersonated read has its own tests; this one
  // is about the gate, so the log only has to accept the row.
  const accepting = {
    ...audit,
    record: () => Promise.resolve(),
    recordAll: () => Promise.resolve(),
  } as typeof audit;
  try {
    const read = await serviceFor(undefined, accepting).catalogSources(
      impersonated,
      { since: "2026-12-17", until: "2026-12-18", tz: "Europe/Copenhagen" },
    );
    expect(read.sources).toHaveLength(1);
    expect(read.sources[0]?.activity).toBeUndefined();
    expect(read.sources[0]?.freshness).toBeUndefined();
    expect(read.sources[0]?.history_visible).toBeFalsy();
    expect(read).not.toHaveProperty("models");
    expect(JSON.stringify(read)).not.toContain(runId);
  } finally {
    await fixture.remove();
  }
});

it("reads the demo's runs for the one sample pipeline and no other", async () => {
  const { fixture } = await seeded();
  try {
    await fixture.db.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
       select 'source:sample_ecommerce',kind,layer,'sample_ecommerce',dataset,datasets,attrs
         from catalog_node where id=$1`,
      [fixture.id.source],
    );
    const own = await fixture.db.query<{ name: string; datasets: string[] }>(
      "select name, datasets from catalog_node where id=$1",
      [fixture.id.source],
    );
    const other = own.rows[0];
    if (!other) throw new Error("Missing fixture source");
    const runId = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'passed','2026-12-18T04:00:00Z','2026-12-18T04:10:00Z')",
      [runId, fixture.gitSha],
    );
    await fixture.db.query(
      `insert into run_step(run_id,kind,name,started_at,wall_ms,status)
       values($1,'dlt_pipeline','sample_ecommerce','2026-12-18T04:00:00Z',60000,'passed')`,
      [runId],
    );
    // A later run stopped at the other pipeline and never reached the sample.
    const stopped = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'failed','2026-12-18T05:00:00Z','2026-12-18T05:10:00Z')",
      [stopped, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dlt_pipeline',$2,'2026-12-18T05:00:00Z',60000,'failed')",
      [stopped, other.name],
    );
    // And one loaded the sample, then failed at the other pipeline.
    const later = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'failed','2026-12-18T06:00:00Z','2026-12-18T06:10:00Z')",
      [later, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dlt_pipeline','sample_ecommerce','2026-12-18T06:00:00Z',60000,'passed'),($1,'dlt_pipeline',$2,'2026-12-18T06:01:00Z',60000,'failed')",
      [later, other.name],
    );
    // One was refused before it loaded anything.
    const refused = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'load','manual',$2,'failed','2026-12-18T06:30:00Z','2026-12-18T06:30:01Z')",
      [refused, fixture.gitSha],
    );
    // The newest load run died before it reached the sample.
    const died = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'load','manual',$2,'failed','2026-12-18T07:00:00Z','2026-12-18T07:01:00Z')",
      [died, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dlt_pipeline',$2,'2026-12-18T07:00:00Z',1,'failed')",
      [died, other.name],
    );
    const entry = (id: string, name: string) => ({
      id,
      name,
      resources: [],
    });
    const answer = {
      sources: [
        entry("source:sample_ecommerce", "sample_ecommerce"),
        entry(fixture.id.source, other.name),
      ],
      truncated: false,
    } as unknown as SourceCatalog;
    await addSourceActivity(
      fixture.db,
      answer,
      other.datasets,
      true,
      resolvePeriod(
        { day: "2026-12-18", tz: "UTC" },
        Date.parse("2026-12-19T09:00:00Z"),
      ),
      Date.parse("2026-12-19T09:00:00Z"),
    );
    // Its own load passed; how the run ended after it is not told.
    expect(answer.sources[0]?.activity?.runs).toMatchObject([
      {
        run_id: later,
        status: "passed",
        run_status: "passed",
        broke_at: null,
        stages: [],
      },
      { run_id: runId, run_status: "passed", broke_at: null },
    ]);
    expect(answer.sources[1]?.activity).toBeUndefined();
    expect(answer.sources[1]?.freshness).toBeUndefined();
    expect(answer).not.toHaveProperty("models");
    expect(JSON.stringify(answer)).not.toContain(stopped);
    expect(JSON.stringify(answer)).not.toContain(refused);
    expect(JSON.stringify(answer)).not.toContain(died);
    expect(answer.sources[0]?.freshness?.state).not.toBe("failed");
  } finally {
    await fixture.db.query(
      "delete from catalog_node where id='source:sample_ecommerce'",
    );
    await fixture.remove();
  }
});

it("names no hidden source in the state of the models, and gives none to a reader of row-restricted sources", async () => {
  const { fixture } = await seeded();
  const now = Date.parse("2026-12-19T09:00:00Z");
  const read = async (unrestricted: string[], name: string) => {
    const answer = {
      sources: [{ id: fixture.id.source, name, resources: [] }],
      truncated: false,
    } as unknown as SourceCatalog;
    await addSourceActivity(
      fixture.db,
      answer,
      unrestricted,
      false,
      resolvePeriod({ day: "2026-12-18", tz: "UTC" }, now),
      now,
    );
    return answer;
  };
  try {
    const stopped = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'failed','2026-12-18T05:00:00Z','2026-12-18T05:10:00Z')",
      [stopped, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dlt_pipeline','hidden_payroll','2026-12-18T05:00:00Z',60000,'failed')",
      [stopped],
    );
    const own = await fixture.db.query<{ name: string; datasets: string[] }>(
      "select name, datasets from catalog_node where id=$1",
      [fixture.id.source],
    );
    const { name = "", datasets = [] } = own.rows[0] ?? {};
    const told = await read(datasets, name);
    expect(told.models).toEqual({
      state: "failed",
      broke_at: "transform",
      run_id: stopped,
      started_at: "2026-12-18T05:00:00.000Z",
    });
    expect(JSON.stringify(told)).not.toContain("hidden_payroll");
    expect(
      told.sources[0]?.activity?.runs.map((run) => run.run_id),
    ).not.toContain(stopped);
    // Every dataset of the source carries a row rule for this reader.
    const restricted = await read([], name);
    expect(restricted).not.toHaveProperty("models");
    expect(restricted.sources[0]?.activity).toBeUndefined();
  } finally {
    await fixture.remove();
  }
});
