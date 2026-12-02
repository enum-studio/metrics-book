import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A dataset as a test writes it into catalog/datasets.json. */
export type CatalogDataset = {
  name: string;
  tags: string[];
  template: string | null;
  domain?: string | null;
  restricted?: boolean;
  [key: string]: unknown;
};

/**
 * What mb build bakes for these datasets: each one's domain, as its one
 * `domain:` tag names it (none when it has none or several), and that domain's
 * flag, restricted exactly when `restricted` lists it. Tags restrict nothing.
 * A dataset that states its own domain or flag keeps it.
 */
export function declaredDatasets(
  datasets: readonly CatalogDataset[],
  restricted: readonly string[] = [],
): CatalogDataset[] {
  return datasets.map((dataset) => {
    const named = dataset.tags
      .filter((tag) => tag.startsWith("domain:"))
      .map((tag) => tag.slice("domain:".length));
    const domain =
      dataset.domain !== undefined
        ? dataset.domain
        : named.length === 1
          ? (named[0] ?? null)
          : null;
    return {
      ...dataset,
      domain,
      restricted:
        dataset.restricted ?? (domain !== null && restricted.includes(domain)),
    };
  });
}

/**
 * catalog/model_domains.json declaring every domain the datasets name, and
 * every name in `restricted`, restricted exactly when listed there.
 */
export function modelDomains(
  datasets: readonly CatalogDataset[],
  restricted: readonly string[] = [],
  nodes: Record<string, string[]> = {},
): string {
  const names = new Set([
    ...restricted,
    ...declaredDatasets(datasets, restricted).flatMap((dataset) =>
      typeof dataset.domain === "string" ? [dataset.domain] : [],
    ),
  ]);
  return JSON.stringify({
    version: 1,
    domains: Object.fromEntries(
      [...names]
        .sort()
        .map((name) => [name, { restricted: restricted.includes(name) }]),
    ),
    nodes,
  });
}

/**
 * Write catalog/datasets.json and catalog/model_domains.json under root as the
 * api build does, with the domains in `restricted` declared restricted.
 */
export function writeProjectCatalog(
  root: string,
  document: { datasets: CatalogDataset[]; [key: string]: unknown },
  restricted: readonly string[] = [],
): void {
  mkdirSync(join(root, "catalog"), { recursive: true });
  writeFileSync(
    join(root, "catalog/datasets.json"),
    JSON.stringify({
      ...document,
      datasets: declaredDatasets(document.datasets, restricted),
    }),
  );
  writeFileSync(
    join(root, "catalog/model_domains.json"),
    modelDomains(document.datasets, restricted),
  );
}

/**
 * Copy a catalog/datasets.json fixture as written before the build into root,
 * with the domains in `restricted` declared restricted, as writeProjectCatalog does.
 */
export function copyProjectCatalog(
  root: string,
  source: URL,
  restricted: readonly string[] = [],
): void {
  const document = JSON.parse(readFileSync(source, "utf8")) as {
    datasets: CatalogDataset[];
  };
  writeProjectCatalog(root, document, restricted);
}

/** The domains the API fixtures declare restricted, in place of the retired sensitivity tag. */
export const FIXTURE_RESTRICTED: readonly string[] = ["finance"];

/**
 * The attributes the api sends Cerbos for a dataset with these tags, exactly as
 * loadDatasetCatalog answers them: its one `domain:` tag names its domain,
 * restricted when `restricted` lists it. A dataset without exactly one domain
 * tag is not declared, so only admin reads it. For catalog doubles.
 */
export function datasetAttributes(
  tags: string[],
  restricted: readonly string[] = FIXTURE_RESTRICTED,
  template: string | null = null,
) {
  const [dataset] = declaredDatasets(
    [{ name: "d", tags, template }],
    restricted,
  );
  const domain = typeof dataset?.domain === "string" ? dataset.domain : null;
  return {
    tags: [...tags],
    template,
    domain: domain ?? "",
    restricted: domain === null || dataset?.restricted === true,
    declared: domain !== null,
  };
}
