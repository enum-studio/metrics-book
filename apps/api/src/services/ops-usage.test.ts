import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrator, from, body } from "../../test/service-account.js";
import { usageFixture } from "../../test/ops-usage.js";
import { startCliStack } from "../../test/cli/cli-stack.js";
import { opsReport } from "../ops/components.js";

await vi.hoisted(async () => {
  const database = await import("../../test/database.js");
  await database.isolateDatabase("ops_work");
});

const fixture = await usageFixture();
beforeAll(() => fixture.start(), 240000);
afterAll(() => fixture.close());
it("keeps CLI usage ranges and disk days equal to disk and doctor on one stack", async () => {
  const stack = await startCliStack({
    ops: true,
    monitoring: fixture.monitoring(),
  });
  try {
    const person = await stack.opsIdentity(["admin"], "person");
    const initial = await stack.run(["ops", "usage", "--json"], person);
    expect(initial.exitCode, initial.stdout).toBe(0);
    expect(fixture.parse(initial.document?.data)).toMatchObject({
      range: "24h",
      disk: { days_left: null },
    });
    await fixture.observeNow();
    const pending = stack.run(["ops", "disk", "--json"], person);
    await stack.waitForOpsJob("ops_disk");
    await stack.runOpsWorkerOnce();
    const disk = await pending;
    expect(disk.exitCode, disk.stdout).toBe(0);
    const filesystem = (data: unknown) =>
      opsReport
        .parse(data)
        .items.find(
          (item) =>
            item.name === "/data" &&
            item.values.storage_scope === "vm_filesystem",
        )?.values.days_until_full;
    const days = filesystem(disk.document?.data);
    expect(days).toBeGreaterThan(0);
    const doctor = await stack.run(["ops", "doctor", "--json"], person);
    expect(filesystem(doctor.document?.data)).toBe(days);
    // The default call above reads 24h; one explicit window shows --since
    // reaches the route. "normalizes host CPU, uses audit query rows and run
    // bands, and fixes every range" reads each window through the route.
    const since = await stack.run(
      ["ops", "usage", "--since", "31d", "--json"],
      person,
    );
    expect(since.exitCode, since.stdout).toBe(0);
    expect(fixture.parse(since.document?.data)).toMatchObject({
      range: "31d",
      disk: { days_left: days },
    });
    const text = await stack.run(["ops", "usage"], person);
    expect(text.exitCode, text.stderr).toBe(0);
    expect(text.stdout).toContain("days_left");
    expect(text.stdout.split("\n").length).toBeLessThanOrEqual(40);
    const refused = await stack.run(
      ["ops", "usage", "--json"],
      await stack.apiKey("viewer"),
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.document).toMatchObject({
      ok: false,
      http_status: 403,
      refusals: [
        {
          code: "remote.forbidden",
          field: "permission",
          value: "read",
          rule: "ops/read",
          suggestion: "Ask an administrator for the required ops permission.",
        },
      ],
    });
  } finally {
    await stack.close();
  }
}, 240000);
it("keeps doctor available when its latest disk report is unreadable", async () => {
  const id = await fixture.seedDisk();
  try {
    await migrator.query(
      "update run_step set detail=jsonb_set(detail,'{result}','{}'::jsonb) where run_id=$1 and kind='ops' and name='result'",
      [id],
    );
    const result = await fixture.doctor();
    expect(
      result.checks.filter((item) => item.field === "disk_report"),
    ).toEqual([
      {
        code: "ops_health",
        field: "disk_report",
        value: id,
        passed: false,
        rule: "The latest disk report must use the current report format.",
        suggestion: "Run mb ops disk to record a current report.",
        evidence: "failed",
      },
    ]);
    expect(result.items.some((item) => item.name === "capabilities")).toBe(
      true,
    );
  } finally {
    await fixture.removeDisk(id);
  }
});
it("normalizes host CPU, uses audit query rows and run bands, and fixes every range", async () => {
  const id = randomUUID();
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'passed',now()-interval '20 minutes',now()-interval '10 minutes')",
    [id, "a".repeat(40)],
  );
  await migrator.query(
    "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms,at) values('person','usage-test','api',$1,'query','dataset','usage_fixture','allow','ok',100,date_trunc('hour',now())-interval '1 hour'),('person','usage-test','api',$1,'query','dataset','usage_fixture','allow','ok',300,date_trunc('hour',now())-interval '1 hour'),('person','usage-test','api',$1,'query','dataset','usage_fixture','deny','forbidden',900,date_trunc('hour',now())-interval '1 hour')",
    [id],
  );
  try {
    for (const [range, step] of [
      ["24h", 3600],
      ["7d", 3600],
      ["31d", 10800],
    ] as const) {
      const response = await fixture.get(`?range=${range}`);
      expect(response.status).toBe(200);
      const result = fixture.parse(await response.json());
      expect(result.step_seconds).toBe(step);
      expect(result.range).toBe(range);
      const points = result.cpu[0]?.points;
      const maximum = { "24h": 25, "7d": 169, "31d": 249 }[range];
      // Retention can clip the first historical sample.
      expect(points?.length).toBeGreaterThanOrEqual(maximum - 1);
      expect(points?.length).toBeLessThanOrEqual(maximum);
      const first = points?.at(0);
      const second = points?.at(1);
      if (!first || !second) throw new Error("Missing CPU history");
      expect(Date.parse(second.at) - Date.parse(first.at)).toBe(step * 1000);
      expect(result.cpu[0]?.name).toBe("api");
      expect(result.cpu[0]?.points.at(-1)?.value).toBe(25);
      expect(result.memory[0]?.points.at(-1)?.value).toBe(13107200);
      expect(result.memory_total_bytes).toBe(1073741824);
      expect(result.disk.used.length).toBeGreaterThan(25);
      expect(result.disk.size_bytes).toBe(900);
      expect(result.disk.days_left).toBeNull();
      expect(result.disk.full_on).toBeNull();
      expect(result.queries.some((point) => point.value === 2)).toBe(true);
      expect(result.p95_ms.some((point) => point.value === 290)).toBe(true);
      expect(result.budget_p95_ms).toBe(500);
      const run = (
        await migrator.query<{ start: Date; end: Date }>(
          "select started_at as start,finished_at as end from run where id=$1",
          [id],
        )
      ).rows[0];
      if (!run) throw new Error("Missing seeded run");
      expect(result.chain_runs).toContainEqual({
        start: run.start.toISOString(),
        end: run.end.toISOString(),
      });
    }
    const specs = await fixture.specs();
    expect(specs.paths["/api/v1/ops/usage"]?.get).toMatchObject({
      operationId: "ops_usage",
    });
  } finally {
    await migrator.query("delete from run where id=$1", [id]);
    await migrator.query("delete from audit_event where request_id=$1", [id]);
  }
});
it("buckets 31-day queries by UTC day using raw durations and keeps shorter ranges hourly", async () => {
  const id = randomUUID();
  const day = (
    await migrator.query<{ at: Date }>(
      "select date_trunc('day',now(),'UTC')-interval '2 days' as at",
    )
  ).rows[0]?.at;
  if (!day) throw new Error("Missing query seed day");
  await migrator.query(
    "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms,at) select 'person','usage-test','api',$1,'query','dataset','usage_fixture','allow','ok',100,$2::timestamptz+interval '30 minutes' from generate_series(1,20)",
    [id, day],
  );
  await migrator.query(
    "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms,at) values('person','usage-test','api',$1,'query','dataset','usage_fixture','allow','ok',1000,$2::timestamptz+interval '19 hours'),('person','usage-test','api',$1,'query','dataset','usage_fixture','deny','forbidden',90000,$2::timestamptz+interval '19 hours')",
    [id, day],
  );
  try {
    for (const range of ["24h", "7d", "31d"] as const) {
      const response = await fixture.get(`?range=${range}`);
      expect(response.status).toBe(200);
      const result = fixture.parse(await response.json());
      expect(result).toMatchObject({
        queries_step_seconds: range === "31d" ? 86400 : 3600,
      });
      if (range === "31d") {
        expect(result.queries).toContainEqual({
          at: day.toISOString(),
          value: 21,
        });
        expect(result.p95_ms).toContainEqual({
          at: day.toISOString(),
          value: 100,
        });
        expect(result.queries.length).toBeLessThanOrEqual(32);
        expect(
          result.queries.every((point) => point.at.endsWith("T00:00:00.000Z")),
        ).toBe(true);
        const emptyDay = new Date(day.getTime() - 86400000).toISOString();
        expect(result.queries).toContainEqual({ at: emptyDay, value: 0 });
        expect(result.p95_ms).toContainEqual({ at: emptyDay, value: null });
      } else if (range === "7d") {
        expect(result.queries).toContainEqual({
          at: day.toISOString(),
          value: 20,
        });
        expect(result.p95_ms).toContainEqual({
          at: day.toISOString(),
          value: 100,
        });
        const later = new Date(day.getTime() + 19 * 3600000).toISOString();
        expect(result.queries).toContainEqual({ at: later, value: 1 });
        expect(result.p95_ms).toContainEqual({ at: later, value: 1000 });
      } else {
        expect(result.queries.length).toBe(25);
      }
    }
  } finally {
    await migrator.query("delete from audit_event where request_id=$1", [id]);
  }
});
it("reads the same passed disk report computation and returns null before one exists", async () => {
  const incomplete = await fixture.seedDisk(false);
  try {
    const response = await fixture.get();
    expect(response.status).toBe(200);
    const before = fixture.parse(await response.json()).disk;
    expect(before.days_left).toBeNull();
    expect(before.storage).toEqual([]);
  } finally {
    await fixture.removeDisk(incomplete);
  }
  const id = await fixture.seedDisk();
  try {
    await fixture.observeNow();
    const report = await fixture.disk(id);
    const filesystem = report.items.find(
      (item) => item.name === "/data",
    )?.values;
    const response = await fixture.get();
    expect(response.status, JSON.stringify(await response.clone().json())).toBe(
      200,
    );
    const result = fixture.parse(await response.json());
    expect(result.disk.days_left).toBeGreaterThan(0);
    expect(result.disk.days_left).toBe(filesystem?.days_until_full);
    expect(result.disk.full_on).not.toBeNull();
    expect(result.disk.full_on).toBe(filesystem?.full_on);
    // What the report measured on the disk, summed per scope.
    const measured = (scope: string) =>
      report.items
        .filter(
          (item) =>
            item.values.storage_scope === scope &&
            typeof item.values.bytes === "number",
        )
        .reduce((sum, item) => sum + Number(item.values.bytes), 0);
    expect(result.disk.storage).toContainEqual(
      expect.objectContaining({ scope: "warehouse", bytes: 123 }),
    );
    expect(result.disk.storage).toContainEqual(
      expect.objectContaining({ scope: "app_database" }),
    );
    for (const item of result.disk.storage)
      expect(item.bytes).toBe(measured(item.scope));
    expect(new Set(result.disk.storage.map((item) => item.scope)).size).toBe(
      result.disk.storage.length,
    );
  } finally {
    await fixture.removeDisk(id);
  }
});
it("mounts the production adapter and refuses a stack without monitoring with its own code", async () => {
  const response = await from(
    fixture.withoutMonitoring(),
    "/api/v1/ops/usage",
    { headers: { cookie: fixture.reader() } },
  );
  expect(response.status).toBe(503);
  const refusal = await body(response);
  expect(refusal).toMatchObject({
    error: "ops.monitoring_not_configured",
    field: "monitoring",
    value: "not_configured",
  });
  expect(refusal.suggestion).toContain("monitoring");
  const audit = await migrator.query<{ status: string }>(
    "select status from audit_event where request_id=$1 order by at,id",
    [response.headers.get("x-request-id")],
  );
  expect(audit.rows.map((row) => row.status)).toEqual([
    "decided",
    "ops.monitoring_not_configured",
  ]);
});

