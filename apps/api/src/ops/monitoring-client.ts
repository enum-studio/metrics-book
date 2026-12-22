import { z } from "zod";
import {
  createMonitoringFetch,
  GuardedFetchError,
  USAGE_KINDS,
  type MonitoringKind,
  type UsageKind,
  type UsageRange,
} from "../http/guarded-fetch.js";
import type { OpsItem } from "../services/ops-contracts.js";

export type MonitoringClient = {
  read(kind: MonitoringKind): Promise<readonly OpsItem[]>;
  readUsage(kind: UsageKind, range: UsageRange): Promise<unknown>;
};
export class MonitoringUnavailable extends Error {
  constructor(
    readonly evidence: "missing" | "failed",
    readonly malformed = false,
  ) {
    super("Monitoring observations are unavailable.");
  }
}
export const UNCONFIGURED_MONITORING: MonitoringClient = Object.freeze({
  read: () => Promise.reject(new MonitoringUnavailable("missing")),
  readUsage: () => Promise.reject(new MonitoringUnavailable("missing")),
});
/** The host name does not exist: nothing with that name runs on the network. */
function unknownHost(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause)
    if (
      "code" in current &&
      (current.code === "ENOTFOUND" || current.code === "EAI_AGAIN")
    )
      return true;
  return false;
}
const LABELS = z.strictObject({
  observation: z
    .enum([
      "size_timestamp",
      "avail_timestamp",
      "restarts",
      "health",
      "health_timestamp",
    ])
    .optional(),
  __name__: z.string().max(100).optional(),
  job: z.string().max(100).optional(),
  instance: z.string().max(200).optional(),
  device: z.string().max(200).optional(),
  mountpoint: z.string().max(200).optional(),
  fstype: z.string().max(40).optional(),
  service: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}(?![\s\S])/)
    .optional(),
});
const SAMPLE = z.tuple([z.number().positive(), z.string().max(100)]);
const ANSWER = z.object({
  status: z.literal("success"),
  data: z.object({
    resultType: z.enum(["vector", "matrix"]),
    result: z
      .array(
        z.object({
          metric: LABELS,
          value: SAMPLE.optional(),
          values: z.array(SAMPLE).max(100).optional(),
        }),
      )
      .max(100),
  }),
});
const METRICS = {
  filesystem: [
    "node_filesystem_size_bytes",
    "node_filesystem_avail_bytes",
    "node_filesystem_size_observed_timestamp_seconds",
    "node_filesystem_avail_observed_timestamp_seconds",
  ],
  images: [
    "metrics_book_images_logical_bytes",
    "metrics_book_host_inventory_timestamp_seconds",
    "metrics_book_host_inventory_failed",
    "metrics_book_host_suid_dumpable",
    "metrics_book_host_core_handler",
    "metrics_book_host_memory_bytes",
    "metrics_book_host_cpus",
    "metrics_book_host_sized_from_memory_bytes",
    "metrics_book_host_sized_from_cpus",
    "metrics_book_container_start_time_seconds",
    "metrics_book_container_restarts",
    "metrics_book_container_healthy",
    "metrics_book_container_health_observed_timestamp_seconds",
  ],
  disk_history: ["filesystem_used_bytes"],
  job_deadlines: [
    "job_last_success_timestamp_seconds",
    "job_next_deadline_timestamp_seconds",
    "job_schedule_observed_timestamp_seconds",
  ],
};
export function createMonitoringClient(
  origin: URL | null,
  password = process.env.VICTORIAMETRICS_PASSWORD,
  /** Whether monitoring has ever read this api; without an answer, assume so. */
  everReported: () => Promise<boolean> = () => Promise.resolve(true),
): MonitoringClient {
  if (origin === null) return UNCONFIGURED_MONITORING;
  const observe = createMonitoringFetch(origin, password);
  // Compose names the monitoring host whether or not its profile was ever
  // started, and a stopped container's name is gone too. So an unknown host is
  // "not set up" only on a stack monitoring never read; after that, an outage.
  // One lookup serves the reads that fail together, and a yes never changes.
  let reportedBefore: Promise<boolean> | undefined;
  const reportedOnce = () => {
    reportedBefore ??= everReported().then(
      (reported) => {
        if (!reported) reportedBefore = undefined;
        return reported;
      },
      () => {
        reportedBefore = undefined;
        return true;
      },
    );
    return reportedBefore;
  };
  const unavailable = async (error: unknown) => {
    const reported = !unknownHost(error) || (await reportedOnce());
    return new MonitoringUnavailable(
      reported ? "failed" : "missing",
      error instanceof GuardedFetchError && error.reason === "invalid",
    );
  };
  return {
    async readUsage(kind, range) {
      if (!USAGE_KINDS.includes(kind))
        throw new GuardedFetchError(
          "address",
          "Only usage observations are accepted.",
        );
      try {
        return await observe(kind, range);
      } catch (error) {
        throw await unavailable(error);
      }
    },
    async read(kind) {
      let answer: unknown;
      try {
        answer = await observe(kind);
      } catch (error) {
        throw await unavailable(error);
      }
      try {
        const { data } = ANSWER.parse(answer);
        if (data.resultType !== (kind === "disk_history" ? "matrix" : "vector"))
          throw new Error("Unexpected series type");
        const items: OpsItem[] = [];
        const names = new Set<string>();
        for (const series of data.result) {
          const metric =
            series.metric.__name__ ??
            (kind === "disk_history" ? "filesystem_used_bytes" : "");
          const required =
            kind === "filesystem" || kind === "disk_history"
              ? ["device", "mountpoint", "fstype"]
              : kind === "job_deadlines"
                ? ["job"]
                : metric.startsWith("metrics_book_container_")
                  ? ["service"]
                  : [];
          const labelsRecord: Record<string, string | undefined> =
            series.metric;
          if (required.some((key) => !labelsRecord[key]))
            throw new Error("Missing metric labels");
          if (!METRICS[kind].includes(metric))
            throw new Error("Unexpected metric");
          const labels = Object.fromEntries(
            Object.entries(series.metric)
              .filter(([key]) => key !== "__name__")
              .toSorted(([left], [right]) => left.localeCompare(right)),
          );
          const name = metric + JSON.stringify(labels);
          if (names.has(name)) throw new Error("Duplicate series");
          names.add(name);
          const samples =
            data.resultType === "matrix"
              ? series.values
              : series.value
                ? [series.value]
                : undefined;
          if (
            samples === undefined ||
            (data.resultType === "matrix"
              ? series.value !== undefined
              : series.values !== undefined)
          )
            throw new Error("Missing samples");
          let previous = 0;
          for (const [timestamp, raw] of samples) {
            const value = Number(raw);
            if (
              !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) ||
              !Number.isFinite(value) ||
              value < 0 ||
              timestamp <= previous ||
              timestamp > Date.now() / 1000 + 60
            )
              throw new Error("Invalid sample");
            previous = timestamp;
            const scalar =
              value <= Number.MAX_SAFE_INTEGER
                ? value
                : /^\d+$/.test(raw)
                  ? raw
                  : undefined;
            if (scalar === undefined) throw new Error("Unsafe value");
            items.push({
              kind,
              name,
              values: {
                ...labels,
                metric,
                value: scalar,
                observed_at: new Date(timestamp * 1000).toISOString(),
              },
            });
            if (items.length > 100) throw new Error("Too many samples");
          }
        }
        const observations = items.filter(
          (item) =>
            (kind !== "filesystem" && kind !== "images") ||
            !String(item.values.metric).endsWith("_observed_timestamp_seconds"),
        );
        if (kind === "filesystem" || kind === "images")
          for (const item of observations.filter(
            (item) =>
              kind === "filesystem" ||
              item.values.metric === "metrics_book_container_healthy",
          )) {
            const observed = items.find(
              (candidate) =>
                candidate.values.metric ===
                  (kind === "filesystem"
                    ? String(item.values.metric).replace(
                        "_bytes",
                        "_observed_timestamp_seconds",
                      )
                    : "metrics_book_container_health_observed_timestamp_seconds") &&
                (kind === "filesystem"
                  ? ["instance", "device", "mountpoint", "fstype"]
                  : ["instance", "service"]
                ).every((key) => candidate.values[key] === item.values[key]),
            );
            const timestamp = observed?.values.value;
            if (
              typeof timestamp !== "number" ||
              timestamp <= 0 ||
              (kind === "filesystem" && timestamp > Date.now() / 1000)
            ) {
              if (kind === "images") {
                item.values.observed_at = null;
                continue;
              }
              throw new Error("Missing or invalid source timestamp");
            }
            item.values.observed_at = new Date(timestamp * 1000).toISOString();
          }
        return observations.toSorted(
          (left, right) =>
            left.name.localeCompare(right.name) ||
            String(left.values.observed_at).localeCompare(
              String(right.values.observed_at),
            ),
        );
      } catch {
        throw new MonitoringUnavailable("failed", true);
      }
    },
  };
}
