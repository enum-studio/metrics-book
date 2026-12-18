import type { Queryable } from "./freshness.js";
import { createHash } from "node:crypto";
import type { Principal } from "../access/principal.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import { authorizeInChunks } from "./visibility.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { DatasetCatalog } from "./query.js";

export const CURRENT_CATALOG =
  "select id,git_sha from catalog_sync where status='passed' order by started_at desc,id desc limit 1";

export async function metricResources(
  pool: Queryable,
  datasets: DatasetCatalog,
  metric: string,
  gitSha: string,
) {
  const missing = {
    resources: [],
    catalogSyncId: null,
    sourceDigest: null,
    rowScoped: true,
    calculationDigest: null,
  };
  const { rows } = await pool.query<{
    name: string;
    tags: unknown;
    row_scoped: unknown;
    template: string | null;
    source_digest: string | null;
    primary_dataset: string;
    catalog_sync_id: string;
  }>(
    `select required.name,d.attrs->'tags' as tags,d.template,d.attrs->'row_scoped' as row_scoped,
      source.attrs->>'semantic_source_digest' as source_digest,n.dataset as primary_dataset,c.id as catalog_sync_id
      from catalog_node n
      join (${CURRENT_CATALOG}) c on c.git_sha=$2
      join catalog_node source on source.id='dataset:'||n.dataset and source.kind='dataset'
      cross join lateral (select distinct unnest(array_prepend(n.dataset,n.datasets)) as name) required
      left join catalog_node d on d.id='dataset:'||required.name and d.kind='dataset'
      where n.id='metric:'||$1 and n.kind='metric' and n.id='metric:'||n.dataset||'.'||n.name and not (n.attrs @> '{"hidden":true}'::jsonb)
      order by required.name`,
    [metric, gitSha],
  );
  if (!rows[0]) return missing;
  const available = new Set(datasets.names());
  const resources: AccessResource[] = [];
  let rowScoped = false;
  let canCalculate = true;
  for (const { name, tags, row_scoped, primary_dataset } of rows) {
    // The policies decide on what the build baked into the image: the
    // dataset's declared domain and its flag. The catalog row the jobs lane
    // published never reaches Cerbos (docs/specs/2026-11-29-access-by-domain.md,
    // decision 4); it can only narrow. A published domain other than the baked
    // one answers like a missing source, so the value is withheld.
    const attr = available.has(name) ? await datasets.attributes(name) : null;
    if (
      attr === null ||
      !Array.isArray(tags) ||
      !tags.every((tag): tag is string => typeof tag === "string")
    )
      return missing;
    const published = tags.filter((tag) => tag.startsWith("domain:"));
    if (
      attr.declared === true &&
      (published.length !== 1 ||
        typeof attr.domain !== "string" ||
        published[0] !== `domain:${attr.domain}`)
    )
      return missing;
    const bakedScope = (datasets.rowRules?.(name).length ?? 0) > 0;
    canCalculate &&=
      row_scoped === bakedScope && (!bakedScope || name === primary_dataset);
    rowScoped ||= row_scoped !== false || bakedScope;
    resources.push({ kind: "dataset", id: name, attr });
  }
  const digest = rows[0].source_digest;
  return {
    resources,
    catalogSyncId: rows[0].catalog_sync_id,
    sourceDigest: digest,
    rowScoped,
    calculationDigest:
      canCalculate &&
      digest !== null &&
      /^[a-f0-9]{64}$/.test(digest) &&
      (!rowScoped || datasets.semanticSourceDigest === digest)
        ? digest
        : null,
  };
}

export async function readableAlertMetricSource(
  pool: Queryable,
  datasets: DatasetCatalog,
  gitSha: string,
  metric: string,
  authorizer: Authorizer,
  principal: Principal,
) {
  const source = await metricResources(pool, datasets, metric, gitSha);
  const dataset = metric.split(".")[0];
  const primary = source.resources.find((r) => r.id === dataset);
  if (
    !source.calculationDigest ||
    !primary ||
    !(await authorizer.authorize(principal, "describe", [primary]))[0]
  )
    return null;
  const allowed = await authorizeInChunks(
    authorizer,
    principal,
    "query",
    source.resources,
  );
  if (allowed.length !== source.resources.length || !allowed.every(Boolean))
    return null;
  return { ...source, calculationDigest: source.calculationDigest };
}

export async function authorizedAlertSource(
  pool: Queryable,
  datasets: DatasetCatalog,
  gitSha: string,
  rule: CatalogAlertRule,
  authorizer: Authorizer,
  principal: Principal,
) {
  const metric = `${rule.metric.dataset}.${rule.metric.metric}`;
  const source = await readableAlertMetricSource(
    pool,
    datasets,
    gitSha,
    metric,
    authorizer,
    principal,
  );
  if (!source) return null;
  const receipt = createHash("sha256")
    .update(
      JSON.stringify([
        rule.name,
        metric,
        source.catalogSyncId,
        source.calculationDigest,
        source.resources,
      ]),
    )
    .digest("hex");
  return {
    digest: source.calculationDigest,
    generation: source.catalogSyncId,
    datasets: source.resources.map((r) => r.id),
    rowScoped: source.rowScoped,
    receipt,
  };
}
