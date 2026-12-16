import { expect, it } from "vitest";
import type { CatalogPage } from "../access/page-catalog.js";
import { pageNames } from "./metric-facts.js";
import { pageMentionsMetric } from "./my-metrics-data.js";
import { pageDatasets } from "./pages.js";

it("takes no setting of a custom block for a dataset, a metric or a link", () => {
  const sections: CatalogPage["sections"] = [
    {
      blocks: [
        {
          custom: {
            script: "split",
            datasets: ["sales"],
            settings: [
              { name: "dataset", value: "payroll" },
              { name: "datasets", value: ["payroll"] },
              { name: "metric", value: "salaries" },
              { name: "note", value: "See [[payroll.salaries]]" },
            ],
          },
        },
      ],
    },
  ];
  expect(pageDatasets(sections)).toEqual(["sales"]);
  expect(pageNames({ sections }, "payroll", "salaries")).toBe(false);
  expect(
    pageMentionsMetric(
      sections,
      { dataset: "payroll", name: "salaries", tags: [] },
      [],
    ),
  ).toBe(false);
});
