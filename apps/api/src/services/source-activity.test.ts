import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import type { SourceCatalog } from "./pipeline-catalog.js";
import { addSourceActivity } from "./source-activity.js";
import { resolvePeriod } from "./source-period.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, reader);
const authorizer = createAuthorizer(cerbosUrl());

afterEach(() => vi.useRealTimers());

afterAll(async () => {
  await Promise.all([migrator.end(), writer.end(), reader.end()]);
});

/** One catalog with one pipeline, the clock on the morning of 19 December, and ways to record runs. */
async function world(now = "2026-12-19T09:00:00Z") {
  const fixture = await seedCatalog(migrator);
  const admin = person(["admin"]);
  const service = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
    authorizer,
    audit,
  });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now) });
  const run = async (
    job: string,
    trigger: string,
    startedAt: string,
    status: string,
    sha: string = fixture.gitSha,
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
    detail: object = {},
  ) =>
    fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status,rows,detail) values($1,$2,$3,$4::timestamptz,60000,$5,$6,$7::jsonb)",
      [id, kind, name, startedAt, status, rows, JSON.stringify(detail)],
    );
  const names = await fixture.db.query<{ source: string; resource: string }>(
    "select s.name as source, r.name as resource from catalog_node s, catalog_node r where s.id=$1 and r.id=$2",
    [fixture.id.source, fixture.id.resource],
  );
  const { source, resource } = names.rows[0] ?? { source: "", resource: "" };
  const schedule = (daily: number) =>
    fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('refresh_schedules', jsonb_build_array(
         jsonb_build_object('job','chain','cron','0 2 * * *','timezone','UTC','example',false,
           'upcoming', '[]'::jsonb, 'daily_minutes', jsonb_build_array($2::int)))) where id = $1`,
      [fixture.id.source, daily],
    );
  // The state of the models reads every run, so one another file left is set aside.
  await fixture.db.query(
    "update run set job='noop' where job in ('load','chain','feeds','transform','publish','rollback')",
  );
  const done = async () => {
    await fixture.remove();
    await migrator.query("delete from audit_event where principal_id = $1", [
      admin.id,
    ]);
  };
  return {
    fixture,
    admin,
    service,
    run,
    step,
    source,
    resource,
    schedule,
    done,
  };
}

it("reads a day's runs, their stages and the schedule's misses, and says when a pipeline is behind", async () => {
  const { admin, service, run, step, source, resource, schedule, done } =
    await world();
  const old = "2020-01-01T";
  try {
    await schedule(120);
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
    await step(
      passed,
      "dbt_build",
      "dbt build",
      "2026-12-17T02:03:00Z",
      "passed",
    );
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
    // Several days come back as counts: no run is listed.
    expect(activity?.runs).toEqual([]);
    const dayOne = await service.catalogSources(admin, { day: "2026-12-17" });
    const listed = (id: string) =>
      dayOne.sources[0]?.activity?.runs.find((entry) => entry.run_id === id);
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
    const dayTwo = await service.catalogSources(admin, { day: "2026-12-18" });
    expect(
      dayTwo.sources[0]?.activity?.runs.find(
        (entry) => entry.run_id === manual,
      ),
    ).toMatchObject({ trigger: "manual", status: "passed", loaded: true });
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
    await done();
  }
});

it("does not read a run that loaded nothing as a load, and marks a partial one", async () => {
  const { admin, service, run, step, source, resource, schedule, done } =
    await world("2026-12-18T12:00:00Z");
  try {
    await schedule(120);
    // The 02:00 chain loaded 40 rows, then built only a selection.
    const partial = await run(
      "chain",
      "schedule",
      "2026-12-18T02:00:10Z",
      "passed",
    );
    await step(
      partial,
      "dlt_pipeline",
      source,
      "2026-12-18T02:00:10Z",
      "passed",
    );
    await step(
      partial,
      "dlt_resource",
      `${source}.${resource}`,
      "2026-12-18T02:00:11Z",
      "passed",
      40,
    );
    await step(
      partial,
      "dbt_build",
      "dbt build",
      "2026-12-18T02:03:00Z",
      "passed",
      null,
      {
        selection: ["fct_orders"],
      },
    );
    // At 09:00 a person rebuilt models from the loaded rows: no source loaded.
    const rebuild = await run(
      "chain",
      "manual",
      "2026-12-18T09:00:00Z",
      "passed",
    );
    await step(
      rebuild,
      "ops",
      "load",
      "2026-12-18T09:00:00Z",
      "skipped",
      null,
      {
        skip_load: true,
      },
    );
    await step(
      rebuild,
      "dbt_build",
      "dbt build",
      "2026-12-18T09:01:00Z",
      "passed",
    );
    await step(rebuild, "publish", "publish", "2026-12-18T09:05:00Z", "passed");
    const read = await service.catalogSources(admin, { day: "2026-12-18" });
    const activity = read.sources[0]?.activity;
    const listed = (id: string) =>
      activity?.runs.find((entry) => entry.run_id === id);
    expect(listed(partial)).toMatchObject({
      loaded: true,
      partial: true,
      rows_loaded: 40,
    });
    expect(listed(rebuild)).toMatchObject({
      loaded: false,
      partial: false,
      rows_loaded: 0,
      trigger: "manual",
    });
    expect(listed(rebuild)?.stages.map((entry) => entry.stage)).toEqual([
      "transform",
      "publish",
    ]);
    // Counted: the load. Not counted: the rebuild, which only shows beside it.
    expect(activity).toMatchObject({
      run_count: 1,
      without_load: 1,
      passed: 1,
      rows_loaded: 40,
    });
    expect(activity?.days[0]).toMatchObject({
      runs: 1,
      passed: 1,
      planned: 1,
      missed: 0,
    });
    // The newest good load is the 02:00 one, not the 09:00 rebuild.
    expect(read.sources[0]?.freshness?.last_success_at).toBe(
      "2026-12-18T02:01:10.000Z",
    );
    expect(read.sources[0]?.freshness?.state).toBe("fresh");
  } finally {
    await done();
  }
});

it("says failed, not late, when the latest load failed, and leaves out pipelines that no longer exist", async () => {
  const { admin, service, run, step, source, schedule, done } = await world();
  try {
    await schedule(120);
    const good = await run(
      "chain",
      "schedule",
      "2026-12-17T02:00:10Z",
      "passed",
    );
    await step(good, "dlt_pipeline", source, "2026-12-17T02:00:10Z", "passed");
    // Nothing ran at 02:00 on the 18th, and the retry at 05:00 failed.
    const failed = await run(
      "load",
      "manual",
      "2026-12-18T05:00:00Z",
      "failed",
    );
    await step(
      failed,
      "dlt_pipeline",
      source,
      "2026-12-18T05:00:00Z",
      "failed",
    );
    // A pipeline the catalog no longer holds has runs, and they stay out.
    const retired = await run(
      "chain",
      "schedule",
      "2026-12-18T02:00:10Z",
      "passed",
    );
    await step(
      retired,
      "dlt_pipeline",
      "retired_pipeline",
      "2026-12-18T02:00:10Z",
      "passed",
    );
    const read = await service.catalogSources(admin, { day: "2026-12-18" });
    expect(read.sources[0]?.freshness).toMatchObject({
      state: "failed",
      failed_run_id: failed,
      last_success_at: "2026-12-17T02:01:10.000Z",
    });
    const ids = read.sources[0]?.activity?.runs.map((entry) => entry.run_id);
    expect(ids).toEqual([failed]);
    expect(JSON.stringify(read)).not.toContain("retired_pipeline");
    expect(JSON.stringify(read)).not.toContain(retired);
  } finally {
    await done();
  }
});

it("counts a failed or skipped run only for the pipelines it reached", async () => {
  const { admin, service, run, step, source, schedule, done } = await world();
  try {
    await schedule(120);
    const set = await run(
      "chain",
      "schedule",
      "2026-12-16T02:00:10Z",
      "passed",
    );
    await step(set, "dlt_pipeline", source, "2026-12-16T02:00:10Z", "passed");
    // On the 17th the chain stopped at another pipeline, before this one.
    const stopped = await run(
      "chain",
      "schedule",
      "2026-12-17T02:00:10Z",
      "failed",
    );
    await step(
      stopped,
      "dlt_pipeline",
      "another_pipeline",
      "2026-12-17T02:00:10Z",
      "failed",
    );
    // On the 18th it waited too long in the queue and reached no pipeline.
    const waited = await run(
      "chain",
      "schedule",
      "2026-12-18T02:00:10Z",
      "skipped",
    );
    // Later that day a rebuild of the loaded rows failed in its transform.
    const rebuild = await run(
      "chain",
      "manual",
      "2026-12-18T09:00:00Z",
      "failed",
    );
    await step(
      rebuild,
      "ops",
      "load",
      "2026-12-18T09:00:00Z",
      "skipped",
      null,
      { skip_load: true },
    );
    // And a load by hand reached this pipeline and failed there.
    const failed = await run(
      "load",
      "manual",
      "2026-12-18T10:00:00Z",
      "failed",
    );
    await step(
      failed,
      "dlt_pipeline",
      source,
      "2026-12-18T10:00:00Z",
      "failed",
    );

    const read = async (day: string) => {
      const answer = await service.catalogSources(admin, { day });
      expect(answer.period?.counts_since).toBeNull();
      return answer.sources[0]?.activity;
    };
    const unreached = await read("2026-12-17");
    expect(unreached?.runs).toEqual([]);
    expect(unreached).toMatchObject({
      run_count: 0,
      failed: 0,
      without_load: 0,
    });
    // Its planned load did not happen, whatever else the run did.
    expect(unreached?.days[0]).toMatchObject({ planned: 1, missed: 1 });

    const second = await read("2026-12-18");
    expect(
      second?.runs.map(({ run_id, status, loaded }) => ({
        run_id,
        status,
        loaded,
      })),
    ).toEqual([
      { run_id: failed, status: "failed", loaded: true },
      { run_id: rebuild, status: "failed", loaded: false },
      { run_id: waited, status: "skipped", loaded: false },
    ]);
    expect(second).toMatchObject({
      run_count: 1,
      failed: 1,
      skipped: 0,
      without_load: 2,
    });
    expect(second?.days[0]).toMatchObject({
      runs: 1,
      failed: 1,
      planned: 1,
      missed: 1,
    });
  } finally {
    await done();
  }
});

it("says from when its counts are complete when a period holds more runs than one read takes", async () => {
  const { fixture, run, step, source, done } = await world();
  try {
    // The 14th is before the period: the pipeline was set up by the 15th.
    for (const day of ["14", "16", "17", "18"]) {
      const at = `2026-12-${day}T02:00:10Z`;
      const id = await run("chain", "schedule", at, "passed");
      await step(id, "dlt_pipeline", source, at, "passed");
    }
    const { rows } = await fixture.db.query<{ datasets: string[] }>(
      "select datasets from catalog_node where id=$1",
      [fixture.id.source],
    );
    const now = Date.parse("2026-12-19T00:00:00Z");
    const read = async (limit: number) => {
      const answer = {
        sources: [
          {
            id: fixture.id.source,
            name: source,
            resources: [],
            refresh_schedules: [
              {
                job: "chain",
                cron: "0 2 * * *",
                timezone: "UTC",
                upcoming: [],
                daily_minutes: [120],
                example: false,
              },
            ],
          },
        ],
        truncated: false,
      } as unknown as SourceCatalog;
      const since = await addSourceActivity(
        fixture.db,
        answer,
        rows[0]?.datasets ?? [],
        false,
        resolvePeriod({ since: "2026-12-15", until: "2026-12-18" }, now),
        now,
        limit,
      );
      const activity = answer.sources[0]?.activity;
      return {
        since: since === null ? null : new Date(since).toISOString(),
        runs: activity?.run_count,
        missed: activity?.days.map((day) => day.missed),
      };
    };
    expect(await read(3)).toEqual({
      since: null,
      runs: 3,
      missed: [1, 0, 0, 0],
    });
    // Cut at the 17th: the days before it may have run, so nothing is missed.
    expect(await read(2)).toEqual({
      since: "2026-12-17T02:00:10.000Z",
      runs: 2,
      missed: [0, 0, 0, 0],
    });
  } finally {
    await done();
  }
});

it("misses no planned load before a pipeline's first run, and every one after it", async () => {
  const { admin, service, run, step, source, schedule, done } = await world();
  const load = async (trigger: string, at: string) => {
    const id = await run("chain", trigger, at, "passed");
    await step(id, "dlt_pipeline", source, at, "passed");
  };
  const read = async () => {
    const { sources } = await service.catalogSources(admin, {
      since: "2026-12-13",
      until: "2026-12-18",
    });
    const days = sources[0]?.activity?.days ?? [];
    return {
      planned: days.map((day) => day.planned),
      missed: days.map((day) => day.missed),
    };
  };
  try {
    await schedule(120);
    // Never run: nothing was missed, and the next load is still planned.
    expect(await read()).toEqual({
      planned: [0, 0, 0, 0, 0, 0],
      missed: [0, 0, 0, 0, 0, 0],
    });
    const today = await service.catalogSources(admin, { day: "2026-12-19" });
    expect(today.sources[0]?.activity?.planned).toEqual([]);
    // Another pipeline's run does not set this one up.
    const other = await run(
      "chain",
      "schedule",
      "2026-12-13T02:00:10Z",
      "passed",
    );
    await step(
      other,
      "dlt_pipeline",
      "another_pipeline",
      "2026-12-13T02:00:10Z",
      "passed",
    );
    // Its first run is by hand on the 15th, after that day's planned time.
    await load("manual", "2026-12-15T09:00:00Z");
    await load("schedule", "2026-12-16T02:00:10Z");
    // Then an outage: the 17th and the 18th did not run.
    expect(await read()).toEqual({
      planned: [0, 0, 0, 1, 1, 1],
      missed: [0, 0, 0, 0, 1, 1],
    });
    // A run before the period makes the same quiet days an outage.
    await load("schedule", "2026-12-10T02:00:10Z");
    expect(await read()).toEqual({
      planned: [1, 1, 1, 1, 1, 1],
      missed: [1, 1, 1, 0, 1, 1],
    });
  } finally {
    await done();
  }
});

it("keeps the state of the models whatever the period, until a full build is published", async () => {
  const { admin, service, run, step, source, schedule, done } = await world();
  const chain = async (at: string, status: string) => {
    const id = await run("chain", "schedule", at, status);
    await step(id, "dlt_pipeline", source, at, "passed");
    return id;
  };
  const built = async (id: string, at: string, status: string, detail = {}) =>
    step(id, "dbt_build", "dbt build", at, status, null, detail);
  const models = async () => {
    const answers = [];
    for (const query of [
      {},
      { day: "2026-12-18" },
      { since: "2026-12-13", until: "2026-12-19" },
      { since: "2026-11-20", until: "2026-12-19" },
    ])
      answers.push((await service.catalogSources(admin, query)).models);
    const [first, ...others] = answers;
    for (const other of others) expect(other).toEqual(first);
    return first;
  };
  try {
    await schedule(120);
    expect(await models()).toBeNull();
    const good = await chain("2026-12-17T02:00:10Z", "passed");
    await built(good, "2026-12-17T02:03:00Z", "passed");
    await step(good, "publish", "publish", "2026-12-17T02:05:00Z", "passed");
    expect(await models()).toMatchObject({ state: "current" });

    // Yesterday the load passed and the models failed: seen from every period.
    const failed = await chain("2026-12-18T02:00:10Z", "failed");
    await built(failed, "2026-12-18T02:03:00Z", "failed");
    expect(await models()).toEqual({
      state: "failed",
      broke_at: "transform",
      run_id: failed,
      started_at: "2026-12-18T02:00:10.000Z",
    });

    // A repair of some models, then of all, is not published yet.
    const some = await run(
      "transform",
      "manual",
      "2026-12-18T08:00:00Z",
      "passed",
    );
    await built(some, "2026-12-18T08:00:00Z", "passed", { selection: ["a+"] });
    expect(await models()).toMatchObject({ state: "waiting", run_id: failed });
    const all = await run(
      "transform",
      "manual",
      "2026-12-18T09:00:00Z",
      "passed",
    );
    await built(all, "2026-12-18T09:00:00Z", "passed");
    expect(await models()).toMatchObject({ state: "waiting", run_id: failed });

    // A rebuild from the rows already loaded ends it, with no new load.
    const rebuild = await run(
      "chain",
      "manual",
      "2026-12-18T11:00:00Z",
      "passed",
    );
    await built(rebuild, "2026-12-18T11:00:00Z", "passed");
    await step(rebuild, "publish", "publish", "2026-12-18T11:05:00Z", "passed");
    expect(await models()).toMatchObject({ state: "current" });
  } finally {
    await done();
  }
});

it("counts only the dbt build itself as built, not the steps around it", async () => {
  const { admin, service, run, step, source, done } = await world();
  const chain = async (
    at: string,
    status: string,
    steps: [string, string][],
    detail = {},
  ) => {
    const id = await run("chain", "manual", at, status);
    await step(id, "dlt_pipeline", source, at, "passed");
    for (const [name, outcome] of steps)
      await step(
        id,
        name === "publish" ? "publish" : "dbt_build",
        name,
        at,
        outcome,
        null,
        name === "dbt build" ? detail : {},
      );
    return id;
  };
  const read = async () => {
    const answer = await service.catalogSources(admin, { day: "2026-12-19" });
    return {
      models: answer.models,
      run: answer.sources[0]?.activity?.runs[0],
    };
  };
  const before: [string, string][] = [
    ["dbt select", "passed"],
    ["lake_prepare", "passed"],
  ];
  const whole: [string, string][] = [
    ...before,
    ["dbt build", "passed"],
    ["lake_maintain", "passed"],
  ];
  try {
    await chain("2026-12-19T01:00:00Z", "passed", [
      ...whole,
      ["publish", "passed"],
    ]);
    expect(await read()).toMatchObject({ models: { state: "current" } });
    // Killed during the build, which then leaves no step of its own.
    const killed = await chain("2026-12-19T02:00:00Z", "failed", before);
    expect(await read()).toMatchObject({
      models: { state: "failed", broke_at: "transform", run_id: killed },
      run: { broke_at: "transform", stages: [] },
    });
    // Some models rebuilt and published do not hide it.
    await chain(
      "2026-12-19T03:00:00Z",
      "passed",
      [...whole, ["publish", "passed"]],
      { selection: ["a+"] },
    );
    expect(await read()).toMatchObject({
      models: { state: "waiting", broke_at: "transform", run_id: killed },
      run: { partial: true },
    });
    // A step around the build that fails is the transform's failure.
    await chain("2026-12-19T04:00:00Z", "failed", [
      ["dbt select", "passed"],
      ["lake_prepare", "failed"],
    ]);
    const failed = {
      models: { state: "failed", broke_at: "transform" },
      run: { stages: [{ stage: "transform", status: "failed" }] },
    };
    expect(await read()).toMatchObject(failed);
    await chain("2026-12-19T05:00:00Z", "failed", [["dbt select", "failed"]]);
    expect(await read()).toMatchObject(failed);
    await chain("2026-12-19T06:00:00Z", "failed", [
      ...whole.slice(0, 3),
      ["lake_maintain", "failed"],
    ]);
    // After the build: the models are there, the reports do not show them.
    expect(await read()).toMatchObject({
      models: { state: "failed", broke_at: "publish" },
      run: {
        broke_at: "publish",
        stages: [{ stage: "transform", status: "passed" }],
      },
    });
  } finally {
    await done();
  }
});

it("reads a chain killed before its models were built as failed, before and after it is marked", async () => {
  const { fixture, admin, service, run, step, source, schedule, done } =
    await world();
  try {
    await schedule(120);
    const at = "2026-12-19T02:00:10Z";
    const killed = await run("chain", "schedule", at, "running");
    await fixture.db.query("update run set finished_at=null where id=$1", [
      killed,
    ]);
    await step(killed, "dlt_pipeline", source, at, "passed");
    const read = async () => {
      const answer = await service.catalogSources(admin, { day: "2026-12-19" });
      const [entry] = answer.sources[0]?.activity?.runs ?? [];
      return { models: answer.models, entry };
    };
    const dead = {
      models: { state: "failed", broke_at: "transform", run_id: killed },
      // Its load of this pipeline passed; the run did not.
      entry: {
        status: "passed",
        run_status: "failed",
        broke_at: "transform",
        stages: [],
      },
    };
    // Its runner holds no lock any more, and no later run has marked it yet.
    expect(await read()).toMatchObject(dead);
    const runner = await migrator.connect();
    try {
      await runner.query(
        "select pg_advisory_lock(hashtext('metrics_book.run'), hashtext($1::text))",
        [killed],
      );
      // With its runner alive it is still going: no verdict on it.
      expect(await read()).toMatchObject({
        models: null,
        entry: { run_status: "running", broke_at: null },
      });
    } finally {
      await runner.query("select pg_advisory_unlock_all()");
      runner.release();
    }
    await fixture.db.query("update run set status='failed' where id=$1", [
      killed,
    ]);
    expect(await read()).toMatchObject(dead);
  } finally {
    await done();
  }
});

it("says a load that is still going is loading, not late, and never judges one without a schedule", async () => {
  const { fixture, admin, service, run, step, source, done } = await world(
    "2026-12-19T03:30:00Z",
  );
  const runner = await migrator.connect();
  const freshness = async () =>
    (await service.catalogSources(admin, {})).sources[0]?.freshness;
  try {
    const before = await run(
      "chain",
      "schedule",
      "2026-12-18T02:00:10Z",
      "passed",
    );
    await step(
      before,
      "dlt_pipeline",
      source,
      "2026-12-18T02:00:10Z",
      "passed",
    );
    expect(await freshness()).toMatchObject({
      state: "unscheduled",
      last_success_at: "2026-12-18T02:01:10.000Z",
    });
    // Every hour, so the grace is 15 minutes, and the load is 90 minutes in.
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('refresh_schedules', jsonb_build_array(
         jsonb_build_object('job','chain','cron','0 * * * *','timezone','UTC','example',false,'upcoming','[]'::jsonb,
           'daily_minutes',(select jsonb_agg(h*60) from generate_series(0,23) h)))) where id=$1`,
      [fixture.id.source],
    );
    expect(await freshness()).toMatchObject({
      state: "late",
      loading_since: null,
    });
    const at = "2026-12-19T02:00:10Z";
    const going = await run("chain", "schedule", at, "running");
    await runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'), hashtext($1::text))",
      [going],
    );
    // It has not begun to load: still late.
    expect(await freshness()).toMatchObject({ state: "late" });
    await step(going, "ops", "load_started", at, "passed", null, {
      sources: [source],
    });
    expect(await freshness()).toMatchObject({
      state: "loading",
      loading_since: "2026-12-19T02:00:10.000Z",
    });
    // Its runner is gone: late again.
    await runner.query("select pg_advisory_unlock_all()");
    expect(await freshness()).toMatchObject({
      state: "late",
      loading_since: null,
    });
  } finally {
    await runner.query("select pg_advisory_unlock_all()");
    runner.release();
    await done();
  }
});

