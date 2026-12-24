import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { Logger } from "../log.js";
import {
  EmbeddingUnavailable,
  type QueryEmbedder,
  type Usage,
  normalise,
} from "../embedding/embedder.js";
import { recordQueryUsage } from "../embedding/usage.js";
import { createAskLedger } from "../ask/ledger.js";
import type { ReadPool } from "./catalog.js";
import { aliasLookup, distinctionOf, shortTextFor } from "./metric-text.js";
import { nodeAttrs, summaryOf } from "./catalog-shapes.js";
import { LABEL_NAME } from "../access/labels.js";
import { catalogSync } from "./freshness.js";
import {
  visibleReportIds,
  type ReportLookup,
  type ReportVisibility,
} from "./reports.js";
import { visibleDatasets, visiblePages } from "./visibility.js";
import { mergeHits, searchPages } from "./search-pages.js";
import { readerBlocks, searchBlocks, type SeenBlock } from "./search-blocks.js";
import { createWordStems } from "./search-words.js";
import { catalogGraph } from "./catalog-graph.js";
import type { MaskingAudit } from "../access/policy-tags.js";
import { createNameSearch, namesFirst } from "./search-names.js";
import { readableValueNames } from "./value-names.js";
import type { PageCatalog } from "../access/page-catalog.js";
import {
  type DatasetCatalog,
  type QueryService,
  ServiceError,
  unavailable,
} from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { searchAnswer, type SearchAnswer } from "./search-shapes.js";
import { verifiedAnswersMatching } from "./question-visibility.js";

export const RRF_K = 60;
const POOL = 30;
const KIND_MAP: Record<string, string[]> = {
  metric: ["metric"],
  dimension: ["dimension"],
  dataset: ["dataset"],
  term: ["term", "dimension"],
  report: ["report"],
  // Reports of the build catalog, which searchPages finds: no catalog node.
  page: [],
  // The entities of entity pages, which createNameSearch finds by name.
  entity: [],
  // The charts and tables of pages, which searchBlocks finds.
  block: [],
  model: ["dbt_model", "model"],
  column: ["dbt_column", "raw_column"],
  source: ["source", "resource", "raw_table"],
};
export type SearchReportCatalog = ReportLookup;
export type SearchInput = {
  query: string;
  kinds?: string[];
  include_templates?: boolean;
  limit?: number;
  /** Any of these labels (labels.yml); none given finds every label or none. */
  labels?: string[];
};
export type SearchDeps = {
  pool: ReadPool & Pick<Pool, "query">;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  reports: SearchReportCatalog | ReportVisibility;
  /** The project's pages; without them a search finds no page. */
  pages?: Pick<PageCatalog, "shell" | "pages" | "record_types" | "value_names">;
  /**
   * The query service, built after this one; without it a search finds no
   * partner, store or client by name.
   */
  queries?: () => Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "readAuditFailure"
  >;
  audit: AuditLog;
  limiter: RateLimiter;
  embedder: QueryEmbedder | null;
  /**
   * The project has Ask AI on, so its limits cover search embeddings too
   * (decision 10): only the start of a search text is embedded, and at a limit,
   * or at search's share of one, a search matches on words.
   */
  aiLimited?: boolean;
  /** Warns when a search miss cannot be counted; the warning never holds the query. */
  logger?: Logger;
};
/** What of a search text is embedded where its spend is limited. */
const EMBEDDED_WITH_LIMITS = 500;

type SearchRow = {
  id: string;
  kind: string;
  name: string;
  description: string | null;
  attrs: unknown;
  score: number;
  from_template: boolean;
};

