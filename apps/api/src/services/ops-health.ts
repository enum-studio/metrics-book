import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import { parse } from "yaml";
import { z } from "zod";
import type { SemanticEngine } from "../semantic/engine.js";
import { opsReport } from "../ops/components.js";
import {
  MonitoringUnavailable,
  type MonitoringClient,
} from "../ops/monitoring-client.js";
import type { MonitoringKind } from "../http/guarded-fetch.js";
import type { OpsBudgets } from "./ops-budgets.js";
import type {
  OpsAction,
  OpsCheck,
  OpsContext,
  OpsItem,
  OpsReport,
  OpsScalar,
  OpsWhoami,
} from "./ops-contracts.js";
import { readSetup, setupItem } from "./ops-version-setup.js";
import { auditTarget } from "./ops-action.js";
import { secretObservations } from "./ops-secrets.js";
import { ServiceError, notFound } from "./query.js";
import type { Secrets } from "./secrets.js";

export type OpsHealth = {
  doctor(context: OpsContext): Promise<OpsReport>;
  whoami(context: OpsContext): Promise<OpsWhoami>;
  disk(context: OpsContext, warehouseRequestId: string): Promise<OpsReport>;
  /** Internal input for an authenticated, authorized and audited ops read. */
  latestDiskReport(): Promise<OpsReport | null>;
};
const REQUIRED_CONTAINERS = [
  "api",
  "postgres",
  "anfra",
  "cerbos",
  "jobs",
] as const;
const DAY = 86400000;
/** Where each next step is, for a check whose cause is on the server. */
const VM_GUIDE =
  "Follow /docs/deploy/vm/#monitoring-on-the-host to turn it on.";
export const MONITORING_DOWN =
  "On the server, run `docker ps -a` to see why the victoriametrics container stopped.";
const COLLECTOR_DOWN =
  "On the server, run `systemctl list-timers 'metrics-book-host-metrics-*'` and read the failed unit's log with `journalctl`.";
/** Monitoring answered without it: nothing says whether it ever ran. */
const COLLECTOR_SILENT =
  "On the server, run `systemctl list-timers 'metrics-book-host-metrics-*'` and `docker ps -a`. Without a timer, follow /docs/deploy/vm/#monitoring-on-the-host; with one, start node_exporter.";
const JOBS_LOG = "On the server, the jobs container's `docker logs` say why.";
const API_LOG = "On the server, the api container's `docker logs` say why.";
/** What waits too long or ended without a result, as the app database counts it. */
const WAITING: Readonly<Record<string, string>> = {
  queue: "No requested job may wait more than 10 minutes.",
  alert_checks:
    "No alert check may wait more than an hour, or have failed all its tries in the last 24 hours.",
};
const CRASH_DUMP_FIX =
  "On the server run `sudo systemctl disable --now apport.service`, put `kernel.core_pattern = core` and `fs.suid_dumpable = 0` in /etc/sysctl.d/90-metrics-book.conf, then run `sudo sysctl --system`";

/** Every scrape of /metrics is audited, so one row proves monitoring ran here. */
export async function monitoringEverRead(
  pool: Pick<Pool, "query">,
): Promise<boolean> {
  const answer = await pool.query<{ read: boolean }>(
    "select exists(select 1 from audit_event where action='read' and status='ok' and resource_kind='ops' and resource_id='metrics') as read",
  );
  return answer.rows[0]?.read !== false;
}
/** The kernel setting is the host's own, readable in every container on it. */
export const readCorePattern = (): Promise<string | null> =>
  readFile("/proc/sys/kernel/core_pattern", "utf8").catch(() => null);
const scalar = (value: string): number | string =>
  Number(value) <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
const metric = (items: readonly OpsItem[], name: string) =>
  items.filter((item) => item.values.metric === name);
const number = (item: OpsItem | undefined) =>
  typeof item?.values.value === "number" ? item.values.value : null;
function everyMetric(
  items: readonly OpsItem[],
  name: string,
  accept: (value: number) => boolean,
) {
  const values = metric(items, name).map(number);
  return (
    values.length > 0 &&
    values.every((value) => value !== null && accept(value))
  );
}
function storageBytes(raw: OpsScalar | undefined): number | string | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : typeof raw === "string" && /^\d+$/.test(raw)
      ? scalar(raw)
      : null;
}