it("finds a pipeline's last good load behind hundreds of runs that did not reach it", async () => {
  const { fixture, admin, service, run, step, source, done } = await world();
  try {
    const old = await run("load", "manual", "2026-10-01T02:00:00Z", "passed");
    await step(old, "dlt_pipeline", source, "2026-10-01T02:00:00Z", "passed");
    await fixture.db.query(
      `with later as (
         insert into run(job,trigger,git_sha,status,started_at,finished_at)
         select 'chain','schedule',$1,'failed',at,at
           from generate_series('2026-11-01'::timestamptz,'2026-11-01'::timestamptz + interval '519 hours',interval '1 hour') at
         returning id, started_at)
       insert into run_step(run_id,kind,name,started_at,wall_ms,status)
       select id,'dlt_pipeline','another_pipeline',started_at,1,'failed' from later`,
      [fixture.gitSha],
    );
    const { sources } = await service.catalogSources(admin, {});
    expect(sources[0]?.freshness).toMatchObject({
      state: "unscheduled",
      last_success_at: "2026-10-01T02:01:00.000Z",
    });
    // A load run that died on the way to it after that good load is its newest.
    const died = await run("load", "manual", "2026-10-15T02:00:00Z", "failed");
    expect(
      (await service.catalogSources(admin, {})).sources[0]?.freshness,
    ).toMatchObject({
      failed_run_id: died,
      failed_at: "2026-10-15T02:00:00.000Z",
      last_success_at: "2026-10-01T02:01:00.000Z",
    });
  } finally {
    await done();
  }
});

