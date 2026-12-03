import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { keepAnfraLogs, startAnfraFixture } from "./anfra-fixture.js";
import { AnfraError, type SemanticEngine } from "../src/semantic/engine.js";
import type { ShowDataset } from "../src/semantic/types.js";
import { relationshipAnswer } from "../src/services/catalog-shapes.js";
import {
  compileWarningDecision,
  fanOutOnPath,
  metricSources,
} from "../src/services/query.js";

const ROOT = join(import.meta.dirname, "../../..");
function python(source: string, input?: string) {
  return execFileSync("uv", ["run", "python", "-c", source], {
    cwd: ROOT,
    encoding: "utf8",
    input,
    maxBuffer: 8 * 1024 * 1024,
  });
}

/**
 * anfra 0.22.0's node sidecar has reset its socket mid-compile on a loaded Mac,
 * which anfra answers as 500 internal_server_error (docs/decisions/anfra.md,
 * 22 and 23 November). That answer decides nothing, so the pair is compiled
 * once more, after the log tails are kept for upstream; a second failure fails.
 */
async function decide(
  engine: SemanticEngine,
  dataset: string,
  metric: string,
  field: string,
  keepLogs: (reason: string) => void,
) {
  try {
    return await compileWarningDecision(engine, dataset, metric, field);
  } catch (error) {
    if (
      !(error instanceof AnfraError) ||
      error.status !== 500 ||
      error.code !== "internal_server_error"
    )
      throw error;
    keepLogs(error.message);
    return compileWarningDecision(engine, dataset, metric, field);
  }
}

/**
 * Compiles one half of the 10,968 warning candidates of the ecommerce template
 * through four real anfra processes: the candidates whose SHA-256 starts with
 * an even byte for half 0, odd for half 1. The halves run as two test files on
 * two workers.
 */
