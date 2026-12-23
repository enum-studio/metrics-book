import { clockDays } from "./clock-days.js";
import { DEFAULT_UI } from "./ui.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterAll, beforeAll, expect, it } from "vitest";
import { scalarAql } from "@metrics-book/charts/page-queries";
import { alertFixture, NOW } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { authorizer, BASE, pool } from "../../test/service-account.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { loadPageCatalog, type PageCatalog } from "../access/page-catalog.js";
import type { PageAsk } from "./page-plan.js";
import {
  createPageRead,
  type PagePartLine,
  type PageReadCatalog,
  type PageReadLine,
} from "./page-read.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService, type QueryService } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";

// Same numbers (docs/specs/2026-12-02-page-query-planner.md, D2): every
// report and guide page of the example project, read once through the page
// read on real anfra, gives each part exactly the answer the part's own
// per-block query gives, comparison values included. A merge that changes a
// number fails here. A series whose windows merged gives each window the
// rows its own query gives. A part the planner does not merge (tables,
// statements, a lone series window) runs its own builder's query unchanged,
// which the plan shows.

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SEMANTIC = join(ROOT, "templates/ecommerce/semantic");
const reader = person(["admin"]);

/** The example project's page catalog, as mb build bakes it into the api. */
function examplePages(root: string): PageCatalog {
  const built = spawnSync(
    join(ROOT, ".venv/bin/python"),
    [
      "-c",
      "import sys\nfrom pathlib import Path\nfrom metrics_book.page_catalog import page_catalog_json\nsys.stdout.write(page_catalog_json(Path(sys.argv[1])))",
      join(ROOT, "examples/ecommerce"),
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (built.status !== 0)
    throw new Error(`The example page catalog did not build: ${built.stderr}`);
  mkdirSync(join(root, "catalog"), { recursive: true });
  writeFileSync(join(root, "catalog/pages.json"), built.stdout);
  return loadPageCatalog(root);
}

type Metric = { dataset: string; metric: string; tags: string[] };
const files = (folder: string, suffix: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(folder, entry.name), suffix)
      : entry.name.endsWith(suffix)
        ? [join(folder, entry.name)]
        : [],
  );

/** The template's semantic layer, read as the catalog job records it: what each dataset holds. */
function semanticLayer() {
  const metrics = new Map<string, Metric>();
  const datasets = new Map<string, { tags: string[]; models: string[] }>();
  for (const file of files(join(SEMANTIC, "datasets"), ".dataset.aml")) {
    const text = readFileSync(file, "utf8");
    const name = /^Dataset (\w+) \{/mu.exec(text)?.[1];
    if (name === undefined) throw new Error(`${file} names no dataset`);
    const header = text.slice(0, text.indexOf("Dataset "));
    const models = /models: \[([^\]]*)\]/u.exec(text)?.[1] ?? "";
    datasets.set(name, {
      tags: [...header.matchAll(/@tag\('([^']+)'\)/gu)].map(
        (match) => match.at(1) ?? "",
      ),
      models: models
        .split(",")
        .map((each) => each.trim())
        .filter(Boolean),
    });
    let tags: string[] = [];
    for (const line of text.split("\n").slice(1)) {
      const tag = /^\s*@tag\('([^']+)'\)/u.exec(line)?.[1];
      const metric = /^\s*metric (\w+) \{/u.exec(line)?.[1];
      if (tag !== undefined) tags.push(tag);
      else if (metric !== undefined) {
        metrics.set(metric, { dataset: name, metric, tags });
        tags = [];
      } else if (line.trim() !== "") tags = [];
    }
  }
  const models = new Map<string, { name: string; primary_key: boolean }[]>();
  for (const file of files(join(SEMANTIC, "models"), ".model.aml")) {
    const text = readFileSync(file, "utf8");
    const name = /^Model (\w+) \{/mu.exec(text)?.[1];
    if (name === undefined) continue;
    const fields = [...text.matchAll(/^\s*dimension (\w+) \{/gmu)].map(
      (match) => {
        const rest = text.slice(match.index + match[0].length);
        const end = rest.search(/^\s*(?:dimension|measure) \w+ \{/mu);
        const body = end < 0 ? rest : rest.slice(0, end);
        return {
          name: match.at(1) ?? "",
          primary_key: /primary_key: true/u.test(body),
        };
      },
    );
    models.set(name, fields);
  }
  const values = parse(
    readFileSync(join(SEMANTIC, "metric_values.yml"), "utf8"),
  ) as { datasets: Record<string, { date?: string }> };
  const tree = parse(
    readFileSync(join(SEMANTIC, "metric_tree.yml"), "utf8"),
  ) as {
    edges: {
      parent: string;
      operator: string;
      children: { metric: string }[];
    }[];
  };
  return { metrics, datasets, models, values, tree };
}

/** The catalog reads a read makes, answered from the semantic layer. */
function semanticCatalog(
  layer: ReturnType<typeof semanticLayer>,
): PageReadCatalog {
  const date = (dataset: string) =>
    layer.values.datasets[dataset]?.date ?? null;
  const listed = [...layer.metrics.values()];
  const tag = (metric: Metric, family: string) =>
    metric.tags
      .find((each) => each.startsWith(`${family}:`))
      ?.slice(family.length + 1);
  return {
    getMetric: (_principal, { name }) => {
      const [dataset = "", metric = ""] = name.split(".");
      const edge = layer.tree.edges.find(
        (each) => each.parent === metric && each.operator === "sum",
      );
      return Promise.resolve({
        values: { date: date(dataset) },
        where_it_sits:
          edge === undefined
            ? null
            : {
                children: edge.children.map((child) => ({
                  metric: child.metric,
                  dataset: layer.metrics.get(child.metric)?.dataset ?? dataset,
                })),
              },
      });
    },
    pageMetricDescriptors: (_principal, names) =>
      Promise.resolve(
        Object.fromEntries(
          names.map((name) => {
            const dataset = name.split(".")[0] ?? "";
            const field = date(dataset);
            return [name, { values: field === null ? null : { date: field } }];
          }),
        ),
      ),
    catalogTree: () =>
      Promise.resolve({
        datasets: [...layer.datasets.keys()].map((name) => ({ name })),
        domains: listed.map((metric) => ({
          name: tag(metric, "domain") ?? null,
          metrics: [
            {
              name: metric.metric,
              dataset: metric.dataset,
              tier: tag(metric, "tier") ?? null,
              tags: metric.tags,
            },
          ],
        })),
        value_dates: Object.fromEntries(
          listed.map((metric) => [
            `${metric.dataset}.${metric.metric}`,
            date(metric.dataset),
          ]),
        ),
      }),
    tableSchema: (_principal, { name }) =>
      Promise.resolve({
        models: (layer.datasets.get(name)?.models ?? []).map((model) => ({
          name: model,
          fields: layer.models.get(model) ?? [],
        })),
        dimensions: [],
      }),
  };
}

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let root: string;
let pages: PageCatalog;
let queries: QueryService;
let layer: ReturnType<typeof semanticLayer>;
beforeAll(async () => {
  fixture = await alertFixture();
  root = mkdtempSync(join(resolve("../../.metrics_book/state"), "page-read-"));
  pages = examplePages(root);
  layer = semanticLayer();
  writeProjectCatalog(root, {
    datasets: [...layer.datasets].map(([name, { tags }]) => ({
      name,
      tags: tags.filter((each) => each.startsWith("domain:")),
      template: null,
    })),
  });
  queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...loadDatasetCatalog(root),
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => [],
      rowJoins: () => [],
    },
    authorizer,
    audit: fixture.audit,
    engine: (await warmAnfraFixture()).engine,
    limiter: createRateLimiter(pool, { limit: 100_000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
  });
}, 180_000);
afterAll(async () => {
  await fixture.close();
  rmSync(root, { recursive: true, force: true });
});

/** An entity page reads one entity: the first its dimension holds. */
async function entityValue(dimension: string, dataset: string) {
  const answer = await queries.queryDataset(reader, {
    dataset,
    aql: `explore { dimensions { value: ${dimension} } sorts { value asc } }`,
    limit: 1,
    page_size: 1,
  });
  const value = answer.result.records.at(0)?.at(0);
  if (typeof value !== "string")
    throw new Error(`${dimension} holds no entity`);
  return value;
}

/** The answer of a part's own per-block query, as its block runs it today. */
function ownAnswer(ask: PageAsk) {
  return queries.queryDataset(reader, {
    dataset: ask.dataset,
    aql:
      ask.kind === "scalar"
        ? scalarAql(ask.metric, ask.date, ask.range)
        : ask.aql,
    input: ask.input,
    limit: ask.kind === "own" ? ask.limit : undefined,
    page_size: ask.kind === "own" ? ask.page_size : undefined,
  });
}

it("gives every part of every example page the number its own query gives", async () => {
  const read = createPageRead({
    pages: {
      getPage: async (_principal, path) => {
        const page = pages.pages.find((each) => each.path === path);
        if (page === undefined) throw new Error(`No page ${path}`);
        const dataset = page.entity_datasets?.[0];
        return {
          days: await clockDays(() => NOW).read({ datasets: new Set() }),
          sections: page.sections,
          filter_definitions: pages.shell.filters,
          filters: page.filters,
          areas: pages.areas,
          parameter:
            page.parameter === null || page.dimension === null
              ? null
              : {
                  name: page.parameter,
                  dimension: page.dimension,
                  value: await entityValue(
                    page.dimension,
                    dataset ?? page.dimension.split(".")[0] ?? "",
                  ),
                },
        };
      },
    },
    catalog: { forPrincipal: () => semanticCatalog(layer) },
    queries,
    datasets: { rowRules: () => [] },
    limiter: createRateLimiter(pool, { limit: 100_000, windowSeconds: 86400 }),
  });
  let merged = 0;
  let numbers = 0;
  let windows = 0;
  for (const page of pages.pages) {
    const started = await read.start(reader, page.path, {}, randomUUID());
    expect(started.plan.refused, page.path).toEqual([]);
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    const done = lines.at(-1);
    expect(done, page.path).toMatchObject({
      done: true,
      queries: started.plan.queries.length,
    });
    const windowed = new Set<string>();
    for (const query of started.plan.queries) {
      if (query.parts.length > 1 && query.aql.includes("| where(")) merged++;
      // A part the planner leaves alone runs its own builder's query as is;
      // only a series' windows merge.
      for (const part of query.parts) {
        const ask = started.asks.find(
          (each) => each.block === part.block && each.part === part.part,
        );
        if (ask?.kind !== "own" || query.aql === ask.aql) continue;
        expect(
          ask.series,
          `${page.path} ${part.block} ${part.part}`,
        ).toBeDefined();
        expect(query.aql).toContain(") or (");
        windowed.add(`${part.block} ${part.part}`);
      }
    }
    const answered = lines.filter(
      (line): line is PagePartLine => "block" in line,
    );
    expect(
      answered.map((line) => `${line.block} ${line.part}`).sort(),
      page.path,
    ).toEqual(started.asks.map((ask) => `${ask.block} ${ask.part}`).sort());
    for (const line of answered) {
      if ("error" in line)
        throw new Error(
          `${page.path} ${line.block} ${line.part}: ${JSON.stringify(line.error)}`,
        );
      const ask = started.asks.find(
        (each) => each.block === line.block && each.part === line.part,
      );
      expect(line.answer.table_layout).toEqual(
        ask?.kind === "own" ? ask.tableLayout : undefined,
      );
      const series = windowed.has(`${line.block} ${line.part}`);
      if (ask === undefined || (ask.kind !== "scalar" && !series)) continue;
      const own = await ownAnswer(ask);
      const where = `${page.path} ${line.block} ${line.part}`;
      expect(line.answer.result.fields, where).toEqual(own.result.fields);
      expect(line.answer.result.records, where).toEqual(own.result.records);
      if (series) {
        expect(line.answer.total_rows, where).toBe(own.total_rows);
        expect(line.answer.next_cursor, where).toBe(own.next_cursor);
        // The types each window reads its values by; a merged measure is
        // named for the query, as a merged scalar's is.
        const types = (columns: typeof own.columns) =>
          columns.map((column) => ({
            name: column.name,
            isMeasure: column.isMeasure,
            semantic_type: column.semantic_type,
            arrow_type: column.arrow_type,
            date_grain: column.date_grain,
          }));
        expect(types(line.answer.columns), where).toEqual(types(own.columns));
        if (own.result.records.length > 0) windows++;
      } else if (own.result.records[0]?.[0] != null) numbers++;
    }
  }
  // Not a vacuous pass: merges ran, and they carried real numbers.
  expect(merged).toBeGreaterThan(0);
  expect(numbers).toBeGreaterThan(20);
  expect(windows).toBeGreaterThan(10);
}, 600_000);