export const SEARCH_SQL = `with candidates as materialized (
  select id, kind, name, description, attrs, embedding,
         case when not ($13::jsonb ? id) then embedding_model end as embedding_model,
         id like 'template:%' as library,
         template is not null or id like 'template:%' as from_template,
         case when lower(name) = lower($3) or lower(id) = lower($3)
                    or exists (select 1 from jsonb_array_elements_text(
                      coalesce($13::jsonb -> id, case when jsonb_typeof(attrs->'aliases') = 'array' then attrs->'aliases' else '[]'::jsonb end)
                    ) as alias_value(value) where lower(value) = lower($3)) then 1.0 else 0.0 end as exact_score,
         ts_rank_cd(case when $13::jsonb ? id then to_tsvector('simple', coalesce($14::jsonb ->> id, ''))
                         else search_tsv end, plainto_tsquery('simple', $3)) as word_score,
         case when not ($13::jsonb ? id) and embedding_model = $4 and $5::vector is not null
              then 1.0 / (1.0 + (embedding <=> $5::vector)) else 0.0 end as vector_score
    from catalog_node
   where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
     and not (kind = 'report' and id <> all($2::text[]))
     and attrs->>'searchable' is distinct from 'false' and kind = any($6::text[])
     and (kind <> 'dimension' or $7::boolean or attrs @> '{"term": true}'::jsonb)
     and ($12::text[] is null or (jsonb_typeof(attrs->'labels') = 'array' and attrs->'labels' ?| $12::text[]))
), eligible as (
  select * from candidates
   where $8::boolean or not library or not exists (
     select 1 from candidates where not library
       and (exact_score > 0 or word_score > 0 or vector_score > 0))
), words as (
  select id, row_number() over (partition by library order by word_score desc, id) as rank
    from eligible where word_score > 0
), vectors as (
  select id, row_number() over (partition by library order by vector_score desc, id) as rank
    from eligible where $5::vector is not null and embedding_model = $4 and vector_score > 0
), contributions as (
  select id, 1.0 / ($11::int + rank) as score from words where rank <= $10::int
  union all
  select id, 1.0 / ($11::int + rank) as score from vectors where rank <= $10::int
  union all
  select id, exact_score as score from eligible where exact_score > 0
), fused as (
  select id, sum(score)::float8 as score from contributions group by id
), page as (
  select eligible.id, kind, name, description, attrs, library, from_template, fused.score
    from eligible join fused using (id)
   order by library, fused.score desc, id limit $9
)
select coalesce((select jsonb_agg(to_jsonb(page) - 'library' order by library, score desc, id) from page), '[]'::jsonb) as hits,
       exists (select 1 from eligible where embedding_model = $4 and embedding is not null) as has_embeddings,
       exists (select 1 from eligible where (exact_score > 0 or word_score > 0 or vector_score > 0)
               and id not in (select id from page)) as truncated`;

/** Keep the runner's searchable prose and lineage apart from its alias fields. */
function withoutAliases(
  document: string,
  continuations: number,
  hasShortName: boolean,
) {
  return document
    .split(/^Aliases:[^\n]*(?:\n|$)/mu)
    .map((part, index) => {
      const prose =
        index === 0 ? part : part.split("\n").slice(continuations).join("\n");
      return prose
        .split(/^(?=\*\*[^*\n]+:\*\*)/mu)
        .map((section) => {
          if (
            section.startsWith("**Also called:**") ||
            (hasShortName && section.startsWith("**Short name:**"))
          )
            return "";
          // A dimension's Aliases line ends at the newline; prose can follow it.
          if (section.startsWith("**Aliases:**"))
            return section.replace(/^[^\n]*/u, "");
          if (section.startsWith("**Definition:**"))
            return section.replace(/Also called [^.]+\./gu, " ");
          return section;
        })
        .join("\n");
    })
    .join("\n");
}

const MISS_DOOR: Partial<Record<Principal["via"], string>> = {
  browser: "web",
  mcp: "mcp",
  api: "api",
  cli: "api",
};
/** The one form search_miss keeps: lower case, single spaces, 1 to 80 characters, no control characters. */
export function normalizeMiss(query: string): string | null {
  const text = query.toLowerCase().trim().replace(/\s+/g, " ");
  if (
    text === "" ||
    Array.from(text).length > 80 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(text)
  )
    return null;
  return text;
}
/**
 * Counts a search with no hit by day, query and door, never by person. Only a
 * signed-in reader's own search counts: a visitor, an admin viewing as someone
 * else and the export renderer are not readers looking for something. Its own
 * statement; a failure here never fails the search.
 */
async function recordMiss(
  pool: Pick<Pool, "query">,
  query: string,
  principal: Principal,
  logger: Logger | undefined,
): Promise<void> {
  if (
    principal.kind === "anonymous" ||
    principal.impersonation ||
    principal.page_export ||
    principal.alert_test
  )
    return;
  const text = normalizeMiss(query);
  const door = MISS_DOOR[principal.via];
  if (text === null || door === undefined) return;
  try {
    await pool.query(
      `insert into search_miss (day, query, door, count)
       values ((now() at time zone 'UTC')::date, $1, $2, 1)
       on conflict (day, query, door) do update set count = search_miss.count + 1`,
      [text, door],
    );
  } catch (cause) {
    // The count is a convenience for admins; the search already has its answer.
    // The query is text a reader typed, so it stays out of the log.
    logger?.warn("search miss not recorded", {
      door,
      error: cause instanceof Error ? cause.name : "unknown",
    });
  }
}