/** The VM cannot report its own death; record its external status page without fetching it. */
export function externalCheck(url: string | null): OpsCheck {
  return {
    code: "external_check",
    field: "monitoring.external_check_url",
    rule:
      url === null
        ? "A check outside the VM must be recorded in monitoring.external_check_url."
        : "External check status page recorded, not verified.",
    value: url,
    passed: true,
    suggestion:
      url === null
        ? "Set monitoring.external_check_url in stack.yml to the https status page of a check outside the VM, then run mb build and deploy."
        : "Check the external status page independently; recorded, not verified.",
    evidence: url === null ? "no_evidence" : "measured",
  };
}
function check(
  report: OpsReport,
  field: string,
  value: OpsScalar,
  passed: boolean,
  rule: string,
  suggestion: string,
  evidence: OpsCheck["evidence"] = "measured",
) {
  const observation: OpsCheck = {
    code: "ops_health",
    field,
    value,
    passed,
    rule,
    suggestion,
    evidence,
  };
  report.checks.push(observation);
  return observation;
}
function inventory(report: OpsReport, items: readonly OpsItem[], now: number) {
  const timestamps = metric(
    items,
    "metrics_book_host_inventory_timestamp_seconds",
  ).map(number);
  const failures = metric(items, "metrics_book_host_inventory_failed").map(
    number,
  );
  const fresh =
    timestamps.length > 0 &&
    timestamps.every(
      (timestamp) =>
        timestamp !== null &&
        timestamp > 0 &&
        timestamp * 1000 <= now &&
        now - timestamp * 1000 <= 120000,
    );
  const passed =
    fresh && failures.length > 0 && failures.every((failed) => failed === 0);
  // Monitoring relays the collector's report, so its own fault comes first.
  const unread = report.checks.find(
    (entry) => entry.field === "monitoring.images",
  );
  return check(
    report,
    "host_inventory",
    null,
    passed,
    "The host collector must have reported every signal within the last 2 minutes.",
    unread?.suggestion ??
      (timestamps.length ? COLLECTOR_DOWN : COLLECTOR_SILENT),
    !timestamps.length
      ? "missing"
      : !fresh
        ? "stale"
        : !passed
          ? "failed"
          : "measured",
  );
}

/**
 * Compose sets every service's core limit to 1 to stop file and pipe dumps.
 * Dependencies can lower their own soft limit to 0 and reopen pipe dumps (|).
 * prlimit requires the caller's real uid and gid to match the target's real,
 * effective and saved ids. Such siblings already share /proc access when
 * dumpable. Socket handlers (@) ignore the limit entirely.
 * A file pattern keeps dumpable processes' credentials from a crash handler.
 */
function crashDumps(
  items: readonly OpsItem[],
  hostInventory: OpsCheck,
  corePattern: string | null,
): OpsCheck {
  const hosts = metric(
    items,
    "metrics_book_host_inventory_timestamp_seconds",
  ).length;
  const dumpable = metric(items, "metrics_book_host_suid_dumpable").map(number);
  const handler = metric(items, "metrics_book_host_core_handler").map(number);
  const evidence = !hostInventory.passed
    ? hostInventory.evidence
    : dumpable.length < hosts || handler.length < hosts
      ? "missing"
      : "measured";
  const measured = evidence === "measured";
  const safe = handler.every((value) => value === 0);
  const rule =
    "The server must write crash dumps to a file, never hand them to another program or socket.";
  // Without the collector the api still sees an unsafe pattern. A safe one
  // proves nothing here: passing needs the collector's whole evidence.
  if (!measured && /^[|@]/.test(corePattern ?? ""))
    return {
      code: "crash_dumps",
      field: "crash_dumps",
      value: "core_pattern=handler",
      passed: false,
      rule,
      suggestion: CRASH_DUMP_FIX,
      evidence: "failed",
    };
  return {
    code: "crash_dumps",
    field: "crash_dumps",
    value: measured
      ? `core_pattern=${safe ? "file" : "handler"},suid_dumpable=${dumpable.map(String).join("/")}`
      : null,
    passed: measured && safe,
    rule,
    suggestion: measured
      ? CRASH_DUMP_FIX
      : hostInventory.passed
        ? "Rerun `sudo /opt/metrics-book/bin/mb host-metrics install` from this core's wheel; an older collector does not report crash dump settings"
        : hostInventory.suggestion,
    evidence,
  };
}

const SIZING_FIX =
  "On the server run `mb sizing apply` with the deploy guide's flags, recreate the sized services, then confirm with `mb sizing check`";
/** A kernel update moves the memory by megabytes, a resize by a gigabyte. */
const SIZING_MEMORY_SLACK = 256 * 2 ** 20;

/**
 * Whether each host still has the memory and CPUs `mb sizing apply` sized the
 * stack from. The collector reads them from the sized file only when
 * `mb host-metrics install --sized-file` named it; without one nothing is
 * compared, which the check says rather than passing on a guess.
 */
