import { mkdirSync, mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import UNIT from "./test/unit-files.json" with { type: "json" };
import { assertUnitImports } from "./test/unit-project.js";

// Both isolation probes must start together, before long-running API files.
// The fixed-database file is the longest of those, so it starts next.
const rank = (file: TestSpecification) =>
  file.moduleId.includes("/test/worker-")
    ? 0
    : file.moduleId.endsWith("/src/ops/cli-ops-jobs_security_test.ts")
      ? 1
      : 2;
class IsolationFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    return (await super.sort(files)).sort((a, b) => rank(a) - rank(b));
  }
}
const STATE = "../../.metrics_book/state";
mkdirSync(STATE, { recursive: true });
// Nested Vitest invocations must not tear down their parent's databases.
process.env.MB_API_RUN_ID = randomUUID().replaceAll("-", "");
// The run's containers carry this process as their owner: mb dev clean
// removes a running one only once the process that would remove it is gone.
process.env.MB_API_RUN_OWNER = String(process.pid);
// The scheduler sets --maxWorkers. Each worker gets its own database and its
// own Cerbos replica, so the test stack scales with this number.
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    maxWorkers: { type: "string" },
    "max-workers": { type: "string" },
    exclude: { type: "string", multiple: true },
  },
  strict: false,
});
// A project's own exclude replaces --exclude, which mb check gives the rest
// shard of a project (apps/cli/src/metrics_book/checks/shards.py); keep both.
const CLI_EXCLUDE = (values.exclude ?? []).filter(
  (each): each is string => typeof each === "string",
);
const requested = values.maxWorkers ?? values["max-workers"] ?? "8";
const WORKERS = Number(requested);
if (typeof requested !== "string" || !Number.isInteger(WORKERS) || WORKERS < 1)
  throw new Error("--maxWorkers must be a whole number of workers");
process.env.MB_API_WORKERS = String(WORKERS);
const SERIAL = [
  // Reads and dumps the fixed metrics_book, warehouse, warehouse_benchmark and
  // restore_sandbox databases, which the ops CLI files of the parallel project
  // write, so it runs before them.
  "src/db/ops-roles_security_test.ts",
  // Their isolation tests compare a database of their own (isolateDatabase)
  // with the shared metrics_book, which a worker database cannot stand in for.
  "src/services/{ops-work,report-previews}_security_test.ts",
  // Whole-route and hostile-shape CPU proofs must own the process they measure.
  "src/services/query_plan_cost_security_test.ts",
  // These measure answer bytes held during audit waits, and real anfra
  // answering many addresses within the anonymous deadlines. Beside seven
  // other files on a loaded machine their polls and deadlines ran out (17
  // November, 8 workers); alone they pass.
  "src/rest/query-memory_security_test.ts",
  "src/http/anonymous-limits_security_test.ts",
  // 369 concurrent decisions through one authorizer queue behind its eight
  // Cerbos slots, and the last of them must start within the queue's 10 s
  // wait. Beside seven other files the Cerbos replicas slowed enough that
  // they did not, on every full run on a 12-CPU test host (2 December, 8
  // workers); alone the file passes in about 50 s there.
  "src/services/visibility_security_test.ts",
  // These probes remove cluster roles, which cannot have clone dependencies.
  "src/db/sync-{roles,schema}_security_test.ts",
  // This probe asserts dependencies in its own isolateDatabase, which a
  // parallel worker skips.
  "src/db/fixture-cleanup.test.ts",
  // The process keeps one catalog graph, so these commit catalog rows of
  // their own, which other files' whole-table reads must not see.
  "src/services/catalog-graph_security_test.ts",
  "src/services/catalog-scale.test.ts",
];
const INCLUDE = ["src/**/*.test.ts", "src/**/*_security_test.ts"];
try {
  assertUnitImports(UNIT);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Unit dependency check failed",
  );
  throw error;
}

export default defineConfig({
  test: {
    fileParallelism: true,
    maxWorkers: WORKERS,
    sequence: { sequencer: IsolationFirst },
    // CLI security tests start the real Python CLI repeatedly on a loaded host,
    // and their hooks start stacks and anfra the same way.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    projects: [
      { extends: true, test: { name: "unit", include: UNIT } },
      {
        extends: true,
        test: {
          name: "serial",
          globalSetup: ["test/global-setup.ts"],
          include: SERIAL,
          exclude: [...UNIT, ...CLI_EXCLUDE],
          fileParallelism: false,
          maxWorkers: 1,
          sequence: { groupOrder: 1 },
          setupFiles: [
            "test/log-sink.ts",
            "test/anfra-logs.ts",
            "test/stored-results.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "parallel",
          globalSetup: ["test/global-setup.ts"],
          include: [
            ...INCLUDE,
            "test/worker-{a,b}.test.ts",
            "test/cli-database-access.test.ts",
          ],
          exclude: [...SERIAL, ...UNIT, ...CLI_EXCLUDE],
          env: {
            MB_API_PARALLEL: "1",
            MB_ISOLATION_REPORTS: mkdtempSync(`${STATE}/workers-`),
          },
          setupFiles: [
            "test/worker-database.ts",
            "test/log-sink.ts",
            "test/anfra-logs.ts",
            "test/stored-results.ts",
          ],
          sequence: { groupOrder: 2, setupFiles: "list" },
        },
      },
    ],
  },
});