export interface SearchService {
  search(
    principal: Principal,
    input: SearchInput,
    /** Ends when the caller has gone. */
    signal?: AbortSignal,
  ): Promise<SearchAnswer>;
  withReports(reports: ReportVisibility): SearchService;
}
export function createSearchService(deps: SearchDeps): SearchService {
  const { pool, authorizer, catalog, reports, audit, limiter, embedder } = deps;
  const { pages, queries } = deps;
  const searchNames =
    pages === undefined || queries === undefined
      ? undefined
      : createNameSearch(pages, queries, limiter);
  const stems = createWordStems();

  async function search(
    principal: Principal,
    input: SearchInput,
    signal?: AbortSignal,
  ): Promise<SearchAnswer> {
    const requestId = randomUUID();
    const record = async (
      decision: "allow" | "deny",
      status: string,
      reason?: string,
      rows?: number,
      masking?: MaskingAudit,
    ) => {
      try {
        await audit.record({
          principal,
          requestId,
          action: "describe",
          resource: { kind: "catalog", id: "search" },
          decision,
          status,
          ...(reason !== undefined && { reason }),
          ...(rows !== undefined && { rows }),
          ...(masking !== undefined && { masking }),
        });
      } catch (cause) {
        throw unavailable(cause);
      }
    };
    let answer: SearchAnswer;
    let reason: string | undefined;
    let masking: MaskingAudit | undefined;
    let undecided = false;
    try {
      const allowed = await visibleDatasets(authorizer, catalog, principal);
      const resolvedReports =
        "visibleReportIds" in reports
          ? await reports.visibleReportIds(principal)
          : await visibleReportIds(authorizer, reports, principal);
      const limit = input.limit ?? 10;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50)
        throw new ServiceError(
          400,
          "invalid_limit",
          "limit must be an integer from 1 to 50",
          undefined,
          {
            field: "limit",
            value: limit,
            rule: "1 to 50",
            suggestion: "Use limit=10 or lower it to 50.",
          },
        );
      if (
        typeof input.query !== "string" ||
        input.query.trim() === "" ||
        input.query.length > 8192 ||
        !input.query.isWellFormed()
      )
        throw new ServiceError(
          400,
          "invalid_query",
          "query must be non-empty text of at most 8192 characters",
          undefined,
          {
            field: "query",
            rule: "non-empty well-formed text up to 8192 characters",
            suggestion: "Shorten the search question.",
          },
        );
      const labels = input.labels;
      if (
        labels !== undefined &&
        (!Array.isArray(labels) ||
          labels.length === 0 ||
          labels.length > 20 ||
          !labels.every(
            (label) => typeof label === "string" && LABEL_NAME.test(label),
          ))
      )
        throw new ServiceError(
          400,
          "invalid_labels",
          "labels must be 1 to 20 label names",
          undefined,
          {
            field: "labels",
            value: Array.isArray(labels) ? labels.length : typeof labels,
            rule: "1 to 20 snake_case label names, as labels.yml declares them",
            suggestion:
              "Use labels=shopify, or list the labels with GET /api/v1/labels.",
          },
        );
      const taken = await limiter.take(principal);
      if (!taken.allowed)
        throw new ServiceError(
          429,
          "rate_limited",
          `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
          taken.retryAfter,
        );
      // After the limits: a refused search costs no decision per page.
      const wants = (kind: string) =>
        input.kinds === undefined || input.kinds.includes(kind);
      const openPages =
        pages !== undefined &&
        (wants("page") || wants("entity") || wants("block"))
          ? await visiblePages(authorizer, pages, principal)
          : [];
      const query = input.query.trim();
      // The datasets whose rows the reader may read, decided once for both the
      // search by name and the blocks.
      const queryable =
        pages !== undefined && (wants("entity") || wants("block"))
          ? new Set(
              await visibleDatasets(authorizer, catalog, principal, "query"),
            )
          : new Set<string>();
      // Before a connection is held: each list is a query of its own.
      let named: Awaited<ReturnType<NonNullable<typeof searchNames>>> = {
        anchors: [],
        truncated: false,
        unsearched: [],
      };
      if (searchNames !== undefined && pages !== undefined && wants("entity")) {
        named = await searchNames(principal, {
          query,
          visible: openPages,
          queryable,
          valueNames: readableValueNames(pages, catalog, queryable),
          labels,
          limit,
          requestId,
          signal,
        });
      }
      // Before a connection is held, as the figures a reader may not have are
      // read on one of their own.
      let seen: SeenBlock[] = [];
      if (pages !== undefined && wants("block")) {
        const view = await readerBlocks(
          { pool, authorizer, catalog, logger: deps.logger },
          principal,
          {
            visible: openPages,
            datasets: new Set(allowed),
            queryable,
            labels,
          },
        );
        seen = view.blocks;
        masking = view.masking;
        undecided = view.undecided === true;
      }
      const kinds = [
        ...new Set(
          input.kinds === undefined
            ? Object.values(KIND_MAP).flat()
            : input.kinds.flatMap((kind) => KIND_MAP[kind] ?? []),
        ),
      ];
      const client = await pool.connect();
      let billed:
        | {
            provider: QueryEmbedder["provider"];
            model: string;
            usage: Usage;
          }
        | undefined;
      try {
        await client.query("begin isolation level repeatable read read only");
        await catalogSync(client);
        const { aliases, documents, text } = await aliasLookup(client, [
          allowed,
          resolvedReports,
        ]);
        const short = await shortTextFor(client, [allowed, resolvedReports]);
        // The shared word index and vector contain the raw aliases. Replace the
        // affected documents for this reader before scoring and limiting hits.
        const words: Record<string, string> = {};
        if (documents.size > 0) {
          const { rows } = await client.query<{
            id: string;
            search_text: string | null;
            has_short_name: boolean;
          }>(
            `select id, search_text, attrs->>'short_name' is not null as has_short_name from catalog_node
              where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
                and not (kind = 'report' and id <> all($2::text[]))
                and id = any($3::text[])`,
            [allowed, resolvedReports, [...documents.keys()]],
          );
          for (const row of rows) {
            const replacement = documents.get(row.id);
            if (!replacement) throw new Error("Missing search aliases");
            const prose = withoutAliases(
              row.search_text ?? "",
              replacement.continuations,
              row.has_short_name,
            );
            words[row.id] = [text(prose, row.id), ...replacement.aliases].join(
              "\n",
            );
          }
        }
        const execute = async (vector: number[] | null) => {
          const { rows } = await client.query<{
            hits: SearchRow[];
            has_embeddings: boolean;
            truncated: boolean;
          }>(SEARCH_SQL, [
            allowed,
            resolvedReports,
            input.query.trim(),
            embedder?.model ?? "",
            vector === null ? null : JSON.stringify(vector),
            kinds,
            input.kinds === undefined || input.kinds.includes("dimension"),
            input.include_templates === true,
            limit,
            POOL,
            RRF_K,
            labels ?? null,
            aliases,
            JSON.stringify(words),
          ]);
          const result = rows[0];
          if (result === undefined)
            throw new Error("search returned no envelope");
          return result;
        };
        let result = await execute(null);
        let mode: "words" | "hybrid" = "words";
        let notice: string | undefined;
        if (kinds.length === 0) {
          // Reports alone are matched by words: nothing is missing to tell.
        } else if (embedder === null) {
          reason = "no_key";
          notice = "No embedding key is set; search used words only.";
        } else if (!result.has_embeddings) {
          reason = "documents_not_embedded";
          notice =
            "The documents are not embedded yet; search used words only.";
        } else if (
          deps.aiLimited === true &&
          !(await createAskLedger(client).searchOpen())
        ) {
          reason = "ai_budget";
          notice =
            "The project's AI budget is used up; search used words only.";
        } else {
          let vector: number[] | null = null;
          try {
            const embedded = await embedder.embed(
              deps.aiLimited === true
                ? // Spaces go first, so that they cannot fill the start.
                  Array.from(normalise(input.query))
                    .slice(0, EMBEDDED_WITH_LIMITS)
                    .join("")
                : input.query,
            );
            if (!embedded.cached)
              billed = {
                provider: embedder.provider,
                model: embedder.model,
                usage: embedded,
              };
            vector = embedded.vector;
          } catch (cause) {
            if (!(cause instanceof EmbeddingUnavailable)) throw cause;
            if (cause.billed !== null)
              billed = {
                provider: cause.provider,
                model: embedder.model,
                usage: cause.billed,
              };
            reason = "provider_failed";
            notice = "The embedding provider failed; search used words only.";
          }
          if (vector !== null) {
            result = await execute(vector);
            mode = "hybrid";
          }
        }
        // Verified answers from people, in their own field and never among the
        // definitions, on what the caller may see; none for a visitor.
        const answers =
          principal.kind === "anonymous" || principal.page_export
            ? []
            : await verifiedAnswersMatching(
                client,
                principal,
                input.query.trim(),
                {
                  datasets: allowed,
                  reports: resolvedReports.map((id) =>
                    id.slice("report:".length),
                  ),
                },
              );
        const catalogHits = searchAnswer.shape.anchors.parse(
          result.hits.map((row) => {
            const attrs = nodeAttrs.parse(row.attrs);
            return {
              kind: row.kind,
              id: row.id,
              name: row.name,
              summary: short(summaryOf(row, attrs), row.id),
              aliases: attrs.aliases.map((alias) => text(alias, row.id)),
              // A dimension's section can be one dataset's text, and every
              // dataset that lists its model finds the dimension.
              ...((row.kind === "metric" || row.kind === "term") &&
                distinctionOf(attrs, row.id, text)),
              labels: attrs.labels,
              score: row.score,
              from_template: row.from_template,
            };
          }),
        );
        const rank = (position: number) => 1 / (RRF_K + position);
        const pageHits = await searchPages(
          client,
          wants("page") ? openPages : [],
          { query: input.query.trim(), labels, limit, rank },
        );
        const blockHits = await searchBlocks(
          client,
          seen,
          {
            nodes:
              seen.length === 0
                ? new Map()
                : new Map(
                    (await catalogGraph(client))
                      .visible([allowed, resolvedReports])
                      .map((node) => [node.id, node]),
                  ),
            text,
            valueNames:
              pages === undefined
                ? {}
                : readableValueNames(pages, catalog, queryable),
          },
          {
            query: input.query.trim(),
            limit,
            // Only a search for blocks alone may be all blocks.
            capped: input.kinds?.every((kind) => kind === "block") !== true,
            rank,
            stems,
          },
        );
        const found = mergeHits(
          { anchors: catalogHits, truncated: result.truncated },
          // A page stays before a block of the same score.
          {
            anchors: [...pageHits.anchors, ...blockHits.anchors],
            truncated: pageHits.truncated || blockHits.truncated,
          },
          { limit, templates: input.include_templates === true },
        );
        answer = searchAnswer.parse({
          answers,
          ...namesFirst(named, found, {
            limit,
            templates: input.include_templates === true,
          }),
          mode,
          ...(named.unsearched.length > 0 && {
            unsearched: named.unsearched,
          }),
          ...(notice !== undefined && { notice }),
        });
      } finally {
        await client
          .query("rollback")
          .then(
            () => {
              client.release();
            },
            (cause: unknown) => {
              client.release(
                cause instanceof Error ? cause : new Error(String(cause)),
              );
              throw cause;
            },
          )
          .finally(async () => {
            // Billing needs a free pool slot even when search or rollback failed.
            if (billed !== undefined)
              await recordQueryUsage(pool, billed, billed.usage, {
                request_id: requestId,
              });
          });
      }
    } catch (cause) {
      const error = cause instanceof ServiceError ? cause : unavailable(cause);
      await record("deny", error.code, error.code, undefined, masking);
      throw error;
    }
    await record(
      "allow",
      answer.mode,
      [reason, undecided && "figures_undecided"].filter(Boolean).join(",") ||
        undefined,
      answer.anchors.length,
      masking,
    );
    // A verified answer that matched is a hit: the reader found something.
    if (answer.anchors.length === 0 && (answer.answers ?? []).length === 0)
      await recordMiss(pool, input.query, principal, deps.logger);
    return answer;
  }
  const service: SearchService = {
    search,
    withReports: (reports) =>
      deps.reports === reports
        ? service
        : createSearchService({ ...deps, reports }),
  };
  return service;
}
