import { CURRENT_CATALOG, authorizedAlertSource } from "./alert-source.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { BetterAuthRateLimitStorage } from "@better-auth/core";
import { publishedRowPolicies } from "./row-scope.js";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  validReportPath,
  type ReportCatalog,
} from "../access/report-catalog.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  pageResourcesOf,
  recordTypeResource,
  validPagePath,
  type CatalogPage,
  type PageCatalog,
} from "../access/page-catalog.js";
import { pageAlertNames, pageDatasets, pageRecordScopes } from "./pages.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import { recordDatasets, recordReadDecisions } from "./records.js";
import type { Logger } from "../log.js";
import { invalidName } from "./audit-name.js";
import {
  authorizeEach,
  authorizeInChunks,
  visibleDatasets,
} from "./visibility.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  databasePool,
  CLIENT_DEADLINE_MS,
  STATEMENT_DEADLINE_MS,
} from "./deadlined-pool.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";

/** Large binary reads queue independently of credentials and rate counts. */
export function createReportPreviewPool(connectionString: string): Pool {
  return databasePool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: CLIENT_DEADLINE_MS,
    statement_timeout: STATEMENT_DEADLINE_MS,
    query_timeout: CLIENT_DEADLINE_MS,
  });
}

type PreviewEntry = {
  path: string;
  audience: readonly string[];
  datasets: readonly string[];
  recordTypes?: readonly (CatalogRecordType | undefined)[];
  alertDatasets?: ReadonlySet<string>;
  alertRules?: readonly CatalogAlertRule[];
  attr: AccessResource["attr"];
  /** Resources Cerbos must allow as well: a sub page's parent. */
  also?: readonly AccessResource[];
};
type PreviewSource = {
  kind: "report" | "page";
  entries: Pick<ReadonlyMap<string, PreviewEntry>, "get" | "has">;
  validPath: (path: string) => boolean;
  recordTypes?: readonly CatalogRecordType[];
  query: string;
};
function reportPreviewSource(reports: ReportCatalog): PreviewSource {
  return {
    kind: "report",
    validPath: validReportPath,
    query:
      "select p.png, p.sha256, p.rendered_at, r.git_sha from report_preview p join run r on r.id = p.run_id where p.report_path = $1 and p.role = $2 and p.theme = $3 and r.git_sha = $4 and r.status = 'passed'",
    entries: {
      has: (path) => reports.has(path),
      get(path) {
        const report = reports.get(path);
        return report === undefined
          ? undefined
          : {
              ...report,
              attr: {
                audience: [...report.audience],
                owner: report.owner,
                datasets: [...report.datasets],
              },
            };
      },
    },
  };
}
export function pagePreviewSource(
  pages: PageCatalog,
  roles: readonly string[],
): PreviewSource {
  const resourcesOf = pageResourcesOf(pages);
  const byPath = new Map(pages.pages.map((page) => [page.path, page]));
  const audienceOf = (page: CatalogPage) =>
    page.audience === "everyone" ? roles : page.audience;
  return {
    kind: "page",
    validPath: validPagePath,
    recordTypes: pages.record_types,
    query:
      "select p.png, p.sha256, p.rendered_at, r.git_sha from page_preview p join run r on r.id = p.run_id where p.page_path = $1 and p.role = $2 and p.theme = $3 and r.git_sha = $4 and r.status = 'passed' and p.catalog_datasets = $5::text[] and ($6::uuid is null or $6=(select id from (" +
      CURRENT_CATALOG +
      ") c))",
    entries: new Map(
      pages.pages.map((page) => {
        const blocks = page.sections.flatMap((section) => section.blocks);
        const records = new Set(
          blocks.flatMap(pageRecordScopes).map((scope) => scope.record_type),
        );
        const alertNames = new Set(blocks.flatMap(pageAlertNames));
        const alertRules = pages.alert_rules.filter((rule) =>
          alertNames.has(rule.name),
        );
        const [own, ...also] = resourcesOf(page);
        const parent =
          page.parent === null ? undefined : byPath.get(page.parent);
        return [
          page.path,
          {
            path: page.path,
            // A sub page renders only as a role that also sees its parent.
            audience:
              parent === undefined
                ? audienceOf(page)
                : audienceOf(page).filter((role) =>
                    audienceOf(parent).includes(role),
                  ),
            datasets: [
              ...new Set([
                ...pageDatasets(page.sections),
                ...pageDatasets(page.header),
                ...(page.entity_datasets ?? []),
                ...alertRules.map((rule) => rule.metric.dataset),
              ]),
            ],
            alertRules,
            alertDatasets: new Set(
              alertRules.map((rule) => rule.metric.dataset),
            ),
            recordTypes: [...records].map((name) =>
              pages.record_types.find((type) => type.name === name),
            ),
            attr: own.attr,
            also,
          },
        ] as const;
      }),
    ),
  };
}