it("counts a load run that died, or never began, as a failed load of each pipeline it did not finish", async () => {
  const { fixture, admin, service, run, step, source, schedule, done } =
    await world();
  const freshness = async () =>
    (await service.catalogSources(admin, {})).sources[0]?.freshness;
  try {
    await schedule(120);
    const good = await run(
      "load",
      "schedule",
      "2026-12-19T02:00:10Z",
      "passed",
    );
    await step(good, "dlt_pipeline", source, "2026-12-19T02:00:10Z", "passed");
    expect(await freshness()).toMatchObject({
      state: "fresh",
      failed_at: null,
    });
    // Killed in the middle of this pipeline, and not marked by a later run yet.
    const killed = await run(
      "load",
      "manual",
      "2026-12-19T06:00:00Z",
      "running",
    );
    await step(
      killed,
      "ops",
      "load_started",
      "2026-12-19T06:00:00Z",
      "passed",
      null,
      {
        sources: [source],
      },
    );
    const failed = {
      state: "failed",
      failed_run_id: killed,
      failed_at: "2026-12-19T06:00:00.000Z",
      last_success_at: "2026-12-19T02:01:10.000Z",
    };
    expect(await freshness()).toMatchObject(failed);
    await fixture.db.query("update run set status='failed' where id=$1", [
      killed,
    ]);
    expect(await freshness()).toMatchObject(failed);
    // One that had finished this pipeline before it died is no failure here.
    await step(
      killed,
      "dlt_pipeline",
      source,
      "2026-12-19T06:00:05Z",
      "passed",
    );
    expect(await freshness()).toMatchObject({ state: "fresh" });
    // Refused before it recorded anything, as when the disk is full.
    const refused = await run(
      "load",
      "manual",
      "2026-12-19T07:00:00Z",
      "failed",
    );
    expect(await freshness()).toMatchObject({
      state: "failed",
      failed_run_id: refused,
    });
    // The next good load clears it.
    const next = await run("chain", "manual", "2026-12-19T08:00:00Z", "passed");
    await step(next, "dlt_pipeline", source, "2026-12-19T08:00:00Z", "passed");
    expect(await freshness()).toMatchObject({ state: "fresh" });
  } finally {
    await done();
  }
});

