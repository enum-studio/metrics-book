import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import { catalogSync } from "../services/freshness.js";
import { createHiddenNumbers } from "../services/hidden-numbers.js";
import { aliasLookup } from "../services/metric-text.js";
import type { DatasetCatalog, QueryService } from "../services/query.js";
import { readerBlocks } from "../services/search-blocks.js";
import { readableValueNames } from "../services/value-names.js";
import { visibleDatasets, visiblePages } from "../services/visibility.js";
import { listBlocks } from "./blocks.js";
import type { Project } from "./build.js";
import { catalogEntries, type CatalogRow } from "./catalog.js";
import { type FieldNode, type ListMetric, metricKey } from "./list.js";
import type { FieldValues } from "./values.js";

// What one person may see, as Ask AI reads it (decision 4). The model's list
// and a new block are both made from this and nothing else, so what a person
// may not see changes not one byte of what is sent for them.

const FIELD = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;
/** The most values of one field a typed word is matched against. */
const VALUES_MOST = 1000;
/**
 * How long all the value lists of one question may take together. With the
 * model's 20 seconds it stays under the 30 a question counts as in flight.
 */
export const VALUES_DEADLINE_MS = 5_000;

export type AskViewDependencies = {
  pool: Pool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  pages: PageCatalog;
  queries: () => Pick<QueryService, "queryDataset" | "metricWithholding">;
  logger: Logger;
};

export type AskCatalog = {
  metrics: ListMetric[];
  fields: ReadonlyMap<string, FieldNode>;
  /** The datasets the person may describe, and those they may query. */
  datasets: ReadonlySet<string>;
  queryable: ReadonlySet<string>;
};

export function createAskView(deps: AskViewDependencies) {
  const { pool, authorizer, catalog, pages, logger } = deps;
  const hiddenNumbers = createHiddenNumbers({
    authorizer,
    catalog,
    queries: deps.queries,
  });
  const filterable: ReadonlySet<string> = new Set(
    pages.shell.filters.flatMap((each) =>
      each.kind === "dimension" && each.dimension ? [each.dimension] : [],
    ),
  );

  /** The metrics the person may query and the fields that split them. */
  async function metricsOf(
    principal: Principal,
    requestId: string,
  ): Promise<AskCatalog> {
    const datasets = new Set(
      await visibleDatasets(authorizer, catalog, principal),
    );
    const queryable = new Set(
      await visibleDatasets(authorizer, catalog, principal, "query"),
    );
    const client = await pool.connect();
    let entries: ReturnType<typeof catalogEntries>;
    try {
      await client.query("begin isolation level repeatable read read only");
      await catalogSync(client);
      const { text } = await aliasLookup(client, [[...datasets], []]);
      const { rows } = await client.query<CatalogRow>(
        `select id, kind, name, label, description, dataset, datasets, attrs from catalog_node
          where id not like 'template:%' and ((kind = 'metric' and dataset = any($1::text[]))
            or (kind = 'dimension' and datasets && $1::text[]))
          order by id`,
        [[...queryable]],
      );
      entries = catalogEntries(rows, queryable, text);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // A metric whose number is withheld from this person is not on their list.
    const hidden = await hiddenNumbers(
      principal,
      entries.metrics.map(({ dataset, name }) => ({ dataset, metric: name })),
      requestId,
    );
    return {
      metrics: entries.metrics.filter((each) => !hidden.has(metricKey(each))),
      fields: entries.fields,
      datasets,
      queryable,
    };
  }

  /** The blocks of the pages search covers, as this person sees them. */
  async function blocksOf(principal: Principal, seen: AskCatalog) {
    const view = await readerBlocks(
      { pool, authorizer, catalog, logger },
      principal,
      {
        visible: await visiblePages(authorizer, pages, principal),
        datasets: seen.datasets,
        queryable: seen.queryable,
        labels: undefined,
      },
    );
    const held = new Set(seen.metrics.map(metricKey));
    // A block that shows only what is withheld from this person answers nothing.
    const blocks = listBlocks(
      view.blocks,
      pages,
      seen.fields,
      (metric) => !held.has(metric),
    ).filter(
      ({ metrics }) =>
        metrics.length === 0 || metrics.some((each) => held.has(each)),
    );
    return { blocks, ...(view.masking && { masking: view.masking }) };
  }

  /**
   * The values the person's own filter would list for a field, read as that
   * filter reads them. Undefined where they cannot be read, are masked or are
   * not back by the deadline.
   */
  async function listed(
    principal: Principal,
    seen: AskCatalog,
    field: string,
    requestId: string,
    deadline: AbortSignal,
  ): Promise<string[] | undefined> {
    const dataset = seen.fields
      .get(field)
      ?.datasets.find((each) => seen.queryable.has(each));
    if (dataset === undefined || !FIELD.test(field)) return undefined;
    try {
      // Raced too: the wait ends at the deadline whatever the query does then.
      const late = new Promise<never>((_, reject) => {
        deadline.addEventListener(
          "abort",
          () => {
            reject(deadline.reason as Error);
          },
          { once: true },
        );
      });
      const answer = await Promise.race([
        deps.queries().queryDataset(
          principal,
          {
            dataset,
            aql: `explore { dimensions { value: ${field} } sorts { value asc } }`,
            limit: VALUES_MOST,
            page_size: VALUES_MOST,
          },
          { requestId, responseSignal: deadline },
        ),
        late,
      ]);
      if (answer.masked_fields?.length) return undefined;
      return answer.result.records.flatMap((row) => {
        const cell: unknown = row[0];
        return typeof cell === "string" ||
          typeof cell === "number" ||
          typeof cell === "boolean"
          ? [String(cell)]
          : [];
      });
    } catch (error) {
      // The value stays unmatched and the answer says so. The log gets no
      // message, which could quote a value.
      logger.warn("Ask AI could not list a field's values", {
        request_id: requestId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  }

  /** What is known of the values of these fields, and what a filter narrows. */
  async function project(
    principal: Principal,
    seen: AskCatalog,
    fields: Iterable<string>,
    requestId: string,
  ): Promise<Project> {
    const names = readableValueNames(pages, catalog, seen.queryable);
    const deadline = AbortSignal.timeout(VALUES_DEADLINE_MS);
    const values = new Map<string, FieldValues>(
      await Promise.all(
        [...new Set(fields)].map(async (field) => {
          const known: FieldValues = {
            names: names[field]?.names,
            alsoCalled: names[field]?.also_called,
            listed: await listed(principal, seen, field, requestId, deadline),
          };
          return [field, known] as const;
        }),
      ),
    );
    return {
      filterable,
      values: (field) => {
        const own = names[field];
        return (
          values.get(field) ??
          (own && { names: own.names, alsoCalled: own.also_called })
        );
      },
    };
  }

  return { metricsOf, blocksOf, project };
}

export type AskView = ReturnType<typeof createAskView>;