function hostSizing(
  items: readonly OpsItem[],
  hostInventory: OpsCheck,
): OpsCheck {
  const hosts = metric(items, "metrics_book_host_inventory_timestamp_seconds");
  const on = (name: string, host: OpsItem) =>
    number(
      metric(items, name).find(
        (item) => item.values.instance === host.values.instance,
      ),
    );
  const found = hosts.map((host) => ({
    memory: on("metrics_book_host_memory_bytes", host),
    cpus: on("metrics_book_host_cpus", host),
    sizedMemory: on("metrics_book_host_sized_from_memory_bytes", host),
    sizedCpus: on("metrics_book_host_sized_from_cpus", host),
  }));
  const rule =
    "The host must have the memory and CPUs `mb sizing apply` sized the stack from.";
  const base = { code: "sizing", field: "sizing", rule };
  if (!hostInventory.passed)
    return {
      ...base,
      value: null,
      passed: false,
      suggestion: hostInventory.suggestion,
      evidence: hostInventory.evidence,
    };
  if (found.some((host) => host.memory === null || host.cpus === null))
    return {
      ...base,
      value: null,
      passed: false,
      suggestion:
        "Rerun `sudo /opt/metrics-book/bin/mb host-metrics install` from this core's wheel; an older collector does not report the host's memory and CPUs",
      evidence: "missing",
    };
  if (
    found.some((host) => host.sizedMemory === null || host.sizedCpus === null)
  )
    return {
      ...base,
      value: null,
      passed: true,
      suggestion:
        "Rerun `sudo /opt/metrics-book/bin/mb host-metrics install` with `--sized-file` and the sized file from `mb sizing apply` to compare them",
      evidence: "no_evidence",
    };
  const mib = (bytes: number | null) => Math.floor((bytes ?? 0) / 2 ** 20);
  return {
    ...base,
    value: found
      .map(
        (host) =>
          `host=${String(mib(host.memory))}MiB/${String(host.cpus)}CPUs,sized_from=${String(mib(host.sizedMemory))}MiB/${String(host.sizedCpus)}CPUs`,
      )
      .join(";"),
    passed: found.every(
      (host) =>
        host.cpus === host.sizedCpus &&
        Math.abs((host.memory ?? 0) - (host.sizedMemory ?? 0)) <=
          SIZING_MEMORY_SLACK,
    ),
    suggestion: SIZING_FIX,
    evidence: "measured",
  };
}

function growth(points: readonly OpsItem[], now: number) {
  const recent = points.filter((point) => {
    const at = Date.parse(String(point.values.observed_at));
    return at >= now - 7 * DAY && at <= now;
  });
  const days = new Set(
    recent.map((point) => String(point.values.observed_at).slice(0, 10)),
  );
  const first = recent[0];
  const last = recent.at(-1);
  if (last && now - Date.parse(String(last.values.observed_at)) > DAY)
    return { slope: null, reason: "stale" };
  if (
    !first ||
    !last ||
    days.size < 3 ||
    Date.parse(String(last.values.observed_at)) -
      Date.parse(String(first.values.observed_at)) <
      2 * DAY
  )
    return { slope: null, reason: "insufficient_daily_points" };
  const anchor = Date.parse(String(first.values.observed_at));
  const samples = recent.map((point) => ({
    x: (Date.parse(String(point.values.observed_at)) - anchor) / DAY,
    y: Number(point.values.value),
  }));
  const xMean =
    samples.reduce((sum, point) => sum + point.x, 0) / samples.length;
  const yMean =
    samples.reduce((sum, point) => sum + point.y, 0) / samples.length;
  const slope =
    samples.reduce(
      (sum, point) => sum + (point.x - xMean) * (point.y - yMean),
      0,
    ) / samples.reduce((sum, point) => sum + (point.x - xMean) ** 2, 0);
  return Number.isFinite(slope) && Math.abs(slope) <= Number.MAX_SAFE_INTEGER
    ? { slope, reason: slope > 0 ? "measured" : "nonpositive_growth" }
    : { slope: null, reason: "unsafe_growth" };
}
const STATE = `select 'catalog' as name,git_sha as value,status,finished_at as observed_at from
  (select * from catalog_sync where status != 'running' and started_at <= $1 order by started_at desc,id desc limit 1) catalog
union all select 'deployment',git_sha,status,finished_at from
  (select * from run where trigger='deploy' and status not in ('running','skipped') and started_at <= $1 order by started_at desc,id desc limit 1) deployment
union all select 'first_job',git_sha,status,finished_at from
  (select * from run where git_sha=$2 and trigger != 'bench' and trigger != 'deploy'
    and started_at >= (select max(finished_at) from run where trigger='deploy' and git_sha=$2 and status='passed')
    and status not in ('running','skipped') and started_at <= $1 order by started_at,id limit 1) first_job
union all select 'queue',count(*)::text,'measured',min(requested_at) from job_request
  where taken_at is null and completed_at is null and requested_at <= $1::timestamptz - interval '10 minutes'
union all select 'alert_checks',count(*)::text,'measured',min(requested_at) from alert_check
  where (status='pending' and requested_at <= $1::timestamptz - interval '1 hour')
    or (status='failed' and attempts=3 and finished_at > $1::timestamptz - interval '24 hours')`;
