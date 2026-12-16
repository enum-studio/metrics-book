import { expect, it } from "vitest";
import type { CatalogPage } from "../access/page-catalog.js";
import {
  describedDimensionNames,
  descriptorMetricNames,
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