it("counts a load of named sources that died or never began for those sources alone", async () => {
  const { fixture, admin, service, run, step, source, schedule, done } =
    await world();
  const read = async () => {
    const answer = await service.catalogSources(admin, {
      since: "2026-12-19",
      until: "2026-12-19",
    });
    return {
      state: answer.sources[0]?.freshness?.state,
      runs: answer.sources[0]?.activity?.runs.map((each) => each.run_id),
    };
  };
  const ask = (id: string, sources: string[]) =>
    fixture.db.query(
      "insert into job_request(job,args,trigger,requested_by,taken_at,run_id) values('load',$1::jsonb,'schedule','schedule',now(),$2)",
      [JSON.stringify({ sources }), id],
    );
  try {
    await schedule(120);
    const at = "2026-12-19T02:00:10Z";
    const good = await run("load", "schedule", at, "passed");
    await step(good, "dlt_pipeline", source, at, "passed");
    // Asked for on the schedule: its request says what it was to load.
    const other = await run(
      "load",
      "schedule",
      "2026-12-19T03:00:00Z",
      "failed",
    );
    await ask(other, ["another_pipeline"]);
    const waited = await run(
      "load",
      "schedule",
      "2026-12-19T04:00:00Z",
      "skipped",
    );
    await ask(waited, ["another_pipeline"]);
    // Started by hand, and refused before it began: only its first step says so.
    const byHand = await run(
      "load",
      "manual",
      "2026-12-19T05:00:00Z",
      "failed",
    );
    await step(
      byHand,
      "ops",
      "load_asked",
      "2026-12-19T05:00:00Z",
      "passed",
      null,
      { sources: ["another_pipeline"] },
    );
    expect(await read()).toEqual({ state: "fresh", runs: [good] });
    const own = await run("load", "schedule", "2026-12-19T06:00:00Z", "failed");
    await ask(own, [source, "another_pipeline"]);
    expect(await read()).toEqual({ state: "failed", runs: [own, good] });
    // A newer one of another source does not take its place.
    const newer = await run(
      "load",
      "schedule",
      "2026-12-19T07:00:00Z",
      "failed",
    );
    await ask(newer, ["another_pipeline"]);
    expect(await read()).toEqual({ state: "failed", runs: [own, good] });
    // Nor when this source never loaded well, which reads its own loads instead.
    await fixture.db.query(
      "update run_step set status='failed' where run_id=$1 and kind='dlt_pipeline'",
      [good],
    );
    await fixture.db.query("update run set job='noop' where id=$1", [own]);
    const { sources } = await service.catalogSources(admin, {});
    expect(sources[0]?.freshness).toMatchObject({
      state: "failed",
      failed_run_id: good,
    });
  } finally {
    await fixture.db.query(
      "delete from job_request where requested_by='schedule' and args ? 'sources'",
    );
    await done();
  }
});