export async function compileWarningHalf(half: 0 | 1) {
  // Reuse the oracle's candidate selection and catalog reader, including hidden copies.
  const { pairs, metadata } = z
    .object({
      pairs: z.array(z.tuple([z.string(), z.string(), z.string()])),
      metadata: z.array(
        z.object({
          dataset: z.string(),
          relationships: z.array(relationshipAnswer),
          dimensions: z.array(z.tuple([z.string(), z.boolean().nullable()])),
        }),
      ),
    })
    .parse(
      JSON.parse(
        python(`
import json, sys
from pathlib import Path
sys.path.insert(0, "stack/e2e")
from warning_sweep import warning_candidates
from metrics_book.semantic_rules.aml import read_repo
from metrics_book_runner.catalog.semantic import read_semantic
graph = read_semantic(Path("templates/ecommerce"))
nodes = list(graph.nodes.values())
print(json.dumps(dict(
    pairs=warning_candidates(read_repo(Path("templates/ecommerce/semantic"))),
    metadata=[dict(dataset=n.name,
        relationships=[r.attrs for r in nodes if r.kind == "relationship" and r.dataset == n.name],
        dimensions=[[r.id.removeprefix("dimension:"), r.attrs.get("defined_in_dataset")]
                    for r in nodes if r.kind == "dimension" and n.name in r.datasets])
        for n in nodes if n.kind == "dataset"])))
`),
      ),
    );
  expect(pairs).toHaveLength(10_968);
  expect(new Set(pairs.map((pair) => JSON.stringify(pair))).size).toBe(10_968);
  // Split by a hash of the pair, so a new or reordered candidate changes
  // only the half it lands in.
  const mine = pairs.filter(
    (pair) =>
      (createHash("sha256").update(JSON.stringify(pair)).digest()[0] ?? 0) %
        2 ===
      half,
  );
  const fixtures: Awaited<ReturnType<typeof startAnfraFixture>>[] = [];
  const warned: string[][] = [];
  const decisions: [string, string, string, boolean, boolean, boolean][] = [];
  // One reset fails every compile in flight on that sidecar; reading the logs
  // blocks the event loop, so the tails are kept once per half.
  let logsKept = false;
  const keepLogs = (reason: string) => {
    if (logsKept) return;
    logsKept = true;
    for (const path of keepAnfraLogs(reason))
      console.error(`anfra log tail kept after ${reason}: ${path}`);
  };
  try {
    // Independent processes keep the exhaustive table out of one engine's queue.
    for (let worker = 0; worker < 4; worker++) {
      const fixture = await startAnfraFixture("engine", undefined, true);
      fixtures.push(fixture);
      if (worker === 0) {
        // Fail quickly on known decisions before compiling the full table.
        expect(
          await compileWarningDecision(
            fixture.engine,
            "ecommerce_sales",
            "number_of_orders",
            "fct_orders_base__orders.order_id",
          ),
        ).toBe(true);
        const { object: customers } = await fixture.engine.show({
          dataset: "ecommerce_customers",
        });
        const data = metadata.find((r) => r.dataset === "ecommerce_customers");
        if (customers.kind !== "dataset" || !data)
          throw new Error("Missing canary dataset");
        expect(
          fanOutOnPath(
            data.relationships,
            "dim_ecommerce_high_level__dates",
            metricSources(customers, "cohort_retention_rate").models,
          ),
        ).not.toBeNull();
      }
    }
    // Keep each compiler supplied without a queue that ages requests past the
    // engine's 30 s timeout. One anfra-node compiles one query at a time
    // (holistics/anfra#199), 70 to 300 ms each, so a second request in flight
    // keeps it busy and more only wait. At 16 a process, both halves beside
    // the rest of the parallel project timed out or got 503
    // sidecar_unavailable on two of three full runs on a 12-CPU test host
    // (2 December, 8 workers).
    const workers = Array.from({ length: 2 }, () => fixtures).flat();
    const completed = await Promise.allSettled(
      workers.map(async ({ engine }, worker) => {
        const definitions = new Map<string, ShowDataset>();
        for (const { dataset } of metadata) {
          const { object } = await engine.show({ dataset });
          if (object.kind !== "dataset") throw new Error(`Missing ${dataset}`);
          definitions.set(dataset, object);
        }
        for (const [index, [dataset, metric, field]] of mine.entries()) {
          if (index % workers.length !== worker) continue;
          const context = metadata.find((entry) => entry.dataset === dataset);
          const definition = definitions.get(dataset);
          if (!context || !definition) throw new Error(`Missing ${dataset}`);
          const reaches = await decide(
            engine,
            dataset,
            metric,
            field,
            keepLogs,
          );
          const scope = metricSources(
            definition,
            metric,
            new Map(context.dimensions),
          );
          const filter =
            !reaches ||
            (!scope.overrides &&
              !!fanOutOnPath(
                context.relationships,
                field.split(".")[0] ?? "",
                scope.models,
              ));
          const breakdown = !reaches && !scope.regrouped;
          if (filter) warned.push([dataset, metric, field, "filter"]);
          if (breakdown) warned.push([dataset, metric, field, "breakdown"]);
          decisions.push([dataset, metric, field, reaches, filter, breakdown]);
        }
      }),
    );
    const failures = completed.filter((result) => result.status === "rejected");
    if (failures.length) {
      // The fixtures close below, before the test's failure hook runs.
      keepLogs(`warning half ${String(half)} failed`);
      throw new AggregateError(
        failures.map((result): unknown => result.reason),
        "Warning compiles failed",
      );
    }
    return { decisions, warned };
  } finally {
    for (const fixture of fixtures) fixture.close();
  }
}

/** The canonical digest of a half's decision rows. */
export function decisionDigest(decisions: readonly unknown[][]) {
  return createHash("sha256")
    .update(
      `[${decisions
        .map((row) => JSON.stringify(row))
        .sort()
        .join(",")}]`,
    )
    .digest("hex");
}
