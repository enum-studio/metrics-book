import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// AGENTS.md rule 4: import permissions and syntax catch new outbound paths.
// Per-file imports need review for dependency internals, exported pg.Client, or (u) => new HTTP(u).
// Computed keys on any untracked value can reach Function, e.g. ({})[k][k] or Object[k].
// better-auth/api stays package-wide across nine callers; its endpoints use auth/auth.ts providers.
// Reflect.get/has/set/apply equal bracket access or a call and are checked as one.
const RULE_ID = "no-fetch-outside-guarded-fetcher";
type Exception = { rule: string; file: string; line: string };
type Rule = { id?: string; paths?: { exclude?: string[] } };
const root = fileURLToPath(new URL("../../../../", import.meta.url));
// New allowlist entries need a security review. Exact specifiers keep client subpaths closed.
const ALLOWED = new Set([
  "@better-auth/core/context",
  "@better-auth/core/utils/ip",
  "@better-auth/drizzle-adapter",
  "@cerbos/core",
  "@hono/node-server",
  "@hono/node-server/conninfo",
  "@metrics-book/charts",
  "@modelcontextprotocol/sdk/server/mcp.js",
  "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js",
  "@modelcontextprotocol/sdk/types.js",
  "@resvg/resvg-js",
  "better-auth/api",
  "better-auth/cookies",
  "better-auth/plugins/jwt",
  "drizzle-orm",
  "drizzle-orm/pg-core",
  "hono",
  "hono-openapi",
  "hono/cookie",
  "hono/html",
  "hono/http-exception",
  "hono/route",
  "jose",
  "node:async_hooks",
  "node:crypto",
  "node:fs",
  "node:fs/promises",
  "node:path",
  "node:timers/promises",
  "node:url",
  "node:util",
  "yaml",
  "zod",
]);
// Per-file names confine transport-capable packages to their reviewed callers.
const FILE_IMPORTS = new Set(
  // prettier-ignore
  [
    ["../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json", "services/warehouse-resource-metadata.ts", "default"],
    ["@better-auth/cimd", "auth/consent.ts", "isCimdClientIdUrlCandidate"],
    ["@better-auth/cimd", "auth/oauth.ts", "cimd"],
    ["@better-auth/cimd", "auth/oauth.ts", "isCimdClientIdUrlCandidate"],
    ["@better-auth/mcp", "auth/oauth.ts", "mcp"],
    ["@better-auth/oauth-provider", "auth/oauth.ts", "oauthDeviceAuthorization"],
    ["@better-auth/oauth-provider", "auth/service-accounts.ts", "extendOAuthProvider"],
    ["@better-auth/oauth-provider", "app.ts", "verifyOAuthQueryParams"],
    ["@cerbos/http", "access/authorize.ts", "HTTP"],
    ["ajv/dist/2020.js", "access/anonymous.ts", "Ajv2020"],
    ["ajv/dist/2020.js", "access/project-access.ts", "Ajv2020"],
    ["ajv/dist/2020.js", "ops/load-budgets.ts", "Ajv2020"],
    ["better-auth", "auth/auth.ts", "betterAuth"],
    ["better-auth/oauth2", "auth/routes.ts", "getOAuthCallbackPath"],
    ["better-auth/plugins/generic-oauth", "auth/auth.ts", "genericOAuth"],
    ["drizzle-orm/node-postgres", "access/transaction.ts", "drizzle"],
    ["drizzle-orm/node-postgres", "db/migrate.ts", "drizzle"],
    ["drizzle-orm/node-postgres/migrator", "db/migrate.ts", "migrate"],
    ["echarts", "services/metric-values.ts", "*"],
    // The last complete day of a number or a block: dates in, dates out; no I/O.
    ["@metrics-book/charts/page-filters", "services/goals.ts", "lastCompleteDay"],
    ["@metrics-book/charts/page-filters", "services/metric-values.ts", "lastCompleteDay"],
    ["@metrics-book/charts/page-filters", "services/metric-explain.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "services/page-asks.ts", "filtersFor"],
    ["@metrics-book/charts/page-filters", "services/page-asks.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "services/page-export-figures.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "services/page-export-periods.ts", "filtersFor"],
    ["@metrics-book/charts/page-filters", "services/page-export-periods.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "filtersFor"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "lastCompleteDay"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/drawn-refs.ts", "filtersFor"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/drawn-refs.ts", "metricKey"],
    // Which metrics of a block stand beside their plan, by name alone; no I/O.
    ["@metrics-book/charts/page-filters", "packages/charts/src/drawn-refs.ts", "plannedMetrics"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/drawn-refs.ts", "decidingDays"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "plansWait"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "filtersFor"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "metricKey"],
    ["@metrics-book/charts/page-filters", "services/page-exports.ts", "daysOf"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/drawn-refs.ts", "withDaysOf"],
    ["@metrics-book/charts/page-filters", "services/page-exports.ts", "pageFilters"],
    ["@metrics-book/charts/page-filters", "services/page-exports.ts", "trendRanges"],
    ["@metrics-book/charts/page-filters", "services/page-exports.ts", "noteDays"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "pageFilters"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "plansWait"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "rangeFilter"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "trendRanges"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "coveredDays"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "unfinishedWords"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "trendComparisonName"],
    // page-filters.ts imports nothing: pure date-range helpers, no transport.
    ["@metrics-book/charts/page-filters", "services/book-values.ts", "rangeFilter"],
    ["@metrics-book/charts/page-filters", "services/metric-explain.ts", "guideRanges"],
    ["@metrics-book/charts/page-filters", "services/metric-explain.ts", "rangeFilter"],
    // Reads the address's filters against the page's: no transport either.
    ["@metrics-book/charts/page-filters", "services/needed-filters.ts", "openFilters"],
    ["@metrics-book/charts/page-filters", "spa/page-inline.ts", "openFilters"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "guideRanges"],
    // An app's declared reads plan and write a table as a page does:
    // short-value.ts is number formatting and imports only page-queries.ts.
    ["@metrics-book/charts/page-filters", "services/app-reads.ts", "pageFilters"],
    ["@metrics-book/charts/page-filters", "services/app-read-shapes.ts", "PERIODS"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "checkTableJoinKeys"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "TableJoinError"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "figureRanges"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "joinTableRows"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "partNames"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "tableColumnsQuery"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "tableParts"],
    ["@metrics-book/charts/page-queries", "services/app-reads.ts", "tableTotalQuery"],
    ["@metrics-book/charts/short-value", "services/app-reads.ts", "gridValue"],
    ["@metrics-book/charts/short-value", "services/app-reads.ts", "shortColumn"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/short-value.ts", "countsUp"],
    // The page read's planner. page-queries.ts builds AQL text and imports
    // only page-filters.ts; this test scans both files for network calls too.
    ["@metrics-book/charts/page-filters", "services/page-asks.ts", "trendRanges"],
    // The weeks a tile's sparkline holds whole: date arithmetic, no transport.
    ["@metrics-book/charts/page-filters", "services/page-asks.ts", "sparkRanges"],
    ["@metrics-book/charts/page-filters", "services/page-plan.ts", "rangeFilter"],
    ["@metrics-book/charts/page-filters", "services/page-read.ts", "pageFilters"],
    // A reader's step for a trend and split for a table: the address's word
    // against what the block offers. Text and dates in, text and dates out.
    ["@metrics-book/charts/page-filters", "services/page-read.ts", "withBlockChoices"],
    ["@metrics-book/charts/page-filters", "services/page-exports.ts", "withBlockChoices"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "trendGrain"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "isTrendGrainKey"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "trendGrainKeys"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "trendSteps"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "blockChoiceKeys"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "isBlockChoiceKey"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "isTableSplitKey"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "tableSplitKeys"],
    ["@metrics-book/charts/page-filters", "services/block-choices.ts", "tableSplitsOf"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "tableSplitKeys"],
    ["@metrics-book/charts/page-filters", "services/page-markdown.ts", "tableSplitsOf"],
    ["@metrics-book/charts/page-filters", "services/page-metric-names.ts", "tableSplitsOf"],
    ["@metrics-book/charts/page-filters", "services/pages.ts", "tableSplitKeys"],
    ["@metrics-book/charts/page-filters", "services/pages.ts", "tableSplitsOf"],
    ["@metrics-book/charts/page-filters", "services/pages.ts", "withTableSplit"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "tableSplitsOf"],
    ["@metrics-book/charts/page-filters", "services/page-export-scope.ts", "keySegment"],
    ["@metrics-book/charts/page-filters", "services/pages.ts", "segmentKey"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "guideRanges"],
    // The rail's badges take their default range from it: date text, no transport.
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "pageFilters"],
    ["@metrics-book/charts/page-filters", "packages/charts/src/page-queries.ts", "rangeFilter"],
    // profit-and-loss.ts: pure statement helpers and AQL text; it imports only page-filters.ts.
    ["@metrics-book/charts/page-filters", "packages/charts/src/profit-and-loss.ts", "rangeFilter"],
    // Waterfall planning, formatting and decimal arithmetic are pure. The
    // chart source is scanned here alongside each of these API callers.
    ["@metrics-book/charts/page-queries", "packages/charts/src/waterfall.ts", "figureOf"],
    // A table's parts: AQL text and a check of the answers. Nothing is sent.
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "checkTableJoinKeys"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "tableColumnsQuery"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "tableComparison"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "TableJoinError"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "tableParts"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "unappliedTableSplit"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "columnsOf"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "tableTotal"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "tableText"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/table-breakdown.ts", "withTableChanges"],
    ["@metrics-book/charts/waterfall", "packages/charts/src/table-breakdown.ts", "decimalSum"],
    ["@metrics-book/charts/table-breakdown", "services/page-asks.ts", "tableBreakdown"],
    ["@metrics-book/charts/table-breakdown", "services/page-asks.ts", "tableBreakdownQueries"],
    // What a block offers its reader, against what a picture names. Text in, text out.
    ["@metrics-book/charts/block-view", "services/block-choices.ts", "blockViewOf"],
    ["@metrics-book/charts/block-view", "services/page-filter-refusals.ts", "blockViewOf"],
    ["@metrics-book/charts/block-view", "services/page-filter-refusals.ts", "MAP_PLACE"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "dimensionDefault"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "filterChoices"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "isBlockChoiceKey"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "PERIODS"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "pageFilters"],
    ["@metrics-book/charts/page-filters", "services/page-filter-refusals.ts", "readsFilter"],
    ["@metrics-book/charts/table-breakdown", "services/page-filter-refusals.ts", "openRowsPlace"],
    ["@metrics-book/charts/block-view", "services/page-exports.ts", "drawnAlone"],
    // Which guide figures read the guide's 90 days, and those days: names and dates.
    ["@metrics-book/charts/block-view", "services/page-export-figures.ts", "EXPLAINED"],
    ["@metrics-book/charts/block-view", "services/page-export-figures.ts", "readsGuidePeriod"],
    ["@metrics-book/charts/page-filters", "services/page-export-figures.ts", "guideRanges"],
    ["@metrics-book/charts/block-view", "services/page-exports.ts", "PICTURE_WIDTHS"],
    ["@metrics-book/charts/block-view", "services/page-exports.ts", "PICTURE_WINDOWS"],
    ["@metrics-book/charts/block-view", "services/block-choices.ts", "blockViewOffer"],
    ["@metrics-book/charts/block-view", "services/block-choices.ts", "offersView"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "columnsOf"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "figureAql"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "figureOf"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "mapHeatOf"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "mapMixOf"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "mapViews"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "tableLabel"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "tableSortName"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/block-view.ts", "tilesBreakDown"],
    ["@metrics-book/charts/profit-and-loss", "packages/charts/src/block-view.ts", "statementLines"],
    // Open rows and their parts in an export: text and rows in, text and rows out.
    ["@metrics-book/charts/table-breakdown", "services/block-choices.ts", "openRowsOf"],
    ["@metrics-book/charts/table-breakdown", "services/block-choices.ts", "openRowsPlace"],
    ["@metrics-book/charts/table-breakdown", "services/block-choices.ts", "openRowsPrefix"],
    ["@metrics-book/charts/table-breakdown", "services/block-choices.ts", "tableBreakdown"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "BREAKDOWN_PARTS"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "checkTableRowKeys"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "openRowsPrefix"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "partsKey"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "partsText"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "rowIsOpen"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "firstParts"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tableBreakdown"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tableBreakdownQueries"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tablePartsNotes"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tablePartsWhole"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tableRowParts"],
    ["@metrics-book/charts/table-breakdown", "services/page-markdown.ts", "tableRowsStand"],
    ["@metrics-book/charts/page-filters", "services/page-export-periods.ts", "sparkRanges"],
    ["@metrics-book/charts/page-queries", "services/page-export-periods.ts", "figureAql"],
    // drawn-refs.ts: names the metrics a block uses from its inputs; no I/O.
    ["@metrics-book/charts/drawn-refs", "services/page-metric-names.ts", "drawnRefsOf"],
    ["@metrics-book/charts/drawn-refs", "services/page-asks.ts", "filtersOfBlock"],
    ["@metrics-book/charts/drawn-refs", "services/page-export-periods.ts", "filtersOfBlock"],
    ["@metrics-book/charts/drawn-refs", "services/page-exports.ts", "filtersOfBlock"],
    ["@metrics-book/charts/drawn-refs", "services/page-markdown.ts", "filtersOfBlock"],
    ["@metrics-book/charts/drawn-refs", "services/page-markdown.ts", "metricsOfBlock"],
    ["@metrics-book/charts/drawn-refs", "services/pages.ts", "metricsOfBlock"],
    ["@metrics-book/charts/page-queries", "packages/charts/src/drawn-refs.ts", "mapHeatOf"],
    ["@metrics-book/charts/profit-and-loss", "packages/charts/src/drawn-refs.ts", "statementLines"],
    ["@metrics-book/charts/waterfall", "packages/charts/src/drawn-refs.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "packages/charts/src/drawn-refs.ts", "waterfallRefs"],
    ["@metrics-book/charts/waterfall", "access/page-catalog.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-asks.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-asks.ts", "waterfallRanges"],
    ["@metrics-book/charts/waterfall", "services/page-asks.ts", "waterfallRefs"],
    ["@metrics-book/charts/waterfall", "services/page-asks.ts", "waterfallRequests"],
    ["@metrics-book/charts/waterfall", "services/page-export-periods.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-export-periods.ts", "waterfallRanges"],
    ["@metrics-book/charts/waterfall", "services/page-export-periods.ts", "waterfallRequests"],
    ["@metrics-book/charts/waterfall", "services/page-figures.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-figures.ts", "waterfallRefs"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallChange"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallFormats"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallRanges"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallRequests"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallRows"],
    ["@metrics-book/charts/waterfall", "services/page-markdown.ts", "waterfallValue"],
    ["@metrics-book/charts/waterfall", "services/page-metric-names.ts", "waterfallOf"],
    ["@metrics-book/charts/waterfall", "services/page-metric-names.ts", "waterfallRefs"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "scalarAql"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "scalarsAql"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "seriesAql"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "bottomLine"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "ratioChange"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementChange"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementColumnsAql"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementCompares"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementGrain"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementGroups"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementLines"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementShare"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementSteps"],
    ["@metrics-book/charts/profit-and-loss", "services/page-markdown.ts", "statementValues"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementColumnsAql"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementCompares"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementGrain"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementGroups"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementLines"],
    ["@metrics-book/charts/profit-and-loss", "services/page-asks.ts", "statementParts"],
    ["@metrics-book/charts/profit-and-loss", "services/page-metric-names.ts", "statementLines"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "drawnByScript"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "partNames"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "readPlansTable"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableRecordKey"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "trendTabPlanned"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "seriesAql"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "statementLabel"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "statementQuery"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableQuery"],
    ["@metrics-book/charts/page-queries", "services/page-plan.ts", "scalarAql"],
    ["@metrics-book/charts/page-queries", "services/page-plan.ts", "readsCompleteDays"],
    ["@metrics-book/charts/page-queries", "services/page-read.ts", "figureRanges"],
    // Tables, pivots and maps: each builds AQL text, a label, a plan or a
    // slice of an answer. tableDatasetOrder awaits only the schemaOf its
    // caller passes in, which reads through the api's own catalog service.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "mapDataset"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "mapMetricPlanned"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "mapQuery"],
    // A map's heat layer: its inputs read and its AQL text. Neither awaits.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "mapHeatOf"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "mapHeatQuery"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "passOverHidden"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "pivotDataset"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "pivotOf"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "pivotParts"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "pivotQuery"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableDataset"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableDatasetOrder"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableColumnsQuery"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableParts"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableTotalQuery"],
    // A tile's breakdown: AQL text, grouped tiles, a label and a reading of
    // the api's own warnings. None of them awaits or fetches.
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "breakdownAql"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "breakdownGroups"],
    // The plan columns a table leaves out before any day is complete, by name; no I/O.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableWaiting"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableWaiting"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableWithout"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "breakdownLabel"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "breakdownUnsplit"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tilesBreakDown"],
    // Tiles read without the page's period: whether a block says so, and its
    // AQL text. Neither awaits or fetches.
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tilesUndated"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "undatedScalarAql"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tilesUndated"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "undatedScalarAql"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "mapDataset"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "mapQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "mapHeatOf"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "mapHeatQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "passOverHidden"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotAliases"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotDataset"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotHeading"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotLabel"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotOf"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotShown"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotText"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pivotWholeRows"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableDataset"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableDatasetOrder"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableLabel"],
    // A table of several datasets: each joins or sorts rows already read, or
    // builds AQL text; TableJoinError is the refusal a join gives.
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "joinTableRows"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "checkTableJoinKeys"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableColumnsQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "TableJoinError"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableParts"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableRecordKey"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableTotal"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableText"],
    // A Total of the shown rows: each reads a page's own inputs or the keys of
    // rows already read, and answers a filter value or a sentence.
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableRowsFilter"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableRowsRefused"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableTotalLabel"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableTotals"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableTotalQuery"],
    // A column's change on the comparison period: each builds AQL text, or
    // reads, adds to or sorts rows already read.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableComparison"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableComparison"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableRowUnion"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "unappliedTableSplit"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableTotalChanges"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "withTableChanges"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "orderTableRows"],
    // A table as its reader may have it: the page's own inputs with some of
    // them left out.
    ["@metrics-book/charts/page-queries", "services/pages.ts", "columnsOf"],
    ["@metrics-book/charts/page-queries", "services/pages.ts", "tableDataset"],
    ["@metrics-book/charts/page-queries", "services/pages.ts", "tableSortColumn"],
    // The words for a table the page's period does not narrow: text only.
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "pageDates"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableDatesText"],
    // A figure limited by where: each reads a page's own inputs or writes AQL
    // text, a quoted literal or a sentence. None awaits or fetches.
    ["@metrics-book/charts/page-queries", "access/page-catalog.ts", "aqlLiteral"],
    ["@metrics-book/charts/page-queries", "semantic/engine-errors.ts", "aqlEscaped"],
    ["@metrics-book/charts/page-queries", "services/alert-fields.ts", "aqlLiteral"],
    ["@metrics-book/charts/page-queries", "services/metric-values-data.ts", "aqlLiteral"],
    ["@metrics-book/charts/page-queries", "services/filter-literal.ts", "aqlLiteral"],
    ["@metrics-book/charts/page-queries", "services/compiled-sql.ts", "figureAql"],
    // A table without the columns withheld from its reader: the page's own
    // inputs with some of them left out.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "tableWithout"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "figureAql"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "figureMetric"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "figureOf"],
    ["@metrics-book/charts/page-queries", "services/page-figures.ts", "columnsOf"],
    ["@metrics-book/charts/page-queries", "services/page-figures.ts", "tableDataset"],
    // What a table's links say its rows are: it reads the inputs it is given.
    ["@metrics-book/charts/page-queries", "services/page-figures.ts", "tableKeyed"],
    ["@metrics-book/charts/page-queries", "services/page-figures.ts", "tableSortColumn"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "columnsOf"],
    // The names a page shows: a table's columns from the page's own inputs, and
    // a bare field name joined to its model's. Neither awaits or fetches.
    ["@metrics-book/charts/page-queries", "services/page-metric-names.ts", "columnsOf"],
    ["@metrics-book/charts/page-queries", "services/page-metric-names.ts", "qualifiedField"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "figureAql"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "figureFilter"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "figureMetric"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "figureOf"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "tableSortColumn"],
    // An entity page's header: which fields it reads, the label that names the
    // entity, and their AQL text. HEADER_BLOCK is a constant.
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "HEADER_BLOCK"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "headerDimensions"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "headerLabel"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "headerOf"],
    ["@metrics-book/charts/page-queries", "services/page-asks.ts", "headerQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "HEADER_BLOCK"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "headerDimensions"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "headerLabel"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "headerQuery"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "appliesNotText"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "appliesWhen"],
    ["@metrics-book/charts/page-queries", "services/page-markdown.ts", "fieldRulesOut"],
    ["@metrics-book/charts/page-queries", "services/page-unapplied.ts", "figureMetric"],
    ["@metrics-book/charts/page-queries", "services/page-unapplied.ts", "pivotDataset"],
    ["@metrics-book/charts/page-queries", "services/page-unapplied.ts", "pivotOf"],
    ["@metrics-book/charts/page-queries", "services/page-unapplied.ts", "tableDataset"],
    ["@metrics-book/charts/page-queries", "services/page-unapplied.ts", "tableParts"],
    // Search by name: the switcher's AQL text, and a key as one segment of a
    // page's path. Both only build a string.
    ["@metrics-book/charts/page-queries", "services/search-names.ts", "entitiesAql"],
    ["@metrics-book/charts/page-filters", "services/search-names.ts", "keySegment"],
    // Compares an entity page's value with its own placeholder.
    ["@metrics-book/charts/page-queries", "spa/page-inline.ts", "noEntity"],
    ["@metrics-book/charts/page-queries", "spa/page-inline.ts", "pageReadRequest"],
    // The warm-up keys each page by the same request text a reader's page
    // read sends; pageReadRequest only builds that string.
    ["@metrics-book/charts/page-queries", "services/answer-warm-up.ts", "pageReadRequest"],
    // What a visit asks beside its page, from the request builders the browser
    // shares. HOME_TILE_VIEW is a constant; the others pick from the lists they
    // are given or build request text. railRequests also calls the dateOf its
    // caller passes, here a Map lookup. None of them sends anything.
    ["@metrics-book/charts/page-queries", "services/visit-queries.ts", "HOME_TILE_VIEW"],
    ["@metrics-book/charts/page-queries", "services/visit-queries.ts", "keyNumbers"],
    ["@metrics-book/charts/page-queries", "services/visit-queries.ts", "pageReadRequest"],
    ["@metrics-book/charts/page-queries", "services/visit-queries.ts", "railBadges"],
    ["@metrics-book/charts/page-queries", "services/visit-queries.ts", "railRequests"],
    ["ajv/dist/2020.js", "db/delivery-configuration.ts", "Ajv2020"],
    ["ajv/dist/2020.js", "services/notification-channels.ts", "Ajv2020"],
    ["drizzle-orm/node-postgres", "auth/page-export-render.ts", "drizzle"],
    ["drizzle-orm/node-postgres", "services/page-exports.ts", "drizzle"],
    ["node:perf_hooks", "ops/event-loop-delay.ts", "monitorEventLoopDelay"],
    // libpg-query parses and scans SQL text in WebAssembly; it has no transport.
    ["libpg-query", "semantic/plan-syntax.ts", "parse"],
    ["libpg-query", "semantic/plan-syntax.ts", "scan"],
    // node:v8 here sets tiering flags and reads the heap limit; no transport.
    ["node:v8", "semantic/engine.ts", "getHeapStatistics"],
    // Resolves ANFRA_URL's own host, from config, to the anfra service's
    // replica addresses (threat model B3); it sends no request of its own,
    // and the anfra fetch only swaps the host for one of those addresses.
    ["node:dns/promises", "semantic/engine.ts", "lookup"],
    ["node:v8", "semantic/wasm-tiering.ts", "setFlagsFromString"],
    // Decompresses the SPA's built copies in memory to check their bytes.
    ["node:zlib", "spa/spa.ts", "brotliDecompressSync"],
    ["node:zlib", "spa/spa.ts", "gunzipSync"],
    // Compresses an answer's own body in memory on its way out; no transport.
    ["node:stream", "http/compression.ts", "Duplex"],
    ["node:zlib", "http/compression.ts", "constants"],
    ["node:zlib", "http/compression.ts", "createBrotliCompress"],
    ["node:zlib", "http/compression.ts", "createGzip"],
    ["node:events", "http/query-response.ts", "once"],
    ["node:http", "http/query-response.ts", "ServerResponse"],
    ["node:http", "http/report-preview-response.ts", "ServerResponse"],
    ["node:http2", "http/query-response.ts", "Http2ServerResponse"],
    ["node:http2", "http/report-preview-response.ts", "Http2ServerResponse"],
    ["node:net", "access/project-access.ts", "BlockList"],
    ["node:net", "access/project-access.ts", "isIP"],
    ["node:net", "auth/authenticate.ts", "BlockList"],
    ["node:net", "auth/authenticate.ts", "isIP"],
    ["node:net", "auth/client-address.ts", "isIP"],
    ["node:net", "config.ts", "isIPv4"],
    ["pg-connection-string", "database-url.ts", "parse"],
    ["pg", "auth/schema-config.ts", "default"],
    ["pg", "db/migrate.ts", "default"],
    ["pg", "db/sync-grants.ts", "default"],
    ["pg", "services/bounded-pool.ts", "default"],
    ["pg", "services/ops-jobs.ts", "default"],
    ["pg", "services/query-evidence.ts", "default"],
    ["pg", "sync/runtime.ts", "default"],
  ].map((entry) => entry.join("|")),
);
const TEST_FILE = /(\.test|_security_test)\.[cm]?[tj]sx?$/;
// Refused in any position, so an alias or a destructure cannot hide them.
// eval and Function turn a string into code that can reach fetch.
const NAMES =
  /^(fetch|WebSocket|EventSource|createRemoteJWKSet|betterFetch|eval|Function|constructor|Reflect|getPrototypeOf|getOwnPropertyDescriptor|getOwnPropertyDescriptors|__proto__)$/;
const ROOTS = /^(process|globalThis|global)$/;
const PROCESS_MEMBERS = new Set(["env", "stdout", "exit", "exitCode", "once"]);

/** False where an identifier only names a key, not a value. */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (
    ts.isPropertyAccessExpression(p) ||
    ts.isPropertyAssignment(p) ||
    ts.isPropertySignature(p) ||
    ts.isMethodSignature(p)
  )
    return p.name !== id;
  if (ts.isBindingElement(p) || ts.isImportSpecifier(p))
    return p.propertyName !== id;
  return !ts.isTypeQueryNode(p);
}

function importedNames(node: ts.ImportDeclaration) {
  const c = node.importClause;
  const b = c?.namedBindings;
  const names = c?.name ? [{ imported: "default", local: c.name.text }] : [];
  if (b && ts.isNamedImports(b)) {
    for (const e of b.elements)
      if (!e.isTypeOnly)
        names.push({
          imported: (e.propertyName ?? e.name).text,
          local: e.name.text,
        });
  } else if (b) names.push({ imported: "*", local: b.name.text });
  return names;
}

function allowedPosition(node: ts.Identifier): boolean {
  for (let p = node.parent; !ts.isSourceFile(p); p = p.parent)
    if (
      ts.isImportDeclaration(p) ||
      ts.isPartOfTypeNode(p) ||
      ts.isTypeOnlyExportDeclaration(p)
    )
      return true;
  let value: ts.Node = node;
  while (
    ts.isParenthesizedExpression(value.parent) ||
    ts.isAsExpression(value.parent) ||
    ts.isNonNullExpression(value.parent) ||
    ts.isSatisfiesExpression(value.parent) ||
    ts.isTypeAssertionExpression(value.parent) ||
    ts.isExpressionWithTypeArguments(value.parent)
  )
    value = value.parent;
  for (
    let member: ts.Node = value.parent;
    ts.isPropertyAccessExpression(member) ||
    ts.isParenthesizedExpression(member) ||
    ts.isAsExpression(member) ||
    ts.isNonNullExpression(member) ||
    ts.isSatisfiesExpression(member) ||
    ts.isTypeAssertionExpression(member) ||
    ts.isExpressionWithTypeArguments(member);
    member = member.parent
  )
    if (
      ts.isPropertyAccessExpression(member) &&
      /^(bind|call|apply|prototype)$/.test(member.name.text)
    )
      return false;
  const p = value.parent;
  return (
    (ts.isCallOrNewExpression(p) && p.expression === value) ||
    (ts.isVariableDeclaration(p) && p.name === value) ||
    (ts.isTaggedTemplateExpression(p) && p.tag === value) ||
    (ts.isPropertyAccessExpression(p) && p.expression === value) ||
    (ts.isBinaryExpression(p) &&
      ((p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
        p.right === value) ||
        /^(===|!==)$/.test(p.operatorToken.getText())))
  );
}

function findNetworkCalls(src: string, name = "apps/api/src/scratch.ts") {
  const file = ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true);
  const importer = name.replace(/^apps\/api\/src\//, "");
  const found: { line: number; construct: string }[] = [];
  const packageBindings = new Set<string>();
  const scopedBindings = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !/^\.\.?\//.test(node.moduleSpecifier.text) &&
      node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
    )
      for (const n of importedNames(node)) {
        packageBindings.add(n.local);
        if (
          n.imported === "*" ||
          n.imported === "default" ||
          !ALLOWED.has(node.moduleSpecifier.text)
        )
          scopedBindings.add(n.local);
      }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = ts.isAwaitExpression(node.initializer)
        ? node.initializer.expression
        : node.initializer;
      if (
        ts.isCallExpression(init) &&
        init.expression.kind === ts.SyntaxKind.ImportKeyword &&
        init.arguments[0] &&
        ts.isStringLiteral(init.arguments[0]) &&
        !/^\.\.?\//.test(init.arguments[0].text)
      ) {
        packageBindings.add(node.name.text);
        scopedBindings.add(node.name.text);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const sensitive = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) &&
      (packageBindings.has(node.text) || ROOTS.test(node.text))) ||
    Boolean(ts.forEachChild(node, sensitive));
  const sensitiveTarget = (expression: ts.Expression): boolean => {
    while (
      ts.isParenthesizedExpression(expression) ||
      ts.isAsExpression(expression) ||
      ts.isNonNullExpression(expression) ||
      ts.isSatisfiesExpression(expression)
    )
      expression = expression.expression;
    return (
      sensitive(expression) ||
      ts.isFunctionExpression(expression) ||
      ts.isArrowFunction(expression) ||
      ts.isClassExpression(expression)
    );
  };
  const add = (node: ts.Node, construct: string): void => {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
    found.push({ line: line + 1, construct });
  };
  const isInternal = (spec: string): boolean => {
    const resolved = posix.normalize(posix.join(posix.dirname(name), spec));
    return (
      /^\.\.?\/[\w./@-]+$/.test(spec) &&
      /^(apps\/api|packages\/charts)\/src\//.test(resolved) &&
      !resolved.split("/").includes("node_modules") &&
      !TEST_FILE.test(resolved)
    );
  };
  const allowed = (spec: string, imported: string): boolean =>
    isInternal(spec) ||
    (ALLOWED.has(spec) && imported !== "*" && imported !== "default") ||
    FILE_IMPORTS.has(`${spec}|${importer}|${imported}`);
  if (/\.(cts|cjs)$/.test(name)) add(file, "CommonJS file");
  const visit = (node: ts.Node): void => {
    if (ts.isImportEqualsDeclaration(node)) {
      add(node, "import equals");
    } else if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (!ts.isStringLiteral(spec)) add(node, "nonliteral import");
      else if (node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
        const names = importedNames(node);
        const bad = (
          names.length ? names : [{ imported: "", local: "" }]
        ).filter(({ imported }) => !allowed(spec.text, imported));
        if (bad.length)
          add(
            node,
            `import ${spec.text} (${bad.map((n) => (!n.imported || n.imported === "default" ? "*" : n.imported)).join(" ")})`,
          );
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (!ts.isStringLiteral(node.moduleSpecifier))
        add(node, "nonliteral re-export");
      else if (!isInternal(node.moduleSpecifier.text))
        add(node, `re-export ${node.moduleSpecifier.text}`);
    } else if (
      ts.isMetaProperty(node) &&
      node.keywordToken === ts.SyntaxKind.ImportKeyword &&
      node.name.text !== "meta"
    ) {
      add(node, "import meta property");
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = node.arguments[0];
        if (!spec || !ts.isStringLiteral(spec)) add(node, "dynamic import");
        else {
          if (!allowed(spec.text, "*")) add(node, `import ${spec.text} (*)`);
          if (!isInternal(spec.text)) {
            // Only the shipped lazy form gets a package namespace we can track.
            const awaited = node.parent;
            const declaration = ts.isAwaitExpression(awaited)
              ? awaited.parent
              : undefined;
            const list = declaration?.parent;
            const statement = list?.parent;
            if (
              !declaration ||
              !ts.isVariableDeclaration(declaration) ||
              declaration.initializer !== awaited ||
              !ts.isIdentifier(declaration.name) ||
              !list ||
              !ts.isVariableDeclarationList(list) ||
              !(list.flags & ts.NodeFlags.Const) ||
              !statement ||
              !ts.isVariableStatement(statement) ||
              statement.modifiers?.some(
                (m) => m.kind === ts.SyntaxKind.ExportKeyword,
              )
            )
              add(node, "dynamic import binding");
          }
        }
      }
    } else if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      const t = node.text;
      const p = node.parent;
      const identifier = ts.isIdentifier(node);
      const ref = !identifier || isReference(node);
      const call = p.parent;
      const safeReflect =
        identifier &&
        t === "Reflect" &&
        ts.isPropertyAccessExpression(p) &&
        p.expression === node &&
        !p.questionDotToken &&
        /^(get|has|set|apply)$/.test(p.name.text) &&
        ts.isCallExpression(call) &&
        call.expression === p &&
        !call.questionDotToken &&
        call.arguments[0] !== undefined &&
        !sensitiveTarget(call.arguments[0]);
      if (identifier && ref && scopedBindings.has(t) && !allowedPosition(node))
        add(node, "package binding escapes");
      if (
        (identifier && t === "require") ||
        (NAMES.test(t) && (t !== "fetch" || ref) && !safeReflect)
      )
        add(node, t);
      else if (
        identifier &&
        ref &&
        ROOTS.test(t) &&
        !ts.isPropertyAccessExpression(p) &&
        !(ts.isVariableDeclaration(p) && p.name === node)
      )
        add(node, `${t} as a value`);
    }
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const owner = node.expression.getText(file);
      const key = ts.isPropertyAccessExpression(node)
        ? node.name
        : node.argumentExpression;
      const text =
        ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
      if (/^(globalThis|global|window|self)$/.test(owner) && text === "fetch")
        add(node, `${owner}.fetch`);
      if (
        ts.isElementAccessExpression(node) &&
        sensitiveTarget(node.expression)
      )
        add(node, "computed member access");
      if (ROOTS.test(owner) && ROOTS.test(text))
        add(node, "global root member");
      if (
        /^(process|globalThis\.process|global\.process)$/.test(owner) &&
        !PROCESS_MEMBERS.has(text)
      )
        add(node, `process member ${text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function trackedFiles(index: string): string[] {
  return index
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/.exec(entry);
      if (!match?.[2]) throw new Error(`Unresolved tracked source: ${entry}`);
      return match[2];
    });
}

const findingMessage = (h: { path: string; line: number; construct: string }) =>
  `${h.path}:${String(h.line)} uses ${h.construct}: send HTTP through apps/api/src/http/guarded-fetch.ts, or, if it makes no network call, add it to ALLOWED or FILE_IMPORTS in this test with a security review.`;

describe("outbound calls in the api source", () => {
  it.each(["120000", "160000"])("refuses tracked mode %s", (mode) => {
    expect(() =>
      trackedFiles(`${mode} abc123 0\tapps/api/src/helper.ts\0`),
    ).toThrow("Unresolved tracked source");
  });
  it.each(["100644", "100755"])("walks tracked mode %s", (mode) => {
    expect(trackedFiles(`${mode} abc123 0\tapps/api/src/helper.ts\0`)).toEqual([
      "apps/api/src/helper.ts",
    ]);
  });
  it("explains how to review a harmless import", () => {
    expect(
      findingMessage({ path: "file.ts", line: 2, construct: "import x (*)" }),
    ).toBe(
      "file.ts:2 uses import x (*): send HTTP through apps/api/src/http/guarded-fetch.ts, or, if it makes no network call, add it to ALLOWED or FILE_IMPORTS in this test with a security review.",
    );
  });
  // prettier-ignore
  const cases: [string, RegExp | null, (string | [string, string])[]][] = [
    ["refuses deep namespace element key", /^computed member access$/, [[`import * as pg from "echarts"; pg.a["bind"](null);`, "apps/api/src/services/metric-values.ts"]]],
    ["refuses deep default element key", /^computed member access$/, [[`import pg from "pg"; pg.a["bind"](null);`, "apps/api/src/db/migrate.ts"]]],
    ["refuses deep namespace element owner", /^computed member access$/, [[`import * as pg from "echarts"; pg.a["b"].bind(null);`, "apps/api/src/services/metric-values.ts"]]],
    ["refuses deep default element owner", /^computed member access$/, [[`import pg from "pg"; pg.a["b"].bind(null);`, "apps/api/src/db/migrate.ts"]]],
    ["refuses deep type assertion escape", /^package binding escapes$/, [[`import pg from "pg"; (<T>pg.a).bind(null);`, "apps/api/src/db/migrate.ts"]]],
    ["refuses deep type arguments escape", /^package binding escapes$/, [[`import pg from "pg"; pg.a.b<T>.bind(null);`, "apps/api/src/db/migrate.ts"]]],
    ["refuses deep namespace escape", /^package binding escapes$/, [[`import * as echarts from "echarts"; echarts.a.b.bind(null);`, "apps/api/src/services/metric-values.ts"]]],
    ["refuses deep default escape", /^package binding escapes$/, [[`import pg from "pg"; ((pg.a.b as Handler)!).bind(null);`, "apps/api/src/db/migrate.ts"]]],
    ["refuses deep namespace prototype", /^package binding escapes$/, [[`import * as echarts from "echarts"; echarts.a.b.prototype;`, "apps/api/src/services/metric-values.ts"]]],
    ["refuses deep default prototype", /^package binding escapes$/, [[`import pg from "pg"; pg.a.b.prototype;`, "apps/api/src/db/migrate.ts"]]],
    ["allows deep namespace member", null, [[`import * as echarts from "echarts"; echarts.a.b();`, "apps/api/src/services/metric-values.ts"]]],
    ["allows deep default member", null, [[`import pg from "pg"; pg.a.b();`, "apps/api/src/db/migrate.ts"]]],
    ["refuses binding bind", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; export const C = HTTP.bind(null);`, "apps/api/src/access/authorize.ts"]]],
    ["refuses binding call", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; HTTP.call(null, url);`, "apps/api/src/access/authorize.ts"]]],
    ["refuses binding apply", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; HTTP.apply(null, [url]);`, "apps/api/src/access/authorize.ts"]]],
    ["refuses binding prototype", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; export const C = HTTP.prototype;`, "apps/api/src/access/authorize.ts"]]],
    ["refuses wrapped binding bind", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; (((HTTP as Handler) satisfies Handler)!).bind(null);`, "apps/api/src/access/authorize.ts"]]],
    ["refuses global fetch", /^global\.fetch$/, [`global.fetch(u);`]],
    ["refuses window fetch", /^window\.fetch$/, [`window.fetch(u);`]],
    ["allows ordinary computed member", null, [`value[key];`]],
    ["refuses import.defer", /^import meta property$/, [`import.defer("./helper.js");`]],
    ["refuses import.source", /^import meta property$/, [`import.source("./helper.js");`]],
    ["refuses unknown import property", /^import meta property$/, [`import.other("./helper.js");`]],
    ["refuses EventSource", /^EventSource$/, [`new EventSource(url);`]],
    ["refuses global EventSource", /^EventSource$/, [`new globalThis.EventSource(url);`]],
    ["allows import.meta", null, [`import.meta.url; import.meta.resolve("@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf");`]],
    ["^import ", /^import /, [
      `import type { Agent } from "node:http";\nimport { type Agent, isIP, createServer, BlockList } from "node:net";\nimport { ServerResponse, type IncomingMessage } from "node:http";`, [`import { createRequire } from "node:module";\ncreateRequire(import.meta.url).resolve("x");`, "apps/api/src/services/metric-values.ts"], `import * as http from "node:http"; http.request(url);`, `import { request } from "undici";`, `const m = await import("axios");`, `import { spawn } from "node:child_process";`,
      // engine.ts's lookup is listed for that file and name alone.
      [`import { lookup } from "node:dns/promises"; lookup(host);`, "apps/api/src/services/query.ts"], [`import { Resolver } from "node:dns/promises";`, "apps/api/src/semantic/engine.ts"], [`import * as dns from "node:dns/promises";`, "apps/api/src/semantic/engine.ts"], [`import { lookup } from "node:dns";`, "apps/api/src/semantic/engine.ts"],
      `import { createSocket } from "node:dgram";`, `import { ClientRequest } from "node:http";`, `import { IncomingMessage } from "node:http";`, `import tls from "tls";`, `import { createRequire } from "node:module";\ncreateRequire(u);`, `import { createRequire as cr } from "module";`,
      `import { proxy } from "hono/proxy"; proxy(url);`, `import { hc } from "hono/client"; hc(url);`, `import { HTTP } from "@cerbos/http"; new HTTP(url);`, `import pg from "pg"; new pg.Client({ host }).connect();`, `import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; new StreamableHTTPClientTransport(url);`, `import { createAuthClient } from "better-auth/client"; createAuthClient().$fetch(url);`,
      `import { resolveTxt } from "node:dns/promises"; resolveTxt(host);`, `import { resolveTxt } from "node:dns"; resolveTxt(host, callback);`, `import { leak } from "./helper.test.js"; leak();`, `import { runInThisContext } from "node:vm"; runInThisContext("fe"+"tch");`, `import type { HTTP } from "@cerbos/http"; import { type Client } from "pg";`, `import {} from "./helper.test.js";`,
      `import {} from "unknown-client";`, `import { Agent } from "../../node_modules/undici/index.js";`, `import { HTTP } from "../../node_modules/@cerbos/http/lib/index.js";`, `import * as h from "../../test/access.js";`, `import { z } from "./node_modules/zod/index.js";`, [`import { clientCredentialsToken } from "better-auth/oauth2";`, "apps/api/src/auth/routes.ts"],
      [`import { refreshAccessToken } from "better-auth/oauth2";`, "apps/api/src/auth/routes.ts"], [`import { validateAuthorizationCode } from "better-auth/oauth2";`, "apps/api/src/auth/routes.ts"], [`import { getJwks } from "better-auth/oauth2";`, "apps/api/src/auth/routes.ts"], [`import { createCimdClientDiscovery } from "@better-auth/cimd";`, "apps/api/src/auth/consent.ts"], [`import { oauthDeviceAuthorization } from "@better-auth/oauth-provider";`, "apps/api/src/auth/auth.ts"], [`import { _ } from "ajv/dist/2020.js";`, "apps/api/src/access/anonymous.ts"],
      [`import Ajv from "ajv/dist/2020.js";`, "apps/api/src/access/anonymous.ts"], [`import * as pg from "pg";`, "apps/api/src/sync/runtime.ts"], [`import * as cerbos from "@cerbos/http";`, "apps/api/src/access/authorize.ts"], [`import pg, { Client } from "pg";`, "apps/api/src/sync/runtime.ts"], `import { type Client } from "unknown";`, `import { register as createRequire } from "node:module";`,
      `import { isIP } from "node:net";`, [`import { createRequire as load } from "node:module"; load(import.meta.url)("node:https");`, "apps/api/src/services/metric-values.ts"], `import "./helper.test.js?x";`, `import "./helper.test.js#x";`, `import "./%2e%2e/%2e%2e/test/access.js";`, String.raw`import "./..\\..\\test/access.js";`,
      `await import("zod");`, `await import("echarts");`, `import * as jose from "jose"; const j = jose;`, `import * as jose from "jose"; Reflect.get(jose, key);`, `import * as jose from "jose"; const copy = { ...jose };`, `import * as jose from "jose"; Object.values(jose);`,
      `import jose from "jose";`, `await import("jose");`,
    ]],
    ["allowed syntax", null, [`serve({ fetch: app.fetch }); const { fetch: send } = o;\ntype Send = typeof fetch; globalThis.structuredClone(v);`, [`import { HTTP } from "@cerbos/http";`, "apps/api/src/access/authorize.ts"], [`import pg from "pg";`, "apps/api/src/sync/runtime.ts"], `import { z } from "zod"; import "./helper.js";`, [`import "./helper.js";`, "packages/charts/src/index.ts"], [`import { Ajv2020 as Validator, type ValidateFunction } from "ajv/dist/2020.js";`, "apps/api/src/access/anonymous.ts"], `import type { HTTP } from "@cerbos/http"; import type { Client } from "pg";`, [`import { BlockList, isIP } from "node:net";`, "apps/api/src/auth/authenticate.ts"], [`import { ServerResponse } from "node:http";`, "apps/api/src/http/query-response.ts"], `process.env; process.stdout.write("x"); process.exit(1); process.exitCode = 1; process.once("exit", cb);`, `globalThis.structuredClone(value); const record = { fetch: handler };`, [`const echarts = await import("echarts");`, "apps/api/src/services/metric-values.ts"], `export * from "./helper.js";`, `import "zod"; import { type X } from "zod";`, `import { decodeJwt } from "jose"; decodeJwt(token);`, [`import * as echarts from "echarts"; echarts.init();`, "apps/api/src/services/metric-values.ts"], `class Value { constructor(readonly value: number) {} }`, `Reflect.get(value, key); Reflect.has(value, key); Reflect.set(value, key, v); Reflect.apply(fn, receiver, args);`]],
    ["^globalThis\\.fetch$", /^globalThis\.fetch$/, [`globalThis?.fetch(url);`]],
    ["^WebSocket$", /^WebSocket$/, [`new globalThis.WebSocket(url);`, `new WebSocket(url);`, `const W = WebSocket; new W(u);`]],
    ["^fetch$", /^fetch$/, [`await fetch("https://example.com");`, `export function run(fetch: Send) { return fetch(u); }`, `const { fetch } = deps;`]],
    ["^self\\.fetch$", /^self\.fetch$/, [`self["fetch"](url);`]],
    ["^globalThis as a value$", /^globalThis as a value$/, [`const { fetch: send } = globalThis;`]],
    ["^createRemoteJWKSet$", /^createRemoteJWKSet$/, [`jose.createRemoteJWKSet(url);`, `import { createRemoteJWKSet as remote } from "jose";`, `import * as jose from "jose"; jose["createRemoteJWKSet"](url);`, `import { "createRemoteJWKSet" as remote } from "jose"; remote(url);`, `import * as jose from "jose"; const { "createRemoteJWKSet": remote } = jose; remote(url);`]],
    ["^process member ", /^process member /, [`process.getBuiltinModule("node:http");`, `globalThis.process.getBuiltinModule("node:http");`, `process.execve(file, args);`, `process.dlopen(module, path);`, `process.binding("spawn_sync");`, `process._linkedBinding("x");`]],
    ["^require$", /^require$/, [`const w = require("worker_threads");`, `const load = require;`]],
    ["^import equals$", /^import equals$/, [`import cp = require("node:child_process");`, `import z = require("zod");`]],
    ["^process as a value$", /^process as a value$/, [`const { getBuiltinModule } = process;`]],
    ["^betterFetch$", /^betterFetch$/, [`import { betterFetch as bf } from "@better-fetch/fetch";`]],
    ["^eval$", /^eval$/, [`globalThis.eval("fetch(u)");`]],
    ["^Function$", /^Function$/, [`new Function("return fetch")();`]],
    ["^re-export ", /^re-export /, [`export { connect } from "node:tls";`, `export { leak } from "./helper_security_test.js";`, `export { type HTTP } from "@cerbos/http";`, [`export { HTTP } from "@cerbos/http";`, "apps/api/src/access/authorize.ts"], [`export * from "echarts";`, "apps/api/src/services/metric-values.ts"], `export { z } from "zod";`, `export * from "../../test/access.js";`]],
    ["^constructor$", /^constructor$/, [`(async () => {}).constructor("return fetch")();`, `(function () {}).constructor("return fetch")();`, `Object.constructor("return fe" + "tch")();`, `Object.getPrototypeOf(async () => {}).constructor;`, `Object["constructor"]("return fetch")();`, `const { constructor: make } = Object;`, `const key = "constructor";`, `const constructor = source;`]],
    ["^computed member access$", /^computed member access$/, [`process["getBuiltin"+"Module"]("node:https");`, `import * as jose from "jose"; jose[key](url);`, `import { decodeJwt as decode } from "jose"; decode[key];`, `import { Hono } from "hono"; Hono.prototype[key];`, `jose[key]; import * as jose from "jose";`, `globalThis[key];`, `global[key];`, `(async () => {})[key];`, `(function () {})[key];`, `(class {})[key];`]],
    ["^global root member$", /^global root member$/, [`const p = globalThis.process; p.getBuiltinModule("node:https");`, `const g = globalThis.globalThis; g["fe"+"tch"](url);`, `const p = global.process; p.execve(file, args);`]],
    ["^dynamic import$", /^dynamic import$/, [`await import(target);`]],
    ["^CommonJS file$", /^CommonJS file$/, [[`const value = 1;`, "apps/api/src/scratch.cts"], [`const value = 1;`, "packages/charts/src/scratch.cjs"], [`const load = require; load("node:https");`, "apps/api/src/scratch.cts"]]],
    ["^package binding escapes$", /^package binding escapes$/, [[`import { HTTP } from "@cerbos/http"; export { HTTP };`, "apps/api/src/access/authorize.ts"], [`import { HTTP as Client } from "@cerbos/http"; export { Client as HTTP };`, "apps/api/src/access/authorize.ts"], [`import { HTTP } from "@cerbos/http"; export default HTTP;`, "apps/api/src/access/authorize.ts"], `import * as jose from "jose"; const j = jose;`, [`import { HTTP } from "@cerbos/http"; let Client; Client = HTTP;`, "apps/api/src/access/authorize.ts"], [`const echarts = await import("echarts"); const e = echarts;`, "apps/api/src/services/metric-values.ts"]]],
    ["^Reflect$", /^Reflect$/, [`Reflect.get(process, key);`, `Reflect.get(() => 0, key);`, `Reflect.get((function () {}) as Handler, key);`, `Reflect.get(((class {}) satisfies Value)!, key);`, `Reflect.apply(globalThis.fetch, undefined, args);`, `Reflect.apply(globalThis.structuredClone, undefined, args);`, `Reflect.construct(Target, args);`, `Reflect.getPrototypeOf(value);`, `const R = Reflect;`, `f(Reflect);`, `Reflect[key];`, `const get = Reflect.get;`]],
    ["^(getPrototypeOf|getOwnPropertyDescriptors?|__proto__)$", /^(getPrototypeOf|getOwnPropertyDescriptors?|__proto__)$/, [`Object.getPrototypeOf(value);`, `Object.getOwnPropertyDescriptor(value, key);`, `Object.getOwnPropertyDescriptors(value);`, `const key = "__proto__";`]],
    ["^dynamic import binding$", /^dynamic import binding$/, [[`const echarts = (await import("echarts")); export { echarts };`, "apps/api/src/services/metric-values.ts"], [`const echarts = await (import("echarts")); export { echarts };`, "apps/api/src/services/metric-values.ts"], [`const { init } = await import("echarts"); export { init };`, "apps/api/src/services/metric-values.ts"], [`let charts; charts = await import("echarts"); export { charts };`, "apps/api/src/services/metric-values.ts"], [`export const echarts = await import("echarts");`, "apps/api/src/services/metric-values.ts"], [`export default await import("echarts");`, "apps/api/src/services/metric-values.ts"], [`import("echarts");`, "apps/api/src/services/metric-values.ts"]]],

    ["refuses binding in argument", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; register(HTTP);", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; register(((HTTP as Handler) satisfies Handler)!);", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; (0, HTTP);", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in return", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export function client() { return HTTP; }", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; export const client = () => HTTP;", "apps/api/src/access/authorize.ts"], ["import * as echarts from \"echarts\"; export function client() { return echarts; }", "apps/api/src/services/metric-values.ts"], ["const echarts = await import(\"echarts\"); export function client() { return echarts; }", "apps/api/src/services/metric-values.ts"]]],
    ["refuses binding in object or array", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export const client = { HTTP };", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; export const client = { http: HTTP };", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; export const client = [HTTP];", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in spread", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export const client = { ...HTTP };", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; register(...HTTP);", "apps/api/src/access/authorize.ts"], ["import pg from \"pg\"; export const client = { ...pg };", "apps/api/src/db/migrate.ts"], ["import pg from \"pg\"; await pg;", "apps/api/src/db/migrate.ts"], ["import pg from \"pg\"; const { [key]: Client } = pg;", "apps/api/src/db/migrate.ts"]]],
    ["refuses binding in conditional", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export const C = HTTP ?? null;", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; export const C = ok ? HTTP : null;", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in default parameter", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export function client(C = HTTP) {}", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in class field", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; export class C { static client = HTTP; }", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in computed destructure", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; const { [key]: Client } = HTTP;", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in await", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; await HTTP;", "apps/api/src/access/authorize.ts"]]],
    ["refuses binding in Reflect receiver", /^package binding escapes$/, [["import { HTTP } from \"@cerbos/http\"; Reflect.set(HTTP, key, value);", "apps/api/src/access/authorize.ts"], ["import { HTTP } from \"@cerbos/http\"; Reflect.get(HTTP, key);", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in call", null, [["import { HTTP } from \"@cerbos/http\"; HTTP(); (((HTTP as Handler) satisfies Handler)!)();", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in new", null, [["import { HTTP } from \"@cerbos/http\"; new HTTP(url);", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in tag", null, [["import { HTTP } from \"@cerbos/http\"; HTTP`text`;", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in static owner", null, [["import { HTTP } from \"@cerbos/http\"; HTTP.name;", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in instanceof", null, [["import { HTTP } from \"@cerbos/http\"; value instanceof HTTP;", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in identity", null, [["import { HTTP } from \"@cerbos/http\"; HTTP === value; value === HTTP; HTTP !== value; value !== HTTP;", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in type", null, [["import { HTTP } from \"@cerbos/http\"; type C = HTTP; type Factory = typeof HTTP; type Option = typeof HTTP.Options; interface I extends HTTP {} class C implements HTTP {} export type { HTTP }; export { type HTTP };", "apps/api/src/access/authorize.ts"]]],
    ["allows binding in import", null, [["import { HTTP } from \"@cerbos/http\"; ", "apps/api/src/access/authorize.ts"]]],
    ["general named binding", null, ['import { decodeJwt } from "jose"; register(decodeJwt); export { decodeJwt }; const alias = decodeJwt;']],
  ];
  it.each(cases)("%s", (_rule, expected, samples) => {
    for (const sample of samples) {
      const [source, name] =
        typeof sample === "string" ? [sample, undefined] : sample;
      const constructs = findNetworkCalls(source, name).map((f) => f.construct);
      expect(constructs, source).toEqual(
        expected
          ? expect.arrayContaining([expect.stringMatching(expected)])
          : [],
      );
    }
  });

  it("confines the connection-string parser to the database URL reader", () => {
    const source =
      'import { parse } from "pg-connection-string"; parse(value);';
    expect(findNetworkCalls(source, "apps/api/src/database-url.ts")).toEqual(
      [],
    );
    expect(findNetworkCalls(source, "apps/api/src/config.ts")).not.toEqual([]);
    expect(
      findNetworkCalls(
        'import { toClientConfig } from "pg-connection-string";',
        "apps/api/src/database-url.ts",
      ),
    ).not.toEqual([]);
  });

  it("finds no network call outside the approved set", () => {
    const read = (path: string) => readFileSync(`${root}${path}`, "utf8");
    const ruleFile = `.semgrep/rules/${RULE_ID.replaceAll("-", "_")}.yml`;
    const rules = (parse(read(ruleFile)) as { rules?: Rule[] }).rules;
    const excluded = rules?.[0]?.paths?.exclude;
    if (rules?.length !== 1 || rules[0]?.id !== RULE_ID || !excluded)
      throw new Error(`${ruleFile} changed shape: one rule with paths.exclude`);
    const approved = [
      "/apps/api/src/http/guarded-fetch.ts",
      "/apps/api/src/auth/oidc-discovery.ts",
    ];
    expect(excluded).toEqual([
      ...approved,
      ...`/apps/web/src/shell/brand.ts apps/api/**/*.test.ts apps/api/**/*_security_test.ts
        apps/api/test/** /packages/charts/src/**/*.test.ts apps/web/**/*.test.ts
        apps/web/**/*.test.tsx **/node_modules/**`.split(/\s+/),
    ]);
    const files = trackedFiles(
      execFileSync(
        "git",
        ["ls-files", "-s", "-z", "apps/api/src", "packages/charts/src"],
        {
          cwd: root,
          encoding: "utf8",
        },
      ),
    ).filter(
      (f) =>
        /\.[cm]?[tj]sx?$/.test(f) &&
        !TEST_FILE.test(f) &&
        !approved.includes(`/${f}`),
    );
    expect(files.length).toBeGreaterThan(50);
    const hits = files.flatMap((path) => {
      const text = read(path);
      const lines = text.split("\n");
      return findNetworkCalls(text, path).map((f) => ({
        ...f,
        path,
        key: `${path}|${(lines[f.line - 1] ?? "").replace(/\r$/, "")}`,
      }));
    });
    const keys = (parse(read(".semgrep-exceptions.yml")) as Exception[])
      .filter((e) => e.rule === RULE_ID)
      .map((e) => `${e.file}|${e.line}`);
    expect([
      ...hits.filter((h) => !keys.includes(h.key)).map(findingMessage),
      ...keys
        .filter((k) => /^(apps\/api|packages\/charts)\/src\//.test(k))
        .filter((k) => hits.filter((h) => h.key === k).length !== 1)
        .map((k) => `exception is stale or ambiguous: ${k}`),
    ]).toEqual([]);
  });
});