it("says a source planned every hour is late at any minute, once nothing loads", async () => {
  const { fixture, admin, service, run, step, source, done } = await world(
    "2026-12-19T09:08:00Z",
  );
  try {
    await fixture.db.query(
      `update catalog_node set attrs = attrs || jsonb_build_object('refresh_schedules', jsonb_build_array(
         jsonb_build_object('job','chain','cron','5 * * * *','timezone','UTC','example',false,'upcoming','[]'::jsonb,
           'daily_minutes',(select jsonb_agg(h*60+5) from generate_series(0,23) h)))) where id=$1`,
      [fixture.id.source],
    );
    const id = await run("chain", "schedule", "2026-12-16T09:05:10Z", "passed");
    await step(id, "dlt_pipeline", source, "2026-12-16T09:05:10Z", "passed");
    // Three minutes after the newest planned load.
    expect(
      (await service.catalogSources(admin, {})).sources[0]?.freshness,
    ).toMatchObject({
      state: "late",
      expected_after: "2026-12-19T08:05:00.000Z",
    });
  } finally {
    await done();
  }
});

it("tells a copy, a source that reads nothing and one that asked and got nothing apart", async () => {
  const { fixture, admin, service, run, step, source, resource, done } =
    await world("2026-12-19T03:30:00Z");
  const read = async () => (await service.catalogSources(admin, {})).sources[0];
  const load = async (at: string, rows: number, answered: boolean | null) => {
    const id = await run("load", "manual", at, "passed");
    await step(id, "dlt_pipeline", source, at, "passed");
    await step(
      id,
      "dlt_resource",
      `${source}.${resource}`,
      at,
      "passed",
      rows,
      answered === null ? {} : { answered },
    );
  };
  const attrs = (value: object) =>
    fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id=$1",
      [fixture.id.source, JSON.stringify(value)],
    );
  try {
    await load("2026-12-08T02:00:00Z", 96, true);
    // An older runner did not record whether anything was asked: no claim.
    await load("2026-12-15T02:00:00Z", 0, null);
    expect((await read())?.freshness?.state).toBe("unscheduled");
    // It asked and there were no changes.
    await load("2026-12-16T02:00:00Z", 0, true);
    expect((await read())?.freshness?.state).toBe("unscheduled");
    // It read nothing at all.
    await load("2026-12-17T02:00:00Z", 0, false);
    const quiet = (await read())?.freshness;
    expect(quiet?.state).toBe("quiet");
    expect(quiet?.no_new_rows_since).toMatch(/^2026-12-08T02:0/u);
    // Declared a copy: its age is no news, and the day it was copied is told.
    await attrs({ frozen: true, copied_on: "2024-06-30" });
    const copy = await read();
    expect(copy?.freshness?.state).toBe("copy");
    expect(copy?.freshness).not.toHaveProperty("no_new_rows_since");
    expect(copy?.one_time_copy).toEqual({ copied_on: "2024-06-30" });
    // The warehouse holds no row of it, however many loads passed.
    await attrs({ loaded: false });
    expect((await read())?.freshness).toMatchObject({
      state: "never",
      last_success_at: null,
    });
    // A failed load is the news before any of these.
    const at = "2026-12-18T02:00:00Z";
    const failed = await run("load", "manual", at, "failed");
    await step(failed, "dlt_pipeline", source, at, "failed");
    expect((await read())?.freshness?.state).toBe("failed");
    // Rows that came less than 36 hours ago are recent enough to say nothing.
    await attrs({ loaded: true, frozen: false });
    await load("2026-12-18T18:00:00Z", 5, true);
    await load("2026-12-19T01:00:00Z", 0, false);
    expect((await read())?.freshness?.state).toBe("unscheduled");
  } finally {
    await done();
  }
});

