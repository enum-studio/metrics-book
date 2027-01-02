import { expect, it } from "vitest";
import type { CatalogPage } from "../access/page-catalog.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { loadPageCatalog } from "../access/page-catalog.js";
import {
  describedDimensionNames,
  descriptorMetricNames,
  drawnMetricWants,
  tableMetricNames,
} from "./page-metric-names.js";

const ref = (metric: string) => ({ dataset: "shop", metric });

it("names every metric a block reads a descriptor for, drawn or not", () => {
  const sections = [
    {
      blocks: [
        { kpi_tiles: { metrics: [ref("a")] } },
        { kpi_tiles: { metrics: [ref("b")], draw: "big" } },
        { trend: { metrics: [ref("c")], draw: "step_chart" } },
        { notice: { metric: ref("d") } },
        {
          table: {
            columns: ["shop.channel", { metric: "e", dataset: "shop" }],
          },
        },
        {
          map: { points: "stores.location_id", metrics: [ref("f"), ref("g")] },
        },
      ],
    },
  ] as unknown as CatalogPage["sections"];
  expect(descriptorMetricNames(sections)).toEqual([
    "shop.a",
    "shop.b",
    "shop.c",
    "shop.d",
    "shop.e",
    "shop.f",
    "shop.g",
  ]);
  // Only a table's rows have a menu, so only its metrics are asked what it may lead to.
  expect(tableMetricNames(sections)).toEqual(["shop.e"]);
});

it("stops at 64 names", () => {
  const sections = [
    {
      blocks: [
        {
          table: {
            columns: Array.from({ length: 80 }, (_, index) =>
              ref(`m${String(index)}`),
            ),
          },
        },
      ],
    },
  ] as unknown as CatalogPage["sections"];
  expect(descriptorMetricNames(sections)).toHaveLength(64);
});

it("names tiles and trends over the whole page before notices and tables", () => {
  const sections = [
    {
      blocks: [
        {
          table: {
            columns: Array.from({ length: 70 }, (_, index) =>
              ref(`t${String(index)}`),
            ),
          },
        },
        { notice: { metric: ref("n") } },
      ],
    },
    { blocks: [{ kpi_tiles: { metrics: [ref("a"), ref("b")] } }] },
    { blocks: [{ trend: { metrics: [ref("c")] } }] },
  ] as unknown as CatalogPage["sections"];
  const names = descriptorMetricNames(sections);
  expect(names).toHaveLength(64);
  expect(names.slice(0, 5)).toEqual([
    "shop.a",
    "shop.b",
    "shop.c",
    "shop.n",
    "shop.t0",
  ]);
});

it("names each dimension a table, its label or a pivot shows, in full and once", () => {
  const sections = [
    {
      blocks: [
        {
          table: {
            rows: "products.product",
            label: "title",
            columns: [
              "brand",
              { dimension: "stores.country" },
              ref("a"),
              { record: "note", show: "latest" },
            ],
          },
        },
        { pivot: { rows: "stores.country", columns: "dates.month" } },
        {
          kpi_tiles: {
            metrics: [
              ref("a"),
              { ...ref("b"), breakdown: { by: "orders.channel", order: [] } },
            ],
          },
        },
      ],
    },
  ] as unknown as CatalogPage["sections"];
  expect(describedDimensionNames(sections)).toEqual([
    "products.title",
    "products.product",
    "products.brand",
    "stores.country",
    "dates.month",
  ]);
});

it("wants the metrics each drawn block names, a custom block's `metrics` included, read through the real page schema", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_drawn_wants_"));
  const metric = (name: string, dataset = "shop") => ({
    dataset,
    metric: name,
  });
  const page = {
    path: "overview",
    title: "Overview",
    parent: null,
    subpages: [],
    tab: "Overview",
    subtitle: "",
    kind: "dashboard",
    layout_definition: STANDARD_LAYOUT,
    audience: "everyone",
    parameter: null,
    dimension: null,
    filters: [],
    exports: [],
    csv: true,
    sections: [
      {
        blocks: [
          // Not drawn: its descriptors are the page's own, not a script's.
          { kpi_tiles: { metrics: [metric("plain")] } },
          { kpi_tiles: { metrics: [metric("a"), metric("a")], draw: "big" } },
          { equation: { metric: metric("eq"), draw: "bars" } },
          { metric_card: { metric: metric("card"), draw: "card" } },
          {
            custom: {
              script: "s",
              datasets: ["shop", "ops"],
              // What the script's own words say names nothing.
              settings: [
                { name: "metric", value: "net_sales" },
                { name: "also", value: ["shop.orders", "ops.y"] },
              ],
              metrics: [metric("net_sales"), metric("y", "ops")],
            },
          },
          // A custom block that names none is told of none, whatever it lists.
          { custom: { script: "t", datasets: ["ops"] } },
          // A drawn table is told of its columns' metrics and of those it
          // lists; a table nothing draws is told of none of its listed ones.
          {
            table: {
              rows: "shop.order",
              dataset: "shop",
              draw: "comparison",
              columns: [{ metric: "col", dataset: "shop" }],
              metrics: [metric("listed"), metric("listed")],
            },
          },
          {
            table: {
              rows: "shop.order",
              dataset: "shop",
              columns: [{ metric: "plain_col", dataset: "shop" }],
              metrics: [metric("unlisted")],
            },
          },
        ],
      },
    ],
  };
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({
        shell: {
          groups: [],
          filters: [],
          exports: ["present", "markdown", "pdf", "pptx"],
          csv: true,
        },
        pages: [page],
        actions: [],
        record_types: [],
        connections: [],
        alert_rules: [],
      }),
    );
    const { sections } = loadPageCatalog(root).pages[0] ?? { sections: [] };
    expect(drawnMetricWants(sections)).toEqual([
      "shop.a",
      "shop.eq",
      "shop.card",
      "shop.net_sales",
      "ops.y",
      "shop.col",
      "shop.listed",
    ]);
    expect(drawnMetricWants([])).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