it("preserves the unavailable response and error audit when monitoring cannot connect", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
  if (!address || typeof address === "string") throw new Error("No test port");
  const response = await from(
    fixture.withMonitoring(new URL(`http://127.0.0.1:${String(address.port)}`)),
    "/api/v1/ops/usage",
    { headers: { cookie: fixture.reader() } },
  );
  expect(response.status).toBe(503);
  expect(await body(response)).toMatchObject({
    error: "unavailable",
    field: "monitoring",
  });
  const audit = await migrator.query<{ status: string }>(
    "select status from audit_event where request_id=$1 order by at,id",
    [response.headers.get("x-request-id")],
  );
  expect(audit.rows.map((row) => row.status)).toEqual([
    "decided",
    "unavailable",
  ]);
});

it("uses the strictest dataset query budget and excludes other measures", async () => {
  const response = await fixture.get();
  expect(response.status).toBe(200);
  expect(fixture.parse(await response.json()).budget_p95_ms).toBe(500);
});

it("keeps data up to at a complete successful chain when later runs fail, have bad steps or load nothing", async () => {
  const good = randomUUID();
  const failed = randomUUID();
  const badStep = randomUUID();
  const withoutLoad = randomUUID();
  try {
    expect(fixture.parse(await (await fixture.get()).json())).toMatchObject({
      data_up_to: null,
    });
    await migrator.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$2,'passed',now()-interval '2 days',now()-interval '47 hours')",
      [good, "a".repeat(40)],
    );
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now()-interval '47 hours',1,'passed')",
      [good],
    );
    const before = fixture.parse(await (await fixture.get()).json());
    expect(before).toMatchObject({
      data_up_to: (
        await migrator.query<{ at: Date }>(
          "select started_at as at from run where id=$1",
          [good],
        )
      ).rows[0]?.at.toISOString(),
    });
    await migrator.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','schedule',$3,'failed',now()-interval '1 hour',now()-interval '30 minutes'),($2,'chain','schedule',$3,'passed',now()-interval '2 hours',now()-interval '90 minutes')",
      [failed, badStep, "a".repeat(40)],
    );
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now()-interval '90 minutes',1,'failed')",
      [badStep],
    );
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now()-interval '30 minutes',1,'passed')",
      [failed],
    );
    // A chain run with skip_load builds new marts from rows loaded earlier.
    await migrator.query(
      "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) values($1,'chain','manual',$2,'passed',now()-interval '20 minutes',now()-interval '10 minutes')",
      [withoutLoad, "a".repeat(40)],
    );
    await migrator.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'load','ops',now()-interval '20 minutes',0,'skipped'),($1,'publish','publish',now()-interval '10 minutes',1,'passed')",
      [withoutLoad],
    );
    const after = fixture.parse(await (await fixture.get()).json());
    expect(after).toMatchObject({
      data_up_to: (
        await migrator.query<{ at: Date }>(
          "select started_at as at from run where id=$1",
          [good],
        )
      ).rows[0]?.at.toISOString(),
    });
    expect(after.chain_runs.at(-1)?.start).not.toBe(
      before.chain_runs.at(-1)?.start,
    );
  } finally {
    await migrator.query("delete from run where id=any($1::uuid[])", [
      [good, failed, badStep, withoutLoad],
    ]);
  }
});
