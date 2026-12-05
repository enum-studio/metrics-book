import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { startAnfraFixture } from "./anfra-fixture.js";
import type { ShowDataset } from "../src/semantic/types.js";
import { relationshipAnswer } from "../src/services/catalog-shapes.js";
import {
  fanOutOnPath,
  filterReaches,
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
 * Decides one half of the 10,968 warning candidates of the ecommerce template
 * as the api does, from anfra's shown definitions and the catalog's
 * relationships, without a compile: the candidates whose SHA-256 starts with
 * an even byte for half 0, odd for half 1. The pinned counts and digests were
 * recorded from anfra 0.24.0 compiling each pair with `field == null` and
 * `field != null`, so equal digests prove every static decision equals the
 * compile's.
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
  const fixture = await startAnfraFixture("engine", undefined, true);
  const warned: string[][] = [];
  const decisions: [string, string, string, boolean, boolean, boolean][] = [];
  try {
    const definitions = new Map<string, ShowDataset>();
    for (const { dataset } of metadata) {
      const { object } = await fixture.engine.show({ dataset });
      if (object.kind !== "dataset") throw new Error(`Missing ${dataset}`);
      definitions.set(dataset, object);
    }
    for (const [dataset, metric, field] of mine) {
      const context = metadata.find((entry) => entry.dataset === dataset);
      const definition = definitions.get(dataset);
      if (!context || !definition) throw new Error(`Missing ${dataset}`);
      const dimensions = new Map(context.dimensions);
      const reaches = filterReaches(
        definition,
        context.relationships,
        dimensions,
        metric,
        field,
      );
      if (reaches === undefined)
        throw new Error(`Undecided: ${dataset} ${metric} ${field}`);
      const scope = metricSources(definition, metric, dimensions);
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
    return { decisions, warned };
  } finally {
    fixture.close();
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
