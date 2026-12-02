import { readVictoriaMetricsUrl } from "../config.js";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { usageFixture } from "../../test/ops-usage.js";
import { migrator } from "../../test/service-account.js";
await vi.hoisted(async () => {
  const database = await import("../../test/database.js");
  await database.isolateDatabase("ops_work");
});

const fixture = await usageFixture();
beforeAll(() => fixture.start(), 240000);
afterAll(() => fixture.close());
it("checks credentials and ops/read before validation or monitoring, and audits refusals", async () => {
  expect((await fixture.get("", "")).status).toBe(401);
  for (const role of ["viewer", "ops_runner", "ops_rollback"]) {
    const response = await fixture.get(
      "?query=up",
      await fixture.cookie([role]),
    );
    expect(response.status).toBe(403);
    const audit = await migrator.query<{ decision: string; status: string }>(
      "select decision,status from audit_event where request_id=$1",
      [response.headers.get("x-request-id")],
    );
    expect(audit.rows).toEqual([{ decision: "deny", status: "forbidden" }]);
  }
  for (const input of [
    "?query=up",
    "?url=http://127.0.0.1",
    "?range=1h",
    "?range=24h&range=7d",
    "?step=1",
  ]) {
    const response = await fixture.get(input);
    expect(response.status).toBe(400);
    const audit = await migrator.query<{ decision: string; status: string }>(
      "select status from audit_event where request_id=$1 order by at,id",
      [response.headers.get("x-request-id")],
    );
    expect(audit.rows.map((row) => row.status)).toEqual([
      "decided",
      "ops_invalid_input",
    ]);
  }
});
it("does not return monitoring data without the final audit write", async () => {
  const response = await fixture.withFailedAudit();
  expect(response.status).toBe(503);
});
it("refuses foreign origins after authentication", async () => {
  expect(readVictoriaMetricsUrl({})).toBeNull();
  for (const url of [
    "invalid",
    "file:///tmp",
    "http://vm/path",
    "http://user:synthetic@vm/",
    "http://vm/?query=up",
    "http://vm/#x",
  ])
    expect(() => readVictoriaMetricsUrl({ VICTORIAMETRICS_URL: url })).toThrow(
      "VICTORIAMETRICS_URL",
    );
  const foreign: Record<string, string>[] = [
    { origin: "https://attacker.invalid" },
    { "sec-fetch-site": "cross-site" },
  ];
  for (const headers of foreign) {
    expect((await fixture.get("", fixture.reader(), headers)).status).toBe(403);
  }
});
it("bounds real VictoriaMetrics response bytes and deadline", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => {
    timeout.mockRestore();
  });
  const timedOut = await fixture.whilePaused();
  expect(timeout).toHaveBeenCalledWith(5000);
  expect(timedOut.status).toBe(503);
  const expired = timeout.mock.results.filter(
    (result, index) =>
      timeout.mock.calls[index]?.[0] === 5000 &&
      result.type === "return" &&
      result.value.aborted &&
      result.value.reason instanceof DOMException &&
      result.value.reason.name === "TimeoutError",
  );
  expect(expired.length).toBeGreaterThan(0);
  await fixture.addLargeHistory();
  expect((await fixture.get("?range=31d")).status).toBe(503);
});
