import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDatasetCatalog, NAME } from "./catalog.js";

const DOMAINS = JSON.stringify({
  version: 1,
  domains: { sales: { restricted: false }, people: { restricted: true } },
  nodes: { "dbt_model:fct_pay": ["people"], "dbt_model:fct_orders": [] },
});

function projectWith(text?: string, domains: string | null = DOMAINS): string {
  const root = mkdtempSync(join(tmpdir(), "mb-catalog-"));
  mkdirSync(join(root, "catalog"));
  if (text !== undefined)
    writeFileSync(join(root, "catalog/datasets.json"), text);
  if (domains !== null)
    writeFileSync(join(root, "catalog/model_domains.json"), domains);
  return root;
}
const LISTED = JSON.stringify({
  datasets: [
    {
      name: "sales",
      tags: ["domain:sales", "sensitivity​:x"],
      template: null,
      domain: "sales",
      restricted: false,
    },
    {
      name: "returns",
      tags: [],
      template: "ecommerce@1",
      domain: null,
      restricted: false,
    },
    {
      name: "pay",
      tags: ["domain:people"],
      template: null,
      domain: "people",
      restricted: true,
    },
  ],
});

describe("loadDatasetCatalog", () => {
  it("uses only the supported calendar replay proof", () => {
    for (const version of [undefined, 1, 2, "1"]) {
      const file = JSON.stringify({
        datasets: [],
        calendar_replay_version: version,
      });
      expect(loadDatasetCatalog(projectWith(file)).fixedCalendarSource).toBe(
        version === 1,
      );
    }
  });

  it("says which fields are declared text, and none without the list", () => {
    const listed = loadDatasetCatalog(
      projectWith(
        JSON.stringify({
          datasets: [],
          text_fields: ["dim_partners.partner"],
        }),
      ),
    );
    expect(listed.textField?.("dim_partners.partner")).toBe(true);
    expect(listed.textField?.("dim_partners.other")).toBe(false);
    expect(listed.textField?.("constructor")).toBe(false);
    const bare = loadDatasetCatalog(
      projectWith(JSON.stringify({ datasets: [] })),
    );
    expect(bare.textField?.("dim_partners.partner")).toBe(false);
  });

  it("gives each dataset's compile digest, and refuses one that is not a SHA-256", () => {
    const whole = "a".repeat(64);
    const own = "c".repeat(64);
    const catalog = loadDatasetCatalog(
      projectWith(
        JSON.stringify({
          datasets: [],
          semantic_source_digest: whole,
          dataset_digests: { sales: own },
        }),
      ),
    );
    expect(catalog.datasetDigest?.("sales")).toBe(own);
    expect(catalog.datasetDigest?.("returns")).toBeUndefined();
    expect(catalog.datasetDigest?.("constructor")).toBeUndefined();
    expect(() =>
      loadDatasetCatalog(
        projectWith(
          JSON.stringify({
            datasets: [],
            semantic_source_digest: whole,
            dataset_digests: { sales: "C".repeat(64) },
          }),
        ),
      ),
    ).toThrow();
  });

  it("gives a dataset's tags, template and declared domain as the policies read them", async () => {
    const catalog = loadDatasetCatalog(projectWith(LISTED));
    expect(await catalog.attributes("sales")).toEqual({
      tags: ["domain:sales", "sensitivity​:x"],
      template: null,
      domain: "sales",
      restricted: false,
      declared: true,
    });
    expect(await catalog.attributes("pay")).toEqual({
      tags: ["domain:people"],
      template: null,
      domain: "people",
      restricted: true,
      declared: true,
    });
    // No domain: not declared, and counted restricted, so admin's alone.
    expect(await catalog.attributes("returns")).toEqual({
      tags: [],
      template: "ecommerce@1",
      domain: "",
      restricted: true,
      declared: false,
    });
  });

  it("hands out the declared domains and every node's restricted domains", () => {
    const { modelDomains } = loadDatasetCatalog(projectWith(LISTED));
    expect([...modelDomains.domains]).toEqual([
      ["sales", { restricted: false }],
      ["people", { restricted: true }],
    ]);
    expect(modelDomains.nodes.get("dbt_model:fct_pay")).toEqual(["people"]);
  });

  it.each([
    [
      [
        {
          name: "a",
          tags: [],
          template: null,
          domain: "hr",
          restricted: false,
        },
      ],
      /dataset a names the domain "hr", which access\/domains\.yml does not declare/,
    ],
    [
      [
        {
          name: "a",
          tags: [],
          template: null,
          domain: "Sales",
          restricted: false,
        },
      ],
      /dataset a names the domain "Sales", which access\/domains\.yml does not declare/,
    ],
    [
      [
        {
          name: "a",
          tags: [],
          template: null,
          domain: "sales​",
          restricted: false,
        },
      ],
      /which access\/domains\.yml does not declare/,
    ],
    [
      [
        {
          name: "a",
          tags: [],
          template: null,
          domain: "people",
          restricted: false,
        },
      ],
      /dataset a says its domain people is not restricted, but the declared domains say otherwise/,
    ],
    [
      [
        {
          name: "a",
          tags: [],
          template: null,
          domain: "sales",
          restricted: true,
        },
      ],
      /dataset a says its domain sales is restricted/,
    ],
    [[{ name: "a", tags: [], template: null }], /dataset 1 needs/],
    [
      [{ name: "a", tags: [], template: null, domain: "sales" }],
      /dataset 1 needs/,
    ],
    [
      [{ name: "a", tags: [], template: null, domain: 1, restricted: false }],
      /dataset 1 needs/,
    ],
  ])("stops the start for the dataset %j", (datasets, sentence) => {
    expect(() =>
      loadDatasetCatalog(projectWith(JSON.stringify({ datasets }))),
    ).toThrow(sentence);
  });

  // mb check and the build refuse the retired tag too; this is the route where
  // both were skipped. Older policies closed on it and current ones ignore it,
  // so a start with it would open the dataset to viewer silently.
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
    expect(() =>
      loadDatasetCatalog(projectWith(JSON.stringify({ datasets: [dataset] }))),
    ).toThrow(
      /^access\.sensitivity_tag_retired: .*dataset pay has the tag .*put the dataset in a restricted domain/,
    );
    // The suggestion as written: the tag gone and the domain restricted.
    const fixed = {
      ...dataset,
      tags: ["domain:people"],
      domain: "people",
      restricted: true,
    };
    expect(
      loadDatasetCatalog(
        projectWith(JSON.stringify({ datasets: [fixed] })),
      ).names(),
    ).toEqual(["pay"]);
  });

  it.each([
    [null, /model_domains\.json cannot be read/],
    ["{", /is not a valid model domains map/],
    ["[]", /is not a valid model domains map/],
    [
      '{"version": 2, "domains": {}, "nodes": {}}',
      /is not a valid model domains map/,
    ],
    ['{"version": 1, "domains": {}}', /is not a valid model domains map/],
    [
      '{"version": 1, "domains": {"Sales": {"restricted": false}}, "nodes": {}}',
      /is not a valid model domains map/,
    ],
    [
      '{"version": 1, "domains": {"sales": {"restricted": "no"}}, "nodes": {}}',
      /is not a valid model domains map/,
    ],
    [
      '{"version": 1, "domains": {"sales": {"restricted": false}}, "nodes": {"dbt_model:a": ["sales"]}}',
      /node dbt_model:a names sales, which is not a declared restricted domain/,
    ],
    [
      '{"version": 1, "domains": {}, "nodes": {"dbt_model:a": ["people"]}}',
      /node dbt_model:a names people/,
    ],
  ])("stops the start for the model domains map %j", (domains, sentence) => {
    expect(() => loadDatasetCatalog(projectWith(LISTED, domains))).toThrow(
      sentence,
    );
  });

  it("names every dataset the file lists, and hands out a copy of the names", () => {
    const catalog = loadDatasetCatalog(projectWith(LISTED));
    expect([...catalog.names()].sort()).toEqual(["pay", "returns", "sales"]);
    catalog.names().push("invented");
    expect(catalog.names()).toHaveLength(3);
  });

  it("names nothing for a file that lists no dataset", () => {
    const catalog = loadDatasetCatalog(projectWith('{"datasets": []}'));
    expect(catalog.names()).toEqual([]);
  });

  it("knows no dataset the file does not list", async () => {
    const catalog = loadDatasetCatalog(projectWith(LISTED));
    for (const name of ["Sales", "sales ", "", "constructor", "__proto__"])
      expect(await catalog.attributes(name), name).toBeNull();
  });

  it("hands out copies, so a caller cannot change a dataset's tags", async () => {
    const catalog = loadDatasetCatalog(projectWith(LISTED));
    const first = await catalog.attributes("sales");
    (first?.tags as string[]).push("domain:finance");
    expect(await catalog.attributes("sales")).toMatchObject({
      tags: ["domain:sales", "sensitivity​:x"],
    });
  });

  it.each([
    "sales report",
    "x".repeat(129),
    "ventes_\u00e9",
    "a/b",
    "a\u0000b",
    "a\nb",
    ".",
    "..",
    "...",
  ])("stops the start for the dataset name %j", (name) => {
    const text = JSON.stringify({
      datasets: [
        { name, tags: [], template: null, domain: null, restricted: false },
      ],
    });
    expect(() => loadDatasetCatalog(projectWith(text))).toThrow(
      /is not a dataset name/,
    );
  });

  it.each([
    "a",
    "x".repeat(128),
    "sales_2026.v2-final",
    ".hidden",
    "a..b",
    "-",
  ])("takes the dataset name %j and the service takes it too", (name) => {
    const text = JSON.stringify({
      datasets: [
        { name, tags: [], template: null, domain: null, restricted: false },
      ],
    });
    expect(loadDatasetCatalog(projectWith(text)).names()).toEqual([name]);
    expect(NAME.test(name)).toBe(true);
  });

  it.each([
    [undefined, /catalog\/datasets\.json cannot be read: mb build writes it/],
    ["{", /is not JSON: rebuild the image with mb build/],
    ["[]", /must be \{"datasets": \[\.\.\.\]\}/],
    ['{"datasets": [3]}', /must be \{"datasets"/],
    [
      '{"datasets": [{"name": "a", "tags": "x", "template": null}]}',
      /dataset 1 needs/,
    ],
    [
      '{"datasets": [{"name": "a", "tags": [1], "template": null}]}',
      /dataset 1 needs/,
    ],
    [
      '{"datasets": [{"name": "", "tags": [], "template": null,"domain":null,"restricted":false}]}',
      /dataset 1 needs/,
    ],
    ['{"datasets": [{"name": "a", "tags": []}]}', /dataset 1 needs/],
    [
      '{"datasets": [{"name":"a","tags":[],"template":null,"domain":null,"restricted":false},{"name":"a","tags":[],"template":null,"domain":null,"restricted":false}]}',
      /dataset a is listed twice/,
    ],
  ])("stops the start for %j", (text, sentence) => {
    expect(() => loadDatasetCatalog(projectWith(text))).toThrow(sentence);
  });
});
