import { getRouteApi } from "@tanstack/react-router";
import { LoadChart } from "../admin/ops/chart";
import { Doctor } from "../admin/ops/doctor";
import { Slowest } from "../admin/ops/page";
import type { Usage } from "../admin/ops/usage";

const HOUR_MS = 3_600_000;
const GIB = 2 ** 30;
const END = Date.parse("2026-11-26T09:00:00Z");

function exampleUsage(range: Usage["range"]): Usage {
  const hours = { "24h": 24, "7d": 168, "31d": 744 }[range];
  const stepHours = range === "31d" ? 3 : 1;
  const points = (example: (index: number) => number) =>
    Array.from({ length: hours / stepHours }, (_, index) => ({
      at: new Date(
        END - (hours - stepHours * (index + 1)) * HOUR_MS,
      ).toISOString(),
      value: example(index),
    }));
  return {
    range,
    step_seconds: stepHours * 3600,
    queries_step_seconds: stepHours * 3600,
    data_up_to: "2026-11-26T07:34:00Z",
    chain_runs: [
      { start: "2026-11-26T07:30:00Z", end: "2026-11-26T07:34:00Z" },
    ],
    cpu: [
      { name: "anfra", points: points((index) => 1 + (index % 4) / 2) },
      { name: "postgres", points: points((index) => 0.5 + (index % 3) / 4) },
    ],
    memory_total_bytes: 32 * GIB,
    memory: [
      {
        name: "anfra",
        points: points((index) => (0.35 + (index % 3) / 40) * GIB),
      },
      {
        name: "postgres",
        points: points((index) => (0.12 + (index % 5) / 50) * GIB),
      },
    ],
    disk: {
      used: points((index) => (73 + (index % 8) / 5) * GIB),
      size_bytes: 512 * GIB,
      days_left: null,
      full_on: null,
      storage: [
        { scope: "warehouse", bytes: 41 * GIB, observed_at: null },
        { scope: "app_database", bytes: 6 * GIB, observed_at: null },
        { scope: "images_logical", bytes: 9 * GIB, observed_at: null },
      ],
    },
    queries: points((index) => 4 + (index % 7) * 3),
    p95_ms: points((index) => 152 + (index % 7) * 8),
    budget_p95_ms: 500,
  };
}

const EXAMPLE_CHECKS = [
  ["api", "The API must answer /health.", true],
  ["anfra", "The query engine must answer.", true],
  ["postgres", "The app database must answer a query.", true],
  ["warehouse.publication", "Recorded warehouse checks must pass.", true],
].map(([field, rule, value]) => ({
  code: "ops_health",
  field: String(field),
  rule: String(rule),
  value: Boolean(value),
  passed: true,
  suggestion: "mb ops doctor",
  evidence: "measured" as const,
}));

const step = (name: string, kind: string, ms: number) => ({
  kind,
  name,
  values: { wall_ms: ms, p95_ms: ms },
});

export default function DemoOperations() {
  const { range, measure } = getRouteApi(
    "/shell/notree/administration/admin/ops",
  ).useSearch();
  const usage = exampleUsage(range);
  return (
    <>
      <section className="panel min-w-0" aria-labelledby="ops-checks">
        <h2 className="section-title" id="ops-checks">
          Health checks
        </h2>
        <Doctor checks={EXAMPLE_CHECKS} />
      </section>
      <LoadChart usage={usage} graph={measure ?? "cpu"} />
      <div className="ops-slowest">
        <Slowest
          title="Slowest pipeline steps"
          window="Latest run, 26 Nov 2026, 07:30"
          measure="wall_ms"
          items={[
            step("Build the warehouse", "dbt_build", 194_000),
            step("Refresh the catalog", "catalog", 36_000),
          ]}
        />
        <Slowest
          title="Slowest queries"
          window="Since the latest run, last 2 hours"
          measure="p95_ms"
          items={[
            step("Ecommerce profit", "dataset", 182),
            step("Ecommerce sales", "dataset", 124),
          ]}
        />
      </div>
    </>
  );
}