export function createReportPreviews(
  {
    pool,
    reports,
    catalog,
    authorizer,
    audit,
    logger,
    limiter,
    gitSha,
    anonymousLimits,
  }: {
    pool: Pool;
    reports: ReportCatalog;
    catalog: DatasetCatalog;
    authorizer: Authorizer;
    audit: AuditLog;
    logger: Logger;
    limiter: RateLimiter;
    gitSha: string;
    anonymousLimits: BetterAuthRateLimitStorage;
  },
  source: PreviewSource = reportPreviewSource(reports),
) {
  const { kind, entries, validPath, query } = source;
  async function record(
    principal: Principal | undefined,
    path: string,
    requestId: string,
    status: string,
    bytes?: number,
    role?: string,
  ) {
    try {
      await audit.record({
        principal: principal ?? {
          kind: "person",
          id: "unverified-preview",
          roles: [],
          attributes: {},
          via: "api",
          client_id: null,
        },
        requestId,
        action: "view",
        resource: {
          kind,
          id: entries.has(path) ? `${kind}:${path}` : invalidName(path),
        },
        decision: status === "ok" ? "allow" : "deny",
        status,
        bytes,
        reason: status === "ok" ? `role:${String(role)}` : status,
      });
    } catch (cause) {
      throw unavailable(cause);
    }
  }
  return {
    async recordRefusal(
      principal: Principal | undefined,
      path: string,
      requestId: string,
      status: string,
      address?: string,
    ): Promise<boolean> {
      // Only a verified caller has a principal quota; junk credentials stay anonymous.
      if (address !== undefined) {
        const global = await anonymousLimits.consume("preview-audit:global", {
          window: 60,
          max: 300,
        });
        if (!global.allowed) return false;
        const taken = await anonymousLimits.consume(
          `preview-audit:${address}`,
          { window: 60, max: 60 },
        );
        if (!taken.allowed) return false;
      } else if (principal !== undefined) {
        const taken = await limiter
          .take(principal, true)
          .catch((cause: unknown) => {
            throw unavailable(cause);
          });
        if (!taken.allowed) {
          if (taken.first === true)
            await record(principal, path, requestId, "rate_limited");
          throw limited(taken.retryAfter);
        }
      }
      await record(principal, path, requestId, status);
      return true;
    },
    async get(
      principal: Principal,
      path: string,
      theme: "light" | "dark",
      requestId: string,
      onRole?: (
        role: string,
        metadata?: { rendered_at: string; git_sha: string },
      ) => void,
    ): Promise<Buffer> {
      let png: Buffer | undefined;
      let role: string | undefined;
      let metadata: { rendered_at: string; git_sha: string } | undefined;
      let failure: ServiceError | undefined;
      let recordResult = true;
      try {
        const taken = await limiter.take(principal, true);
        if (!taken.allowed) {
          recordResult = taken.first === true;
          throw limited(taken.retryAfter);
        }
        const report = validPath(path) ? entries.get(path) : undefined;
        const [allowed] = await authorizeEach(authorizer, principal, "view", [
          [
            {
              kind,
              id: entries.has(path) ? `${kind}:${path}` : invalidName(path),
              attr: entries.get(path)?.attr ?? {},
            },
            ...(report?.also ?? []),
          ],
        ]);
        role = report?.audience.find((role) => principal.roles.includes(role));
        if (report === undefined || allowed !== true || role === undefined)
          throw notFound("preview_not_found");
        if (report.recordTypes?.length) {
          const checks = await Promise.all(
            report.recordTypes.map(async (type) => ({
              type,
              datasets: await recordDatasets(pool, type),
            })),
          );
          const decisions = await recordReadDecisions(
            pool,
            authorizer,
            catalog,
            principal,
            checks,
          );
          if (
            !decisions.allowed.every(Boolean) ||
            [...decisions.policies.values()].some((policy) => policy.protected)
          )
            throw notFound("preview_not_found");
        }
        const rowPolicies = await publishedRowPolicies(
          pool,
          catalog,
          report.datasets,
        );
        if ([...rowPolicies.values()].some((policy) => policy.protected))
          throw notFound("preview_not_found");
        for (const dataset of report.datasets) {
          const attr = await catalog.attributes(dataset);
          if (attr === null) throw notFound("preview_not_found");
          const [queryAllowed] = await authorizer.authorize(
            principal,
            "query",
            [{ kind: "dataset", id: dataset, attr }],
          );
          if (queryAllowed !== true) throw notFound("preview_not_found");
          if (report.alertDatasets?.has(dataset)) {
            const [described] = await authorizer.authorize(
              principal,
              "describe",
              [{ kind: "dataset", id: dataset, attr }],
            );
            if (described !== true) throw notFound("preview_not_found");
          }
        }
        const parameters: (string | string[] | null)[] = [
          report.path,
          role,
          theme,
          gitSha,
        ];
        if (kind === "page") {
          const { rows } = await pool.query<{
            catalog_datasets: string[] | null;
          }>(
            "select p.catalog_datasets from page_preview p join run r on r.id=p.run_id where p.page_path=$1 and p.role=$2 and p.theme=$3 and r.git_sha=$4 and r.status='passed'",
            parameters,
          );
          const observed = rows[0]?.catalog_datasets;
          if (!observed) throw notFound("preview_not_found");
          const permitted = new Set(
            await visibleDatasets(authorizer, catalog, principal),
          );
          if (!observed.includes("scope:page-alerts-v1"))
            throw notFound("preview_not_found");
          permitted.add("scope:page-alerts-v1");
          let generation: string | null = null;
          const rules = report.alertRules ?? [];
          for (const rule of rules) {
            if (!observed.includes(`planned-alert:${rule.name}`))
              throw notFound("preview_not_found");
            const proof = await authorizedAlertSource(
              pool,
              catalog,
              gitSha,
              rule,
              authorizer,
              principal,
            );
            if (
              !proof ||
              proof.rowScoped ||
              !observed.includes(`alert:${rule.name}:${proof.receipt}`) ||
              (generation && generation !== proof.generation)
            )
              throw notFound("preview_not_found");
            generation = proof.generation;
            permitted.add(`planned-alert:${rule.name}`);
            permitted.add(`alert:${rule.name}:${proof.receipt}`);
          }
          const types = observed
            .filter((entry) => entry.startsWith("record:"))
            .map((entry) => entry.slice(7));
          if (types.length) {
            const declared =
              source.recordTypes?.filter((type) => types.includes(type.name)) ??
              [];
            if (
              declared.length !== types.length ||
              !(
                await authorizeInChunks(
                  authorizer,
                  principal,
                  "read",
                  declared.map((type) => recordTypeResource(type)),
                )
              ).every(Boolean)
            )
              throw notFound("preview_not_found");
            for (const type of declared) {
              if (type.entity) {
                const current = await recordDatasets(pool, type);
                if (
                  !current.length ||
                  current.some((name) => !observed.includes(`query:${name}`))
                )
                  throw notFound("preview_not_found");
              }
              permitted.add(`record:${type.name}`);
            }
          }
          if (
            observed.some(
              (entry) =>
                entry.startsWith("query:") || entry.startsWith("attachment:"),
            )
          ) {
            const queryable = new Set(
              await visibleDatasets(authorizer, catalog, principal, "query"),
            );
            const receipts = await publishedRowPolicies(pool, catalog, [
              ...queryable,
            ]);
            for (const name of queryable)
              if (receipts.get(name)?.protected === false)
                permitted.add(`query:${name}`);
            const metrics = observed
              .filter((entry) => entry.startsWith("attachment:"))
              .map((entry) => entry.slice(11));
            if (metrics.length) {
              const memberships = await pool.query<{
                name: string;
                datasets: string[];
              }>(
                `select n.name,array_agg(distinct src.dataset) as datasets
                   from catalog_node n
                   cross join lateral unnest(array_prepend(n.dataset,n.datasets)) src(dataset)
                   where n.kind='metric' and n.layer='semantic' and n.name=any($1::text[])
                     and n.dataset is not null and src.dataset is not null group by n.name`,
                [metrics],
              );
              for (const metric of memberships.rows)
                if (
                  metric.datasets.every(
                    (dataset) =>
                      queryable.has(dataset) &&
                      observed.includes(`query:${dataset}`) &&
                      permitted.has(`query:${dataset}`),
                  )
                )
                  permitted.add(`attachment:${metric.name}`);
            }
          }
          if (!observed.every((entry) => permitted.has(entry)))
            throw notFound("preview_not_found");
          // A competing publication must match the exact scope that was just authorized.
          parameters.push(observed, generation);
        }
        const { rows } = await pool.query<{
          png: Buffer;
          sha256: string;
          rendered_at: Date;
          git_sha: string;
        }>(query, parameters);
        const row = rows[0];
        if (row === undefined) throw notFound("preview_not_found");
        if (
          !row.png
            .subarray(0, 8)
            .equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
          createHash("sha256").update(row.png).digest("hex") !== row.sha256
        ) {
          logger.error("invalid report preview", {
            report: report.path,
            role,
            theme,
          });
          throw notFound("preview_not_found");
        }
        png = row.png;
        metadata = {
          rendered_at: row.rendered_at.toISOString(),
          git_sha: row.git_sha,
        };
      } catch (cause) {
        failure = cause instanceof ServiceError ? cause : unavailable(cause);
      }
      if (recordResult)
        await record(
          principal,
          path,
          requestId,
          failure?.code ?? "ok",
          png?.length,
          role,
        );
      if (failure !== undefined) throw failure;
      if (png === undefined) throw unavailable();
      if (role !== undefined) onRole?.(role, metadata);
      return png;
    },
  };
}

function limited(retryAfter: number): ServiceError {
  return new ServiceError(
    429,
    "rate_limited",
    `Rate limited. Retry after ${String(retryAfter)} s.`,
    retryAfter,
  );
}
