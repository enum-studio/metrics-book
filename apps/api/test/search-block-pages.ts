import type { CatalogPage } from "../src/access/page-catalog.js";
import type { GraphNode } from "../src/services/catalog-graph.js";
import { STANDARD_LAYOUT } from "./page-layouts.js";

/** A page file's `about:` as the catalog holds it: these questions, one per row. */
export const asks = (...questions: string[]) =>
  questions.map((text) => [
    { section: "question", name: "Question", origin: "core" as const, text },
  ]);

/** A page of these sections, each a title and its blocks. */
export const blockPage = (
  path: string,
  title: string,
  sections: CatalogPage["sections"],
  rest: Partial<CatalogPage> = {},
): CatalogPage => ({
  path,
  title,
  parent: null,
  subpages: [],
  tab: title,
  subtitle: "",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: [],
  csv: false,
  audience: "everyone",
  sections,
  ...rest,
});

const node = (
  id: string,
  label: string,
  aliases: string[] = [],
): [string, GraphNode] => {
  const [kind = "", key = ""] = id.split(":");
  return [
    id,
    {
      id,
      kind,
      layer: "serve",
      name: key.split(".").at(-1) ?? "",
      label,
      dataset: key.split(".")[0] ?? null,
      datasets: [],
      hidden: false,
      run: null,
      evidence: {},
      rowScoped: undefined,
      aliases,
    },
  ];
};

/** The definitions the blocks below name. */
export const NODES: ReadonlyMap<string, GraphNode> = new Map([
  node("metric:sales.net_sales", "Net sales", ["Revenue"]),
  node("metric:sales.orders", "Number of orders"),
  node("metric:returns.return_rate", "Return rate", ["Send-backs"]),
  node("metric:finance.margin", "Contribution margin"),
  node("dimension:returns.reason", "Return reason"),
  node("dimension:marketing.platform", "Platform"),
]);