const EVIDENCE = `select distinct on(job) job,status,finished_at,
  exists(select 1 from run_step where run_id=run.id and kind=case when job='backup' then 'backup' else 'restore' end and status='passed') as recorded
from run where job in ('backup','restore_test') and status not in ('running','skipped') and started_at <= $1 order by job,started_at desc,id desc`;
// The raw lake's weekly copy (stack/runner warehouses/raw_lake.py). A project
// without a raw lake has no such step, and so no check.
const RAW_LAKE_COPY = `select step.status,run.id as run_id,
  max(step.started_at) filter (where step.status='passed') over () as copied_at
from run_step step join run on run.id=step.run_id
where step.kind='dbt_build' and step.name='lake_raw_copy' and run.trigger!='bench'
  and step.started_at <= $1 order by step.started_at desc,step.id desc limit 1`;
/** A copy each week, and a night more for a build that started later. */
const RAW_LAKE_COPY_DAYS = 8;
// `held`: why the lineage step stopped a run before publish. The runner writes
// that text from column and tag names (new_locks.py), never a page or a value.
const SCHEDULED = `select distinct on(job) job,status,finished_at,
  (select left(detail->>'message',2048) from run_step where run_id=run.id and kind='lineage' and name='new_locks' and status='failed' order by id desc limit 1) as held
from run where trigger='schedule' and status not in ('running','skipped')
  and started_at <= $1 order by job,started_at desc,id desc`;

