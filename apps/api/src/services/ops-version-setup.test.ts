import { describe, expect, it } from "vitest";
import type { OpsCheck } from "./ops-contracts.js";
import {
  setupState,
  waitingChecks,
  type SetupRun,
} from "./ops-version-setup.js";

const NOW = new Date("2026-11-02T10:30:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const run = (
  job: string,
  status: string,
  startedMinutesAgo: number,
  more: Partial<SetupRun> = {},
): SetupRun => ({
  id: `${job}-${String(startedMinutesAgo)}`,
  job,
  status,
  abandoned: false,
  started_at: ago(startedMinutesAgo),
  finished_at: status === "running" ? null : ago(startedMinutesAgo - 1),
  error: null,
  step: null,
  ...more,
});
const state = (
  runs: SetupRun[],
  request?: { job: string; requested_at: Date },
  apiAge = 60,
) => setupState(runs, request, ago(apiAge), NOW);

describe("where a new version stands", () => {
  it("is running while its job runs, however long that takes", () => {
    expect(
      state([run("chain", "running", 90), run("catalog", "passed", 95)]),
    ).toMatchObject({
      status: "running",
      job: "chain",
      run_id: "chain-90",
      since: ago(90).toISOString(),
      error: null,
    });
  });
  it("names the run that builds, not the one waiting for its lock", () => {
    expect(
      state([run("chain", "running", 1), run("catalog", "running", 4)]),
    ).toMatchObject({ status: "running", job: "catalog" });
  });
  it("is queued for a few minutes, then counts as not started", () => {
    const queued = (minutes: number) =>
      state([], { job: "catalog", requested_at: ago(minutes) });
    expect(queued(4)).toMatchObject({ status: "queued", job: "catalog" });
    expect(queued(5)).toMatchObject({
      status: "not_started",
      job: "catalog",
      since: ago(5).toISOString(),
    });
  });
  it("waits a few minutes for the next job after one ends", () => {
    expect(state([run("catalog", "passed", 5)])).toMatchObject({
      status: "starting",
      job: null,
      since: ago(4).toISOString(),
    });
    expect(state([run("catalog", "passed", 6)])).toMatchObject({
      status: "not_started",
    });
  });
  it("counts from the api's start when no job has run at all", () => {
    expect(state([], undefined, 4)).toMatchObject({ status: "starting" });
    expect(state([], undefined, 5)).toMatchObject({ status: "not_started" });
  });
  it("is failed as soon as a job fails, even beside one that still runs", () => {
    const failed = run("catalog", "failed", 8, {
      error: "catalog_failed",
      step: "catalog",
    });
    for (const runs of [[failed], [run("chain", "running", 2), failed]])
      expect(state(runs)).toMatchObject({
        status: "failed",
        job: "catalog",
        error: "catalog_failed",
        step: "catalog",
        since: ago(7).toISOString(),
      });
  });
  it("never stays calm over a run whose runner is gone", () => {
    expect(
      state([run("chain", "running", 30, { abandoned: true })]),
    ).toMatchObject({ status: "failed", error: "runner_stopped" });
  });
  it("leaves a failure behind only once the same job runs again", () => {
    const failed = run("chain", "failed", 20);
    expect(state([run("chain", "running", 2), failed])).toMatchObject({
      status: "running",
    });
    expect(
      state([failed], { job: "chain", requested_at: ago(1) }),
    ).toMatchObject({ status: "failed" });
    expect(state([run("chain", "skipped", 2), failed])).toMatchObject({
      status: "failed",
    });
  });
  it("is over once a chain or transform passed, whatever came after", () => {
    for (const job of ["chain", "transform"])
      expect(
        state([run("chain", "failed", 5), run(job, "passed", 600)]),
      ).toBeNull();
  });
});

it("takes only the checks that wait, and never one that found a fault", () => {
  const SHA = "a".repeat(40);
  const check = (
    field: string,
    value: OpsCheck["value"],
    evidence: OpsCheck["evidence"],
    passed = false,
  ): OpsCheck => ({
    code: field,
    field,
    value,
    rule: "",
    passed,
    suggestion: "",
    evidence,
  });
  const checks = [
    check("catalog", "b".repeat(40), "measured"),
    check("deployment", SHA, "measured"),
    check("first_job", null, "missing"),
    check("transform_freshness", null, "missing"),
    check("transform_wall_time", 9, "failed"),
    check("query_p95", 900, "measured"),
    check("backup", null, "missing"),
    check("queue", "0", "measured", true),
  ];
  const transforms = new Set(["transform_freshness", "transform_wall_time"]);
  expect(waitingChecks(checks, transforms, SHA, false)).toEqual([
    "catalog",
    "first_job",
    "transform_freshness",
  ]);
  // A failed setup is the one cause of all of them.
  expect(waitingChecks(checks, transforms, SHA, true)).toEqual([
    "catalog",
    "deployment",
    "first_job",
    "transform_freshness",
    "transform_wall_time",
  ]);
});
