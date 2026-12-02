import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Queryable } from "./freshness.js";
import type { DatasetCatalog } from "./query.js";
import { auditedRead } from "./audited-read.js";
import { notFound } from "./service-error.js";
import { visibleDatasets } from "./visibility.js";

type ModelSql = {
  name: string;
  git_sha: string;
  raw_code: string | null;
  compiled_code: string | null;
};

const SOURCE = `
  select n.name, s.git_sha, s.raw_code,
    case when ($5::boolean and s.public_demo) or ($6::boolean and s.compiled_reviewed)
      then s.compiled_code end as compiled_code
  from catalog_model_sql s
  join catalog_node n on n.id = s.model_id
  where s.model_id = $1 and n.kind = 'dbt_model'
    and not (n.attrs @> '{"hidden": true}'::jsonb)
    and s.git_sha = $2
    and s.git_sha = (
      select git_sha from catalog_sync where status = 'passed'
      order by finished_at desc nulls last, started_at desc limit 1
    )
    and (not $3::boolean or s.public_demo)
    and cardinality(n.datasets) > 0
    and not exists (
      select 1 from unnest(n.datasets || s.required_datasets) as membership(name)
      left join catalog_node policy on policy.id = 'dataset:' || membership.name
      where membership.name is null or membership.name <> all($4::text[])
        or policy.kind is distinct from 'dataset'
        or policy.name is distinct from membership.name
        or policy.attrs @> '{"hidden": true}'::jsonb
        or policy.attrs->'row_scoped' is distinct from 'false'::jsonb
    )
`;

export function createModelSqlService(deps: {
  pool: Queryable;
  datasets: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  gitSha: string;
  privateEnabled: boolean;
  privateCompiledEnabled: boolean;
  publicDemo: boolean;
}) {
  return (principal: Principal, name: string, requestId?: string) =>
    auditedRead(
      deps.audit,
      "model_sql",
      principal,
      `dbt_model:${name}`,
      async () => {
        const anonymous = principal.kind === "anonymous";
        const rowRules = deps.datasets.rowRules?.bind(deps.datasets);
        if (
          (principal.kind !== "person" && !anonymous) ||
          principal.impersonation ||
          principal.page_export ||
          principal.observePreviewCatalog ||
          principal.alert_test ||
          !rowRules ||
          (anonymous
            ? !deps.publicDemo
            : !deps.privateEnabled && !deps.publicDemo)
        )
          throw notFound("node_not_found");
        const allowed = (
          await visibleDatasets(deps.authorizer, deps.datasets, principal)
        ).filter((dataset) => !rowRules(dataset).length);
        const { rows } = await deps.pool.query<ModelSql>(SOURCE, [
          `dbt_model:${name}`,
          deps.gitSha,
          anonymous || !deps.privateEnabled,
          allowed,
          deps.publicDemo,
          !anonymous && deps.privateEnabled && deps.privateCompiledEnabled,
        ]);
        const [answer] = rows;
        if (
          !answer ||
          (answer.raw_code === null && answer.compiled_code === null)
        )
          throw notFound("node_not_found");
        return { answer, rows: 1 };
      },
      requestId,
    );
}