it("reads an app's feeds from the feeds job alone, and a pipeline's loads never from it", async () => {
  const { fixture, admin, service, run, step, source, resource, done } =
    await world("2026-12-19T09:40:00Z");
  const read = async () => (await service.catalogSources(admin, {})).sources[0];
  const attrs = (value: object) =>
    fixture.db.query(
      "update catalog_node set attrs = attrs || $2::jsonb where id=$1",
      [fixture.id.source, JSON.stringify(value)],
    );
  const feeds = async (at: string, ...loads: [string, string][]) => {
    const id = await run(
      "feeds",
      "schedule",
      at,
      loads.some(([, status]) => status === "failed") ? "failed" : "passed",
    );
    for (const [name, status] of loads) {
      if (status === "passed")
        await step(id, "dlt_pipeline", name, at, "passed");
      await step(
        id,
        "dlt_resource",
        `${name}.${resource}`,
        at,
        status,
        status === "passed" ? 4 : null,
        { answered: true },
      );
      if (status === "failed")
        await step(id, "dlt_pipeline", name, at, "failed");
    }
    return id;
  };
  try {
    await attrs({
      feeds: true,
      refresh_schedules: [
        {
          job: "load",
          cron: "0 * * * *",
          timezone: "UTC",
          example: false,
          upcoming: [],
          daily_minutes: Array.from({ length: 24 }, (_, hour) => hour * 60),
        },
      ],
    });
    const good = await feeds("2026-12-19T08:00:05Z", [source, "passed"]);
    // Another app's feed failed in the same run, which says nothing of this one.
    const newest = await feeds(
      "2026-12-19T09:00:05Z",
      [source, "passed"],
      ["elsewhere", "failed"],
    );
    // A load that died before it named its sources never loads an app.
    await run("load", "manual", "2026-12-19T09:20:00Z", "failed");
    const loaded = await read();
    expect(loaded?.freshness).toMatchObject({
      state: "fresh",
      last_success_at: "2026-12-19T09:01:05.000Z",
    });
    expect(loaded?.execution).toEqual({
      latest_status: "passed",
      last_success_at: "2026-12-19T09:01:05.000Z",
    });
    expect(loaded?.activity).toMatchObject({
      run_count: 2,
      without_load: 0,
      passed: 2,
      failed: 0,
      rows_loaded: 8,
    });
    expect(
      loaded?.activity?.runs.map((each) => [
        each.run_id,
        each.status,
        each.run_status,
        each.broke_at,
      ]),
    ).toEqual([
      [newest, "passed", "passed", null],
      [good, "passed", "passed", null],
    ]);
    // Both ran on the hour, so neither planned load is missed.
    expect(
      loaded?.activity?.planned
        .filter((each) => each.ran)
        .map((each) => [each.at, each.missed]),
    ).toEqual([
      ["2026-12-19T08:00:00.000Z", false],
      ["2026-12-19T09:00:00.000Z", false],
    ]);

    // Some of it loaded and some did not: one run, and it failed.
    const failed = await feeds(
      "2026-12-19T09:30:00Z",
      [source, "passed"],
      [source, "failed"],
    );
    const after = await read();
    expect(after?.freshness).toMatchObject({
      state: "failed",
      failed_run_id: failed,
    });
    expect(
      after?.recent_runs?.map((each) => [each.run_id, each.status]),
    ).toEqual([
      [failed, "failed"],
      [newest, "passed"],
      [good, "passed"],
    ]);

    // The same runs beside a pipeline of that name's own loads: not its business.
    await attrs({ feeds: false });
    expect((await read())?.activity).toMatchObject({
      run_count: 0,
      without_load: 1,
    });
  } finally {
    await done();
  }
});
