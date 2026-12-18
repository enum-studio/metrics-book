import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, reader);
const authorizer = createAuthorizer(cerbosUrl());

afterEach(() => vi.useRealTimers());

afterAll(async () => {
  await Promise.all([migrator.end(), writer.end(), reader.end()]);
});

it("reads a day's runs, their stages and the schedule's misses, and says when a pipeline is behind", async () => {
  const fixture = await seedCatalog(migrator);
  const admin = person(["admin"]);
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
    authorizer,
    audit,
  });
  // The clock reads the morning after: 19 December, 09:00 UTC.
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2026-12-19T09:00:00Z"),
  });
  const old = "2020-01-01T";
  const run = async (
    job: string,
    trigger: string,
    startedAt: string,
    status: string,
    sha = fixture.gitSha,
  ) => {
    const id = randomUUID();
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz + interval '10 minutes')",
      [id, job, trigger, sha, status, startedAt],
    );
    return id;
  };
  const step = (
    id: string,
    kind: string,
    name: string,
    startedAt: string,
    status: string,
    rows: number | null = null,
  ) =>
    fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status,rows) values($1,$2,$3,$4::timestamptz,60000,$5,$6)",
      [id, kind, name, startedAt, status, rows],
    );
  try {
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('refresh_schedules', jsonb_build_array(
         jsonb_build_object('job','chain','cron','0 2 * * *','timezone','UTC','example',false,
           'upcoming', '[]'::jsonb, 'daily_minutes', jsonb_build_array(120)))) where id = $1`,
      [fixture.id.source],
    );
    const names = await fixture.db.query<{ source: string; resource: string }>(
      "select s.name as source, r.name as resource from catalog_node s, catalog_node r where s.id=$1 and r.id=$2",
      [fixture.id.source, fixture.id.resource],
    );
    const { source, resource } = names.rows[0] ?? { source: "", resource: "" };
    // 17 December: the scheduled chain passed, with its two later stages.
    const passed = await run(
      "chain",
      "schedule",
      "2026-12-17T02:00:10Z",
      "passed",
    );
    await step(
      passed,
      "dlt_pipeline",
      source,
      "2026-12-17T02:00:10Z",
      "passed",
    );
    await step(
      passed,
      "dlt_resource",
      `${source}.${resource}`,
      "2026-12-17T02:00:11Z",
      "passed",
      120,
    );
    await step(passed, "dbt_build", "build", "2026-12-17T02:03:00Z", "passed");
    await step(passed, "publish", "publish", "2026-12-17T02:08:00Z", "passed");
    // A run from an older revision still counts for its day.
    const older = await run(
      "load",
      "manual",
      "2026-12-17T09:00:00Z",
      "failed",
      "1".repeat(40),
    );
    await step(older, "dlt_pipeline", source, "2026-12-17T09:00:00Z", "failed");
    // 18 December: nothing ran on schedule; someone started a load by hand.
    const manual = await run(
      "load",
      "manual",
      "2026-12-18T08:00:00Z",
      "passed",
    );
    await step(
      manual,
      "dlt_pipeline",
      source,
      "2026-12-18T08:00:00Z",
      "passed",
    );
    await step(
      manual,
      "dlt_resource",
      `${source}.${resource}`,
      "2026-12-18T08:00:01Z",
      "passed",
      7,
    );
    // Well before the period: it only makes the last good load.
    const before = await run("chain", "schedule", `${old}02:00:00Z`, "passed");
    await step(before, "dlt_pipeline", source, `${old}02:00:00Z`, "passed");

    const days = await service.catalogSources(admin, {
      since: "2026-12-17",
      until: "2026-12-18",
    });
    const activity = days.sources[0]?.activity;
    expect(days.period?.days.map((day) => day.date)).toEqual([
      "2026-12-17",
      "2026-12-18",
    ]);
    expect(days.sources[0]?.refresh_schedules?.[0]).toMatchObject({
      summary: "Every day at 02:00 UTC",
      stages: ["load", "transform", "publish"],
      loads_pipelines: true,
    });
    expect(activity).toMatchObject({
      run_count: 3,
      passed: 2,
      failed: 1,
      rows_loaded: 127,
    });
    const listed = (id: string) =>
      activity?.runs.find((entry) => entry.run_id === id);
    expect(listed(passed)).toMatchObject({
      trigger: "schedule",
      status: "passed",
      rows_loaded: 120,
      duration_ms: 60000,
    });
    expect(listed(passed)?.stages.map((entry) => entry.stage)).toEqual([
      "transform",
      "publish",
    ]);
    expect(listed(manual)).toMatchObject({
      trigger: "manual",
      status: "passed",
    });
    expect(listed(older)).toMatchObject({ status: "failed" });
    expect(activity?.days[0]).toMatchObject({
      runs: 2,
      passed: 1,
      failed: 1,
      planned: 1,
      missed: 0,
    });
    expect(activity?.days[1]).toMatchObject({ runs: 1, planned: 1, missed: 1 });
    expect(activity?.planned.map((entry) => entry.missed)).toEqual([
      false,
      true,
    ]);
    expect(days.sources[0]?.freshness).toMatchObject({ state: "late" });
    expect(days.sources[0]?.freshness?.last_success_at).toBe(
      "2026-12-18T08:01:00.000Z",
    );

    // The same day through another zone moves the day's edges, not the runs.
    const copenhagen = await service.catalogSources(admin, {
      day: "2026-12-18",
      tz: "Europe/Copenhagen",
    });
    expect(copenhagen.period?.since).toBe("2026-12-17T23:00:00.000Z");
    expect(copenhagen.sources[0]?.activity?.run_count).toBe(1);
  } finally {
    await fixture.remove();
    await migrator.query("delete from audit_event where principal_id = $1", [
      admin.id,
    ]);
  }
});