function diskRefusal(
  code:
    | "ops_invalid_input"
    | "ops_pending"
    | "ops_request_failed"
    | "ops_no_evidence",
  id: string,
  rule: string,
) {
  return new ServiceError(
    code === "ops_invalid_input" ? 400 : 409,
    code,
    rule,
    undefined,
    {
      field: "warehouse_request_id",
      value: id.slice(0, 120),
      rule,
      suggestion:
        code === "ops_pending" ? `mb ops request ${id}` : "mb ops disk",
    },
  );
}
export function createOpsHealth(deps: {
  pool: Pool;
  act: OpsAction;
  engine: SemanticEngine;
  monitoring: MonitoringClient;
  gitSha: string;
  projectRoot: string;
  budgets: OpsBudgets;
  externalCheckUrl: string | null;
  /** The Secrets page's own counts; without them both checks say nothing was reported. */
  secrets?: Pick<Secrets, "counts">;
  /** The kernel's core_pattern, or null where it cannot be read. */
  corePattern?: () => Promise<string | null>;
  /** When this api started: a version no job has run for is at least as old. */
  startedAt?: Date;
}): OpsHealth {
  const { pool, act, engine, monitoring, gitSha, projectRoot, budgets } = deps;
  const externalCheckUrl = deps.externalCheckUrl;
  const startedAt = deps.startedAt ?? new Date();
  const report = (): OpsReport => ({
    as_of: new Date().toISOString(),
    git_sha: gitSha,
    items: [],
    checks: [],
    next_cursor: null,
  });
  const finish = (result: OpsReport) => {
    result.as_of = new Date().toISOString();
    result.items.sort(
      (left, right) =>
        left.kind.localeCompare(right.kind) ||
        left.name.localeCompare(right.name),
    );
    result.checks.sort((left, right) => left.field.localeCompare(right.field));
    if (result.items.length > 100)
      throw new ServiceError(
        503,
        "unavailable",
        "Health evidence exceeds its bound.",
        undefined,
        {
          field: "items",
          value: result.items.length,
          rule: "At most 100 items.",
          suggestion: "Reduce inventory cardinality and run mb ops doctor.",
        },
      );
    return opsReport.parse(result);
  };
  const observations = async (result: OpsReport, kind: MonitoringKind) => {
    try {
      return await monitoring.read(kind);
    } catch (error) {
      if (!(error instanceof MonitoringUnavailable)) throw error;
      if (error.malformed)
        throw new ServiceError(
          503,
          "unavailable",
          "Monitoring returned malformed observations.",
          undefined,
          {
            field: `monitoring.${kind}`,
            value: "invalid",
            rule: "Monitoring must return valid bounded observations.",
            suggestion: "mb ops doctor",
          },
        );
      check(
        result,
        `monitoring.${kind}`,
        null,
        false,
        "Monitoring must run and answer.",
        error.evidence === "missing" ? VM_GUIDE : MONITORING_DOWN,
        error.evidence,
      );
      return [];
    }
  };
  const readDisk = async (warehouseRequestId: string): Promise<OpsReport> => {
    if (
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(warehouseRequestId)
    )
      throw diskRefusal(
        "ops_invalid_input",
        warehouseRequestId,
        "Use a canonical request UUID.",
      );
    const request = (
      await pool.query<{ status: string | null; run_id: string | null }>(
        `select run.status,job_request.run_id from job_request left join run on run.id=job_request.run_id where job_request.id=$1 and job_request.job='ops_disk' and (run.id is null or run.job='ops_disk')`,
        [warehouseRequestId],
      )
    ).rows[0];
    if (!request) throw notFound("ops_not_found");
    if (request.status !== "passed")
      throw diskRefusal(
        request.status === null || request.status === "running"
          ? "ops_pending"
          : "ops_request_failed",
        warehouseRequestId,
        "A passed ops_disk request is required.",
      );
    // Never read result JSON until the completed job has been established.
    const stored = (
      await pool.query<{ result: unknown }>(
        `select detail->'result' as result from run_step where run_id=$1 and kind='ops' and name='result' and status='passed' and octet_length(detail::text)<=1048576 order by id desc limit 1`,
        [request.run_id],
      )
    ).rows[0];
    const warehouse = opsReport
      .extend({
        as_of: z.iso
          .datetime({ offset: true })
          .transform((value) => new Date(value).toISOString()),
      })
      .safeParse(stored?.result);
    if (!warehouse.success)
      throw diskRefusal(
        "ops_no_evidence",
        warehouseRequestId,
        "A bounded recorded OpsReport result is required.",
      );
    const result = report();
    const warehouseRows = warehouse.data.items.filter(
      (item) => item.values.storage_scope === "warehouse",
    );
    let warehousePassed = warehouseRows.length > 0;
    let warehouseEvidence: OpsCheck["evidence"] = warehouseRows.length
      ? "measured"
      : "missing";
    let warehouseBytes = 0n;
    if (!warehouseRows.length)
      warehouseRows.push({
        kind: "storage",
        name: "warehouse",
        values: {},
      });
    for (const item of warehouseRows) {
      const bytes = storageBytes(item.values.bytes);
      const at =
        typeof item.values.observed_at === "string"
          ? Date.parse(item.values.observed_at)
          : NaN;
      const dated = at <= Date.now() && Date.now() - at <= 120000;
      const status = bytes === null ? "missing" : dated ? "measured" : "stale";
      if (status !== "measured") {
        warehousePassed = false;
        warehouseEvidence = status;
      }
      if (bytes !== null) warehouseBytes += BigInt(bytes);
      result.items.push({
        kind: "storage",
        name:
          /^[a-z][a-z0-9_.-]{0,63}$/.exec(item.name)?.[0] === item.name
            ? item.name
            : "warehouse",
        values: {
          storage_scope: "warehouse",
          bytes,
          observed_at: Number.isFinite(at) ? new Date(at).toISOString() : null,
          growth_bytes_per_day: null,
          days_until_full: null,
          status,
        },
      });
    }
    check(
      result,
      "warehouse",
      warehousePassed ? scalar(warehouseBytes.toString()) : null,
      warehousePassed,
      "Warehouse bytes require a completed measurement no older than 120 seconds.",
      "mb ops disk",
      warehouseEvidence,
    );
    const recordedPassed = warehouse.data.checks.every((entry) => entry.passed);
    check(
      result,
      "warehouse_result",
      recordedPassed ? warehouse.data.checks.length : null,
      recordedPassed,
      "Recorded warehouse checks must pass.",
      "mb ops disk",
      recordedPassed ? "measured" : "failed",
    );
    const size = (
      await pool.query<{ bytes: string }>(
        "select pg_database_size(current_database())::text as bytes",
      )
    ).rows[0];
    if (!size) throw new Error("Missing database size");
    result.items.push({
      kind: "storage",
      name: "app_database",
      values: {
        storage_scope: "app_database",
        bytes: scalar(size.bytes),
        observed_at: result.as_of,
        growth_bytes_per_day: null,
        days_until_full: null,
        status: "measured",
      },
    });
    const host = await observations(result, "images");
    const fresh = inventory(result, host, Date.now()).passed;
    const images = metric(host, "metrics_book_images_logical_bytes");
    const sizes = images.map((item) => storageBytes(item.values.value));
    const complete = sizes.length > 0 && sizes.every((size) => size !== null);
    const maximum = sizes.reduce<bigint>(
      (current, size) =>
        size !== null && BigInt(size) > current ? BigInt(size) : current,
      0n,
    );
    const imageBytes = complete ? scalar(maximum.toString()) : null;
    const dates = images.map((item) =>
      Date.parse(String(item.values.observed_at)),
    );
    const sampledAt = Date.now();
    const dated =
      dates.length > 0 &&
      dates.every((at) => at <= sampledAt && sampledAt - at <= 120000);
    const measured = fresh && dated && complete;
    result.items.push({
      kind: "storage",
      name: "images",
      values: {
        storage_scope: "images_logical",
        bytes: measured ? imageBytes : null,
        observed_at: dated ? new Date(Math.min(...dates)).toISOString() : null,
        growth_bytes_per_day: null,
        days_until_full: null,
        status: measured ? "measured" : "unavailable",
      },
    });
    check(
      result,
      "image_sizes",
      imageBytes,
      measured,
      "All logical image observations must be valid and <=120 seconds old. Duplicate totals use the maximum.",
      "mb ops doctor",
      !images.length
        ? "missing"
        : !complete
          ? "failed"
          : !dated
            ? "stale"
            : !fresh
              ? "failed"
              : "measured",
    );
    const filesystems = await observations(result, "filesystem");
    const keys = ["instance", "device", "mountpoint", "fstype"];
    const sameSeries = (left: OpsItem, right: OpsItem) =>
      keys.every((key) => left.values[key] === right.values[key]);
    const capacities = metric(filesystems, "node_filesystem_size_bytes");
    const availableSeries = metric(filesystems, "node_filesystem_avail_bytes");
    const paired =
      filesystems.length > 0 &&
      capacities.every((item) =>
        availableSeries.some((peer) => sameSeries(item, peer)),
      ) &&
      availableSeries.every((item) =>
        capacities.some((peer) => sameSeries(item, peer)),
      );
    check(
      result,
      "filesystems",
      filesystems.length || null,
      paired,
      "Each filesystem requires both capacity and availability.",
      "mb ops disk",
      paired ? "measured" : "missing",
    );
    const history = await observations(result, "disk_history");
    const series = filesystems.filter(
      (item, index) =>
        index === filesystems.findIndex((peer) => sameSeries(item, peer)),
    );
    for (const representative of series) {
      const same = (item: OpsItem) => sameSeries(item, representative);
      const capacity = capacities.find(same);
      const available = availableSeries.find(same);
      const total = number(capacity);
      const free = number(available);
      const usage =
        total !== null && free !== null && free <= total ? total - free : null;
      const fitted = growth(history.filter(same), Date.now());
      const dated = [capacity, available].every(
        (item) =>
          item !== undefined &&
          Date.now() - Date.parse(String(item.values.observed_at)) <= 120000,
      );
      check(
        result,
        `filesystem.${String(representative.values.mountpoint)}`,
        usage,
        fresh && dated && usage !== null,
        "Filesystem observations must be complete and <=120 seconds old.",
        "mb ops disk",
        !capacity || !available || usage === null
          ? "missing"
          : !dated
            ? "stale"
            : "measured",
      );
      const slope = fitted.slope;
      const daysUntilFull =
        fresh && dated && slope !== null && slope > 0 && free !== null
          ? free / slope
          : null;
      result.items.push({
        kind: "storage",
        name: String(representative.values.mountpoint),
        values: {
          storage_scope: "vm_filesystem",
          bytes: usage,
          free_bytes: free,
          observed_at: capacity?.values.observed_at ?? null,
          growth_bytes_per_day: fresh && dated ? slope : null,
          days_until_full: daysUntilFull,
          full_on:
            daysUntilFull !== null && capacity
              ? new Date(
                  Date.parse(String(capacity.values.observed_at)) +
                    daysUntilFull * DAY,
                ).toISOString()
              : null,
          status:
            fresh && dated && usage !== null ? fitted.reason : "unavailable",
        },
      });
    }
    return finish(result);
  };
  const latestDiskReport = async () => {
    const latest = (
      await pool.query<{ id: string }>(
        "select job_request.id from job_request join run on run.id=job_request.run_id where job_request.job='ops_disk' and run.job='ops_disk' and run.status='passed' and exists(select 1 from run_step where run_id=run.id and kind='ops' and name='result' and status='passed' and detail->'result' is not null and octet_length(detail::text)<=1048576) order by run.finished_at desc,run.id desc limit 1",
      )
    ).rows[0];
    return latest ? readDisk(latest.id) : null;
  };
  return {
    whoami: (context) =>
      act(context, "read", "whoami", () =>
        Promise.resolve({
          id: context.principal.id,
          kind: context.principal.kind,
          roles: [...context.principal.roles].sort(),
        }),
      ),
    doctor: (context) =>
      act(context, "read", "doctor", async () => {
        const result = report();
        let disk: OpsReport | null;
        try {
          disk = await latestDiskReport();
        } catch (error) {
          if (
            !(error instanceof ServiceError) ||
            error.code !== "ops_no_evidence"
          )
            throw error;
          check(
            result,
            "disk_report",
            error.value,
            false,
            "The latest disk report must use the current report format.",
            "Run mb ops disk to record a current report.",
            "failed",
          );
          disk = null;
        }
        if (disk)
          result.items.push(
            ...disk.items.filter(
              (item) => item.values.storage_scope === "vm_filesystem",
            ),
          );
        const now = Date.parse(result.as_of);
        // Only an explanation of checks that fail, so a report without it is
        // complete and reads as the faults alone.
        const setup = await readSetup(pool, gitSha, startedAt).catch(
          () => null,
        );
        const deadlines = await observations(result, "job_deadlines");
        const deadlinesUnread = result.checks.find(
          (entry) => entry.field === "monitoring.job_deadlines",
        );
        try {
          const state = (
            await pool.query<{
              name: string;
              value: string;
              status: string;
              observed_at: Date | null;
            }>(STATE, [result.as_of, gitSha])
          ).rows;
          check(
            result,
            "postgres",
            true,
            true,
            "The app database must answer a query.",
            "mb ops doctor",
          );
          for (const name of [
            "catalog",
            "deployment",
            "first_job",
            "queue",
            "alert_checks",
          ]) {
            const row = state.find((entry) => entry.name === name);
            const passed =
              row !== undefined &&
              (name in WAITING
                ? row.value === "0"
                : row.value === gitSha &&
                  (row.status === "passed" ||
                    (name === "catalog" && row.status === "skipped")) &&
                  row.observed_at !== null);
            check(
              result,
              name,
              row?.value ?? null,
              passed,
              WAITING[name] ?? "It must have passed on the deployed version.",
              name === "alert_checks" ? API_LOG : JOBS_LOG,
              row ? "measured" : "missing",
            );
          }
          const evidence = (
            await pool.query<{
              job: string;
              status: string;
              finished_at: Date | null;
              recorded: boolean;
            }>(EVIDENCE, [result.as_of])
          ).rows;
          for (const [job, age] of [
            ["backup", 26 / 24],
            ["restore_test", 32],
          ] as const) {
            const row = evidence.find((entry) => entry.job === job);
            const at = row?.finished_at?.getTime();
            const valid =
              row?.status === "passed" &&
              row.recorded &&
              at !== undefined &&
              at <= now &&
              now - at < age * DAY;
            check(
              result,
              job,
              row?.finished_at?.toISOString() ?? null,
              valid,
              job === "backup"
                ? "A backup must have passed within the last 26 hours."
                : "A restore of a backup must have passed within the last 32 days.",
              job === "backup" ? JOBS_LOG : "mb ops restore-test",
              !row
                ? "missing"
                : row.status !== "passed" || !row.recorded
                  ? "failed"
                  : valid
                    ? "measured"
                    : "stale",
            );
          }
          const copy = (
            await pool.query<{
              status: string;
              run_id: string;
              copied_at: Date | null;
            }>(RAW_LAKE_COPY, [result.as_of])
          ).rows[0];
          if (copy) {
            const kept =
              copy.copied_at !== null &&
              now - copy.copied_at.getTime() < RAW_LAKE_COPY_DAYS * DAY;
            const passed = copy.status === "passed" && kept;
            check(
              result,
              "raw_lake_copy",
              copy.copied_at?.toISOString() ?? null,
              passed,
              kept || copy.copied_at === null
                ? "The raw lake's latest copy must have passed. The nightly numbers do not wait for it."
                : `The raw lake must have been copied within ${String(RAW_LAKE_COPY_DAYS)} days. Until it is, rows deleted at a source stay on the disk longer than the two weeks promised.`,
              copy.status !== "passed"
                ? `Run mb ops run ${copy.run_id} to read why the copy failed. The first build a day later tries again.`
                : "The next dbt build copies the raw lake: run mb ops refresh, or wait for the scheduled transform.",
              copy.status !== "passed" ? "failed" : kept ? "measured" : "stale",
            );
          }
          const scheduled = (
            await pool.query<{
              job: string;
              status: string;
              finished_at: Date | null;
              held: string | null;
            }>(SCHEDULED, [result.as_of])
          ).rows;
          try {
            const config = z
              .object({
                schedules: z.array(z.object({ job: z.string() })),
              })
              .parse(
                parse(await readFile(join(projectRoot, "stack.yml"), "utf8")),
              );
            for (const schedule of config.schedules) {
              const rows = deadlines.filter(
                (item) => item.values.job === schedule.job,
              );
              const last = scheduled.find((row) => row.job === schedule.job);
              const passed =
                everyMetric(
                  rows,
                  "job_last_success_timestamp_seconds",
                  (value) => value > 0 && value * 1000 <= now,
                ) &&
                everyMetric(
                  rows,
                  "job_next_deadline_timestamp_seconds",
                  (value) => value * 1000 >= now,
                ) &&
                everyMetric(
                  rows,
                  "job_schedule_observed_timestamp_seconds",
                  (value) =>
                    value * 1000 <= now && now - value * 1000 <= 120000,
                ) &&
                last?.status === "passed" &&
                last.finished_at !== null;
              check(
                result,
                `schedule.${schedule.job}`,
                last?.finished_at?.toISOString() ?? null,
                passed,
                "The last scheduled run must have passed, and the next must not be late.",
                deadlinesUnread && last?.status === "passed"
                  ? deadlinesUnread.suggestion
                  : (last?.held ?? JOBS_LOG),
                passed
                  ? "measured"
                  : // The last run passed; only whether the next is late is unknown.
                    deadlinesUnread && last?.status === "passed"
                    ? "missing"
                    : "failed",
              );
            }
          } catch {
            check(
              result,
              "schedules",
              null,
              false,
              "Committed schedules must be readable.",
              "mb check --all",
              "failed",
            );
          }
        } catch {
          check(
            result,
            "postgres",
            null,
            false,
            "The app database must answer a query.",
            "On the server, the postgres container's `docker logs` say why.",
            "failed",
          );
        }
        try {
          const status = await engine.status();
          check(
            result,
            "anfra",
            status.ok,
            status.ok,
            "The query engine must answer.",
            "On the server, the anfra container's `docker logs` say why.",
          );
        } catch {
          check(
            result,
            "anfra",
            null,
            false,
            "The query engine must answer.",
            "On the server, the anfra container's `docker logs` say why.",
            "failed",
          );
        }
        const host = await observations(result, "images");
        const hostInventory = inventory(result, host, Date.now());
        const containers = metric(host, "metrics_book_container_healthy");
        const services = new Set(
          containers.map((item) => String(item.values.service)),
        );
        const failed = new Set<string>([
          ...REQUIRED_CONTAINERS.filter((service) => !services.has(service)),
          ...containers
            .filter((item) => number(item) !== 1)
            .map((item) => String(item.values.service)),
        ]);
        const sampledAt = Date.now();
        const evidence = !hostInventory.passed
          ? hostInventory.evidence
          : !containers.length ||
              containers.some((item) => item.values.observed_at === null)
            ? "missing"
            : containers.every((item) => {
                  const at = Date.parse(String(item.values.observed_at));
                  return at > 0 && at <= sampledAt && sampledAt - at <= 120000;
                })
              ? "measured"
              : "stale";
        const measured = evidence === "measured";
        result.checks.push({
          code: "containers",
          field: "containers",
          value: measured
            ? failed.size
              ? [...failed].sort().join(",")
              : services.size
            : null,
          passed: measured && failed.size === 0,
          rule: "Every required container must run and be healthy, as the host collector saw within the last 2 minutes.",
          suggestion: measured
            ? "Start the service; `docker ps -a` on the server shows why it stopped"
            : hostInventory.suggestion,
          evidence,
        });
        result.checks.push(
          crashDumps(host, hostInventory, (await deps.corePattern?.()) ?? null),
          hostSizing(host, hostInventory),
        );
        for (const item of host.filter((entry) =>
          String(entry.values.metric).startsWith("metrics_book_container_"),
        ))
          result.items.push(item);
        result.items.push({
          kind: "monitoring",
          name: "capabilities",
          values: {
            mode: "restarts_only",
            container_utilization: null,
            status: "unavailable",
          },
        });
        const transformChecks = new Set<string>();
        try {
          for (const observation of await budgets.measure(new Date(now))) {
            if (observation.of_transform)
              transformChecks.add(observation.field);
            const { code, field, value, rule, passed, suggestion, evidence } =
              observation;
            result.checks.push({
              code,
              field,
              value,
              rule,
              passed,
              suggestion,
              evidence,
            });
          }
        } catch {
          check(
            result,
            "budgets",
            null,
            false,
            "Budget evidence must be readable.",
            "mb ops check",
            "failed",
          );
        }
        const secrets = await secretObservations(
          context.principal,
          deps.secrets,
        );
        result.items.push(...secrets.items);
        result.checks.push(externalCheck(externalCheckUrl), ...secrets.checks);
        const item = setupItem(setup, result.checks, transformChecks, gitSha);
        if (item && result.items.length < 100) result.items.push(item);
        return finish(result);
      }),
    disk: (context, warehouseRequestId) =>
      act(context, "read", auditTarget(warehouseRequestId) ?? "disk", () =>
        readDisk(warehouseRequestId),
      ),
    latestDiskReport,
  };
}
