import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";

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
    "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'passed','2026-12-18T02:00:10Z','2026-12-18T02:10:00Z')",
    [runId, fixture.gitSha],
  );
  await fixture.db.query(
    `insert into run_step(run_id,kind,name,started_at,wall_ms,status)
     select $1,'dlt_pipeline',name,'2026-12-18T02:00:10Z',60000,'passed'
       from catalog_node where id=$2`,
    [runId, fixture.id.source],
  );
  const serviceFor = (allowAnonymousModelPaths?: boolean) =>
    createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
      authorizer,
      audit,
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
  const impersonated = {
    ...person(["admin"]),
    impersonation: {
      id: randomUUID(),
      actor_person_id: randomUUID(),
      actor_session_id: randomUUID(),
      expires_at: "2026-12-19T09:15:00Z",
    },
  };
  const service = serviceFor();
  const query = {
    since: "2026-12-17",
    until: "2026-12-18",
    tz: "Europe/Copenhagen",
  };
  try {
    const asViewer = await service.catalogSources(viewer, query);
    const asImpersonated = await service.catalogSources(impersonated, query);
    const asAdmin = await service.catalogSources(admin, { day: "2026-12-18" });
    for (const denied of [asViewer, asImpersonated]) {
      expect(denied.sources).toHaveLength(1);
      expect(denied.sources[0]?.activity).toBeUndefined();
      expect(denied.sources[0]?.freshness).toBeUndefined();
      expect(denied.sources[0]?.history_visible).toBeFalsy();
      expect(JSON.stringify(denied)).not.toContain(runId);
    }
    expect(asAdmin.sources[0]?.activity?.runs.map((run) => run.run_id)).toEqual(
      [runId],
    );
    expect(asAdmin.sources[0]?.freshness?.last_success_at).toBeTruthy();
  } finally {
    await fixture.remove();
    await migrator.query(
      "delete from audit_event where principal_id = any($1::text[])",
      [[viewer.id, admin.id, impersonated.id]],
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
      expect(JSON.stringify(read)).not.toContain(runId);
    }
  } finally {
    await fixture.remove();
  }
});
