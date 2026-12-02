import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { Queryable } from "./freshness.js";
import { type DatasetCatalog, ServiceError } from "./query.js";
import { authorizeInChunks } from "./visibility.js";
import { CURRENT_CATALOG } from "./alert-source.js";

export async function requireModelReadLock(db: Queryable): Promise<void> {
  const { rows } = await db.query<{ acquired: boolean }>(
    "select pg_try_advisory_xact_lock_shared(hashtext('metrics_book.build')) as acquired",
  );
  if (!rows[0]?.acquired)
    throw new ServiceError(
      503,
      "model_material_busy",
      "Model data is temporarily unavailable while the warehouse is updating.",
      1,
    );
}

/**
 * Who may see anything derived from a model's data: a person acting as
 * themselves, or an anonymous visitor where the deployment allows one. No
 * service account, impersonation, alert test, page export or preview
 * observation does.
 */
export function mayReadModelData(
  principal: Principal,
  allowAnonymous: boolean,
): boolean {
  return !(
    principal.kind === "service_account" ||
    principal.alert_test !== undefined ||
    principal.page_export !== undefined ||
    principal.observePreviewCatalog !== undefined ||
    principal.impersonation !== undefined ||
    (principal.kind === "anonymous" && !allowAnonymous)
  );
}

export async function readModelPreviewMetadata(
  db: Queryable,
  name: string,
  gitSha: string,
  runId: string,
  anonymous: boolean,
  kind: "dbt_model" | "raw_table" = "dbt_model",
) {
  const { rows } = await db.query<{
    sync_id: string;
    synthetic: boolean;
    datasets: string[];
    columns: string[];
    captured_at: Date;
  }>(
    `select p.sync_id,p.synthetic,p.datasets,p.body->'columns' as columns,p.captured_at
       from catalog_model_preview p
       join (${CURRENT_CATALOG}) c on c.id=p.sync_id and c.git_sha=$2
       join run source on source.id=p.publication_run_id
                       and source.git_sha=c.git_sha and source.trigger<>'bench'
       join catalog_node n on n.id=p.model_id and n.kind=$5
      where p.model_id=$5||':'||$1 and p.publication_run_id=$3
        and not(n.attrs @> '{"hidden":true}'::jsonb or n.attrs @> '{"pii":true}'::jsonb)
        and ($5='dbt_model' and n.name=$1 or $5='raw_table' and n.name=split_part($1,'.',2))
        and ($4=false or p.synthetic)`,
    [name, gitSha, runId, anonymous, kind],
  );
  return rows[0] ?? null;
}

export async function authorizeModelPreviewDatasets(
  deps: { authorizer: Authorizer; catalog: DatasetCatalog },
  db: Queryable,
  principal: Principal,
  names: readonly string[],
): Promise<boolean> {
  const { authorizer, catalog } = deps;
  if (
    principal.page_export !== undefined ||
    principal.observePreviewCatalog !== undefined ||
    !catalog.rowRules ||
    !names.length ||
    new Set(names).size !== names.length
  )
    return false;

  const { rows } = await db.query<{ name: string; unscoped: boolean | null }>(
    "select name, (attrs->'row_scoped') = 'false'::jsonb as unscoped " +
      "from catalog_node where kind='dataset' and id='dataset:'||name " +
      "and name=any($1::text[]) and not (attrs @> '{\"hidden\":true}'::jsonb)",
    [names],
  );
  const unscoped = new Set(
    rows.filter((row) => row.unscoped === true).map((row) => row.name),
  );
  const resources: AccessResource[] = [];
  for (const name of names) {
    if (!unscoped.has(name) || catalog.rowRules(name).length) return false;
    const attr = await catalog.attributes(name);
    if (!attr) return false;
    resources.push({ kind: "dataset", id: name, attr });
  }
  const decisions = await Promise.all(
    ["describe", "query"].map((action) =>
      authorizeInChunks(authorizer, principal, action, resources),
    ),
  );
  return decisions.every(
    (batch) => batch.length === resources.length && batch.every(Boolean),
  );
}
