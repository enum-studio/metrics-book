import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDatasetCatalog } from "./catalog.js";

// The api start's own refusals on the catalog the build baked, the route where
// mb check and the build stage were both skipped
// (docs/specs/2026-11-29-access-by-domain.md, decision 4).
const DOMAINS = JSON.stringify({
  version: 1,
  domains: { sales: { restricted: false }, people: { restricted: true } },
  nodes: { "dbt_model:fct_pay": ["people"], "dbt_model:fct_orders": [] },
});

function projectWith(datasets: object[], domains: string = DOMAINS): string {
  const root = mkdtempSync(join(tmpdir(), "mb-catalog-security-"));
  mkdirSync(join(root, "catalog"));
  writeFileSync(
    join(root, "catalog/datasets.json"),
    JSON.stringify({ datasets }),
  );
  writeFileSync(join(root, "catalog/model_domains.json"), domains);
  return root;
}

describe("the api start refuses a catalog that would open a restricted domain", () => {
  // Older policies closed a dataset on the retired tag and current ones ignore
  // it, so a start with it would open the dataset to viewer silently.
  it.each([
    "sensitivity:restricted",
    "Sensitivity:confidential",
    "sensitivity :x",
    " SENSITIVITY:x",
  ])("stops the start for a dataset tagged %j", (tag) => {
    const dataset = {
      name: "pay",
      tags: ["domain:sales", tag],
      template: null,
      domain: "sales",
      restricted: false,
    };
    expect(() => loadDatasetCatalog(projectWith([dataset]))).toThrow(
      /^access\.sensitivity_tag_retired: .*dataset pay has the tag .*put the dataset in a restricted domain/,
    );
    // The suggestion as written: the tag gone and the domain restricted.
    const fixed = {
      ...dataset,
      tags: ["domain:people"],
      domain: "people",
      restricted: true,
    };
    expect(loadDatasetCatalog(projectWith([fixed])).names()).toEqual(["pay"]);
  });

  it("stops the start for a restricted flag the declared domains contradict", () => {
    const dataset = {
      name: "pay",
      tags: ["domain:people"],
      template: null,
      domain: "people",
      restricted: false,
    };
    expect(() => loadDatasetCatalog(projectWith([dataset]))).toThrow(
      /dataset pay says its domain people is not restricted/,
    );
  });

  it("sends a restricted dataset as restricted and one without a domain as undeclared", async () => {
    const catalog = loadDatasetCatalog(
      projectWith([
        {
          name: "pay",
          tags: ["domain:people"],
          template: null,
          domain: "people",
          restricted: true,
        },
        {
          name: "loose",
          tags: [],
          template: null,
          domain: null,
          restricted: false,
        },
      ]),
    );

    expect(await catalog.attributes("pay")).toMatchObject({
      domain: "people",
      restricted: true,
      declared: true,
    });
    expect(await catalog.attributes("loose")).toMatchObject({
      domain: "",
      restricted: true,
      declared: false,
    });
  });
});
