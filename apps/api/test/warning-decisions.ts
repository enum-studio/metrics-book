import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import { anfraVersion, startAnfraFixture } from "./anfra-fixture.js";
import type { SemanticEngine } from "../src/semantic/engine.js";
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

/** The anfra version whose compiles, on AQL compiler v2, the pinned decision digests record. */
export const RECORDED_ANFRA = "0.25.0";
const RECORD = process.env.MB_RECORD_WARNING_DECISIONS === "1";

/** anfra's own answer to whether a filter on `field` changes `metric`'s SQL. */
export async function compiledReach(
  engine: SemanticEngine,
  dataset: string,
  measure: string,
  field: string,
) {
  const compile = async (predicate: string) =>
    (
      await engine.compile({
        dataset,
        aql: `explore { measures { ${measure} } filters { ${field} ${predicate} } }`,
      })
    ).sql;
  return (await compile("== null")) !== (await compile("!= null"));
}

/** Each template dataset's relationships and dimensions, as the catalog job writes them. */
export function templateMetadata() {
  return templateSweep().metadata;
}

function templateSweep() {
  // Reuse the oracle's candidate selection and catalog reader, including hidden copies.
  return z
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
}

/**
 * Decides one half of the 10,968 warning candidates of the ecommerce template
 * as the api does, from anfra's shown definitions and the catalog's
 * relationships, without a compile: the candidates whose SHA-256 starts with
 * an even byte for half 0, odd for half 1. The pinned counts and digests were
 * recorded from RECORDED_ANFRA compiling each pair with `field == null` and
 * `field != null`, so equal digests prove every static decision equals the
 * compile's. With MB_RECORD_WARNING_DECISIONS=1 each pair is compiled again
 * on the pinned anfra, any pair the static decision gets wrong fails, and the
 * counts and digest are the compile's: the way to re-record after a new pin.
 */
export async function decideWarningHalf(half: 0 | 1) {
  const pinned = anfraVersion();
  if (pinned !== RECORDED_ANFRA && !RECORD)
    throw new Error(
      `The pinned warning decisions were recorded from anfra ${RECORDED_ANFRA}, but stack/compose.yml pins anfra ${pinned}. ` +
        "Re-record them: MB_RECORD_WARNING_DECISIONS=1 pnpm --dir apps/api exec vitest run --project parallel " +
        "src/services/query-warning-decisions-1.test.ts src/services/query-warning-decisions-2.test.ts, " +
        "fix filterReaches for any pair it names, then copy the counts and digests into both files and " +
        `set RECORDED_ANFRA in apps/api/test/warning-decisions.ts to ${pinned}.`,
    );
  const { pairs, metadata } = templateSweep();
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
  const wrong: string[] = [];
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
      const decided = filterReaches(
        definition,
        context.relationships,
        dimensions,
        metric,
        field,
      );
      const reaches = RECORD
        ? await compiledReach(fixture.engine, dataset, metric, field)
        : decided;
      if (reaches === undefined)
        throw new Error(`Undecided: ${dataset} ${metric} ${field}`);
      if (decided !== reaches)
        wrong.push(
          `${dataset} ${metric} ${field}: compiled ${String(reaches)}, decided ${String(decided)}`,
        );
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
    if (wrong.length)
      throw new Error(
        `filterReaches disagrees with anfra ${anfraVersion()} on ${String(wrong.length)} pairs:\n${wrong.slice(0, 50).join("\n")}`,
      );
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
