import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  writeProjectCatalog,
  type CatalogDataset,
} from "../../test/project-catalog.js";
import { loadDatasetCatalog } from "./catalog.js";

function projectWith(document: {
  datasets: CatalogDataset[];
  [key: string]: unknown;
}) {
  const root = mkdtempSync(join(tmpdir(), "mb-metric-docs-"));
  writeProjectCatalog(root, document);
  return root;
}

it("loads generated metric documentation without making it policy attributes", async () => {
  const catalog = loadDatasetCatalog(
    projectWith({
      datasets: [{ name: "sales", tags: [], template: null }],
      metrics: {
        total_sales: {
          dataset: "sales",
          who_may_see: "Everyone signed in",
          where_it_sits: {
            parent: null,
            siblings: [],
            children: [{ metric: "orders", sign: -1 }],
          },
          documentation: { "Why it matters": "Pays the bills." },
          moves_with: [],
        },
      },
    }),
  );
  expect(catalog.metricDocumentation?.("sales", "total_sales")).toMatchObject({
    who_may_see: "Everyone signed in",
    documentation: { "Why it matters": "Pays the bills." },
  });
  expect(catalog.metricDocumentation?.("other", "total_sales")).toBeNull();
  const copy = catalog.metricDocumentation?.("sales", "total_sales");
  if (copy) copy.who_may_see = "Changed";
  expect(
    catalog.metricDocumentation?.("sales", "total_sales")?.who_may_see,
  ).toBe("Everyone signed in");
  expect(await catalog.attributes("sales")).toEqual({
    tags: [],
    template: null,
    domain: "",
    restricted: true,
    declared: false,
  });
});
