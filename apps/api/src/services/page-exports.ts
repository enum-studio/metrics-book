import { enterAnonymousPageExport } from "../http/anonymous-limits.js";
import { CURRENT_CATALOG, authorizedAlertSource } from "./alert-source.js";
import { publishedRowPolicies, rowScopeFingerprint } from "./row-scope.js";
import {
  exportFilters,
  exportCatalogDatasets,
  withParameter,
} from "./page-export-scope.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { CatalogService } from "./catalog.js";
import type { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, gt, sql } from "drizzle-orm";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import {
  pageFilters,
  noteDays,
  trendRanges,
  withBlockChoices,
  type Range,
  daysOf,
} from "@metrics-book/charts/page-filters";
import {
  drawnAlone,
  PICTURE_WIDTHS as WIDTHS,
  PICTURE_WINDOWS,
} from "@metrics-book/charts/block-view";
import { pageExport } from "../db/schema.js";
import { randomUUID } from "node:crypto";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { guideFigureReads } from "./page-export-figures.js";
import { entityReads } from "./page-asks.js";
import { pageExportPeriods, sparkPeriods } from "./page-export-periods.js";
import { withHeaderMetrics } from "./page-metric-names.js";
import { refuseLongAddress } from "./page-export-address.js";
import { recordDatasets } from "./records.js";
import {
  blockInView,
  pageAlertNames,
  pageDatasets,
  pageRecordScopes,
  visibleHeader,
  visibleSections,
} from "./pages.js";
import { namesFor } from "./catalog-names.js";
import { nameRefusal } from "./lineage-untagged.js";
import { visibleDatasets } from "./visibility.js";
import { invalidName } from "./audit-name.js";
import type { DatasetCatalog } from "./query.js";
import type { createPageService, PageAnswer } from "./pages.js";
import type { createPageMarkdown } from "./page-markdown.js";
import { linked } from "./links.js";
import { refuseOpenFilters } from "./needed-filters.js";
import {
  refuseUnreadFilters,
  refuseUnusedParameter,
} from "./page-filter-refusals.js";
import {
  openRowsByTable,
  refuseBlockChoices,
  refuseBlockViews,
  refuseOpenRows,
  refuseUnusedViews,
  renderedBlockChoices,
  renderedPlace,
} from "./block-choices.js";
import type { Ui } from "./ui.js";
import { ServiceError, unavailable, notFound } from "./query.js";
import {
  PAGE_EXPORT_REFUSAL,
  recheckStoredMasking,
  StoredMaskingChanged,
} from "./query-masking.js";
import type { MaskingAudit } from "../access/policy-tags.js";

/** The datasets the selected block actually reads. A split button is metadata. */
const readDatasets = (block: Parameters<typeof blockInView>[0]) => {
  if (!block.table?.splits || block.table.code) return pageDatasets(block);
  const selected = { ...block.table };
  delete selected.splits;
  return pageDatasets({ ...block, table: selected });
};

type Sections = PageAnswer["sections"];

/** How a picture names its block, in the refusals that ask for one. */
const PLACE_RULE =
  "A PNG draws one block, named by its place on the page as `<section>.<block>`, both counted from 0.";

const WIDTH_RULE = `A PNG is drawn at the width of its block on your screen: a whole number of pixels from ${String(WIDTHS.least)} to ${String(WIDTHS.most)}.`;

/**
 * The reader's window, which decides whether a block is laid out for a phone
 * or a desktop; the block keeps its own width inside it. A caller that names
 * no window gets a phone's or a desktop's.
 */
const WINDOWS = {
  least: PICTURE_WINDOWS.least,
  most: PICTURE_WINDOWS.most,
  phone: 480,
  desktop: 1280,
};
const WINDOW_RULE = `A PNG is laid out for the window its reader has: a whole number of pixels from ${String(WINDOWS.least)} to ${String(WINDOWS.most)}.`;

/** The window for a caller that names only the block's width: a phone's for a phone's block, else a desktop's. */
const windowFor = (width: number) =>
  width <= WINDOWS.phone
    ? Math.max(WINDOWS.least, width)
    : Math.max(WINDOWS.desktop, width);

/** The refusals of a picture's width, window and theme; undefined where both are as a picture needs. */
function pictureShape(input: ExportInput) {
  const refuse = (
    status: 400,
    code:
      | "pages.export_width_needed"
      | "pages.export_width_unused"
      | "pages.export_width_invalid"
      | "pages.export_theme_needed",
    message: string,
    field: "width" | "window_width" | "theme",
    value: string | undefined,
    rule: string,
    suggestion: string,
  ) =>
    new ServiceError(status, code, message, undefined, {
      field,
      ...(value !== undefined && { value }),
      rule,
      suggestion,
    });
  if (input.format !== "png") {
    const field =
      input.width === undefined ? "window_width" : ("width" as const);
    const value = input[field];
    return value === undefined
      ? undefined
      : refuse(
          400,
          "pages.export_width_unused",
          "Only a PNG takes a width; every other format has its own page size.",
          field,
          String(value),
          `${field} is sent with format png only.`,
          `Leave ${field} out, or send format png.`,
        );
  }
  if (input.width === undefined)
    return refuse(
      400,
      "pages.export_width_needed",
      "Name the width to draw the picture at.",
      "width",
      undefined,
      WIDTH_RULE,
      "Send width, such as 900 for a block that is 900 pixels wide.",
    );
  if (
    !Number.isInteger(input.width) ||
    input.width < WIDTHS.least ||
    input.width > WIDTHS.most
  )
    return refuse(
      400,
      "pages.export_width_invalid",
      "A picture cannot be drawn at this width.",
      "width",
      String(input.width),
      WIDTH_RULE,
      `Send a whole number from ${String(WIDTHS.least)} to ${String(WIDTHS.most)}.`,
    );
  const { window_width: windowWidth } = input;
  if (
    windowWidth !== undefined &&
    (!Number.isInteger(windowWidth) ||
      windowWidth < WINDOWS.least ||
      windowWidth > WINDOWS.most)
  )
    return refuse(
      400,
      "pages.export_width_invalid",
      "A picture cannot be laid out for this window.",
      "window_width",
      String(windowWidth),
      WINDOW_RULE,
      "Leave window_width out for the window a block of this width has.",
    );
  if (input.theme === undefined)
    return refuse(
      400,
      "pages.export_theme_needed",
      "Name the theme to draw the picture in.",
      "theme",
      undefined,
      "A PNG is drawn in the theme you read the page in: light or dark.",
      'Send theme "light" or "dark".',
    );
  return undefined;
}

/** The places of the blocks a PNG may draw, for a refusal's suggestion. */
const pictured = (
  sections: Sections,
  exports: readonly string[],
  allowed: ReadonlySet<string>,
) =>
  sections.flatMap((section, at) =>
    section.blocks.flatMap((block, index) =>
      blockPictured(block, exports, allowed)
        ? [`${String(at)}.${String(index)}`]
        : [],
    ),
  );

/** Whether a PNG may draw this block: it is no guide's words or list, its exports allow it and the reader may query what it reads. */
const blockPictured = (
  block: Sections[number]["blocks"][number],
  exports: readonly string[],
  allowed: ReadonlySet<string>,
) =>
  Object.keys(block).every((kind) => drawnAlone(kind)) &&
  (Object.values(block)[0]?.exports ?? exports).includes("png") &&
  readDatasets(block).every((dataset) => allowed.has(dataset));

/** How many file exports one person may have queued or running at once. */
const MAX_QUEUED_EXPORTS = 3;

const placesSuggestion = (places: readonly string[]) =>
  places.length > 0
    ? `Use one of ${places.join(", ")}.`
    : "No block of this page can be downloaded as a picture; export the page as a PDF.";

/** A block the picture may not draw: a guide's words or list, one whose exports leave png out, or one that reads data the reader may not query. */
const leftOut = (place: string, suggestion: string) =>
  new ServiceError(
    403,
    "pages.export_block_left_out",
    `The block at ${place} cannot be downloaded as a picture.`,
    undefined,
    {
      field: "block",
      value: place,
      rule: "A picture draws a block whose exports, or else its page's, list png, never a guide's text or figures, and only from data you may query.",
      suggestion,
    },
  );

/**
 * The one block a PNG draws, as the reader has the page, or a refusal naming
 * the places that would pass.
 */
function picturedBlock(
  sections: Sections,
  place: string,
  exports: readonly string[],
  allowed: ReadonlySet<string>,
) {
  const [section, index] = place.split(".").map(Number);
  const found =
    section === undefined || index === undefined
      ? undefined
      : sections[section]?.blocks[index];
  const places = pictured(sections, exports, allowed);
  if (found === undefined || section === undefined)
    throw new ServiceError(
      400,
      "pages.export_block_unknown",
      `This page has no block at ${place}.`,
      undefined,
      {
        field: "block",
        value: place,
        rule: PLACE_RULE,
        suggestion: placesSuggestion(places),
      },
    );
  if (!blockPictured(found, exports, allowed))
    throw leftOut(place, placesSuggestion(places));
  return { section, block: found };
}

export type ExportInput = {
  format: "present" | "markdown" | "pdf" | "pptx" | "png";
  /** A PNG's one block, by its place on the page: `<section>.<block>`. */
  block?: string;
  /** A PNG's width in pixels: the block's own on the reader's screen, 160 to 2000. */
  width?: number;
  /** The width of the reader's window, 320 to 4000; one that suits `width` without it. */
  window_width?: number;
  filters?: Record<string, string | string[]>;
  parameter?: string;
  theme?: "light" | "dark";
};

export function createPageExports(deps: {
  pool?: Pool;
  gitSha: string;
  metricCatalog?: Pick<
    CatalogService,
    "getMetric" | "getDataset" | "catalogTree" | "metricEdges"
  >;
  weekStarts?: string;
  now?: () => Date;
  alertRules?: readonly CatalogAlertRule[];
  datasets: DatasetCatalog;
  pageService: ReturnType<typeof createPageService>;
  authorizer: Authorizer;
  audit: AuditLog;
  pageMarkdown: ReturnType<typeof createPageMarkdown>;
  /** What the project serves; links follow it. */
  ui: Ui;
}) {
  const { ui } = deps;
  const operations = {
    async get(
      principal: Principal,
      id: string,
      requestId: string = randomUUID(),
    ) {
      if (!deps.pool) throw unavailable();
      const { pool } = deps;
      if (principal.kind !== "person" || principal.impersonation) {
        try {
          await deps.audit.record({
            principal,
            requestId,
            action: "export",
            resource: { kind: "page_export", id },
            decision: "deny",
            status: "not_found",
          });
        } catch (cause) {
          throw unavailable(cause);
        }
        throw notFound("not_found");
      }
      const [row] = await drizzle(deps.pool)
        .select({
          id: pageExport.id,
          page: pageExport.page,
          status: pageExport.status,
          format: pageExport.format,
          reason: pageExport.reason,
          datasets: pageExport.datasets,
          requiredFilters: pageExport.requiredFilters,
          masking: pageExport.masking,
          answers: pageExport.answers,
        })
        .from(pageExport)
        .where(
          and(
            eq(pageExport.id, id),
            eq(pageExport.requestedBy, principal.id),
            gt(pageExport.expiresAt, sql`now()`),
          ),
        );
      let failure: ServiceError | undefined;
      let alertGeneration: string | undefined;
      let masking: MaskingAudit | null = null;
      try {
        if (!row) throw notFound("not_found");
        const resolved = await deps.pageService.resolvePage(
          principal,
          row.page,
        );
        if (!resolved.page.exports.some((format) => format === row.format))
          throw notFound("not_found");
        if (
          !(await deps.pageService.allows(principal, "export", resolved.page))
        )
          throw notFound("not_found");
        const livePolicies = await publishedRowPolicies(
          deps.pool,
          deps.datasets,
          row.datasets,
        );
        if ([...livePolicies.values()].some((policy) => !policy.matches))
          throw notFound("not_found");
        const scopes = exportFilters.parse(row.requiredFilters);
        const pinned = scopes.find((scope) => "catalog_datasets" in scope);
        if (
          !pinned ||
          row.datasets.some(
            (dataset) =>
              (pinned.row_scopes[dataset] ?? null) !==
              rowScopeFingerprint(deps.datasets, principal, dataset),
          )
        )
          throw notFound("not_found");
        if (
          !pinned.alert_receipts ||
          Object.keys(pinned.alert_receipts).length !==
            Object.keys(pinned.alert_sources).length
        )
          throw notFound("not_found");
        for (const [name, primary] of Object.entries(pinned.alert_sources)) {
          const rule = deps.alertRules?.find((r) => r.name === name);
          if (!rule || rule.metric.dataset !== primary)
            throw notFound("not_found");
          const source = await authorizedAlertSource(
            deps.pool,
            deps.datasets,
            deps.gitSha,
            rule,
            deps.authorizer,
            principal,
          );
          if (
            !source ||
            source.receipt !== pinned.alert_receipts[name] ||
            !source.datasets.every((ds) => row.datasets.includes(ds)) ||
            (alertGeneration && alertGeneration !== source.generation)
          )
            throw notFound("not_found");
          alertGeneration = source.generation;
        }
        const described = new Set(
          await visibleDatasets(deps.authorizer, deps.datasets, principal),
        );
        if (!pinned.catalog_datasets.every((name) => described.has(name)))
          throw notFound("not_found");
        const attachments = Object.entries(pinned.attachment_sources ?? {});
        const recordTypes = scopes.flatMap((scope) =>
          "record_type" in scope ? [scope.record_type] : [],
        );
        if (recordTypes.length) {
          const currentPage = await deps.pageService.getPage(
            principal,
            row.page,
            requestId,
          );
          const readable = new Map(
            currentPage.record_types.map((type) => [type.name, type]),
          );
          if (!recordTypes.every((type) => readable.has(type)))
            throw notFound("not_found");
          for (const [name, historical] of Object.entries(
            pinned.record_sources,
          )) {
            const type = readable.get(name);
            if (!type?.entity) throw notFound("not_found");
            const current = await recordDatasets(deps.pool, type);
            if (
              !current.length ||
              current.some((dataset) => !historical.includes(dataset))
            )
              throw notFound("not_found");
          }
          for (const [name, metrics] of attachments) {
            const type = readable.get(name);
            if (type?.attach === undefined) throw notFound("not_found");
            for (const [metric, historical] of Object.entries(metrics)) {
              if (
                type.attach.metrics !== "any" &&
                !type.attach.metrics.some(
                  (ref) =>
                    ref.metric === metric && historical.includes(ref.dataset),
                )
              )
                throw notFound("not_found");
              const current = await recordDatasets(deps.pool, type, { metric });
              if (
                current.length === 0 ||
                current.some((dataset) => !historical.includes(dataset))
              )
                throw notFound("not_found");
            }
          }
        }
        // A role change after rendering must not release old numbers.
        const current = new Set(
          await visibleDatasets(
            deps.authorizer,
            deps.datasets,
            principal,
            "query",
          ),
        );
        if (!row.datasets.every((dataset) => current.has(dataset)))
          throw notFound("not_found");
        // A tag the rendered file shows in the clear that is masked for the
        // requester now refuses its release, as a stored answer's read does.
        // Only a finished file is about to be released: a queued or running
        // export answers 202, and a failed one releases nothing. The decision
        // is the one the database folded together as each answer was stored;
        // an answer gone since, a page that queried data and kept no answer,
        // or a catalog that places tags differently, makes every tag of the
        // catalog count as shown in the clear. A file that read no data, of
        // text alone for one, has no tag to recheck.
        // A render that folded a decision in, a note's narrow for one,
        // read data even when it kept no answer.
        const queried =
          pinned.query_datasets.length > 0 ||
          Object.keys(pinned.alert_sources).length > 0 ||
          row.answers.length > 0 ||
          row.masking !== null;
        if (row.status === "done" && queried) {
          const kept = await deps.pool.query<{ id: string }>(
            "select id from query_result where id = any($1::uuid[]) and page_export_id = $2 and expires_at > now()",
            [row.answers, row.id],
          );
          masking = await recheckStoredMasking({
            db: deps.pool,
            authorizer: deps.authorizer,
            principal,
            stored: row.masking,
            intact: kept.rows.length === new Set(row.answers).size,
            columns: [],
            refusal: PAGE_EXPORT_REFUSAL,
            unavailable,
          });
        }
      } catch (cause) {
        if (cause instanceof StoredMaskingChanged) masking = cause.audit;
        failure =
          cause instanceof ServiceError
            ? await nameRefusal(cause, () =>
                namesFor(
                  { pool, authorizer: deps.authorizer, catalog: deps.datasets },
                  principal,
                ),
              )
            : unavailable(cause);
      }
      try {
        await deps.audit.record({
          principal,
          requestId,
          action: "export",
          resource: { kind: "page_export", id },
          decision: failure ? "deny" : "allow",
          status: failure?.code ?? "decided",
          ...(masking && { masking }),
        });
      } catch (cause) {
        throw unavailable(cause);
      }
      if (failure) throw failure;
      if (!row) throw notFound("not_found");
      const [file] = await drizzle(deps.pool)
        .select({ file: pageExport.file })
        .from(pageExport)
        .where(
          and(
            eq(pageExport.id, id),
            eq(pageExport.status, "done"),
            gt(pageExport.expiresAt, sql`now()`),
            alertGeneration
              ? sql`${alertGeneration}::uuid=(select id from (${sql.raw(CURRENT_CATALOG)}) c)`
              : undefined,
          ),
        );
      // Only a row that was done when the recheck began releases its file: a
      // poll that crosses page_export_finish got no recheck of the file.
      if (row.status !== "done") return { ...row, file: null };
      if (!file) throw notFound("not_found");
      return { ...row, file: file.file };
    },
    async list(principal: Principal, requestId?: string) {
      const [shell, queryable] = await Promise.all([
        deps.pageService.getShell(principal, requestId),
        visibleDatasets(deps.authorizer, deps.datasets, principal, "query"),
      ]);
      const listed = (path: string, title: string, parent: string | null) => {
        const parameter = deps.pageService.entityOf(path, new Set(queryable));
        const needed = deps.pageService.neededFiltersOf(
          path,
          new Set(queryable),
        );
        const single = deps.pageService.pickOneFiltersOf(
          path,
          new Set(queryable),
        );
        const purpose = deps.pageService.purposeOf(path);
        return {
          path,
          title,
          parent,
          ...(purpose !== null && { purpose }),
          // An entity page is read for one key: where to find them.
          ...(parameter !== null && { parameter }),
          // A page that needs a filter is read with it: what to pass, and
          // where its values are.
          ...(needed.length > 0 && {
            needed_filters: needed.map(
              ({ name, dimension, needed: values, choices }) => ({
                name,
                values,
                dimension,
                ...(choices && { choices }),
              }),
            ),
          }),
          ...(single.length > 0 && {
            pick_one_filters: single.map(({ name, dimension }) => ({
              name,
              dimension,
            })),
          }),
          ...linked(ui, "page", { path }),
        };
      };
      return {
        pages: shell.groups.flatMap((group) =>
          group.pages
            .filter((page) => !("app" in page))
            .flatMap((page) => [
              listed(page.path, page.title, null),
              ...page.subpages.map((sub) =>
                listed(sub.path, sub.title, page.path),
              ),
            ]),
        ),
      };
    },
    async export(
      principal: Principal,
      path: string,
      input: ExportInput,
      requestId: string = randomUUID(),
      responseSignal?: AbortSignal,
    ) {
      const resolved = await deps.pageService
        .resolvePage(principal, path)
        .catch(async (cause: unknown) => {
          const failure =
            cause instanceof ServiceError ? cause : unavailable(cause);
          try {
            await deps.audit.record({
              principal,
              requestId,
              action: "export",
              resource: { kind: "page", id: invalidName(path) },
              decision: "deny",
              status: failure.code,
            });
          } catch (error) {
            throw unavailable(error);
          }
          throw failure;
        });
      const page = resolved.page;
      // The decision above allowed the export; a block it then refuses is a
      // denial too, recorded with the refusal's code.
      const denied = async (cause: unknown) => {
        if (cause instanceof ServiceError) {
          try {
            await deps.audit.record({
              principal,
              requestId,
              action: "export",
              resource: { kind: "page", id: `page:${page.path}` },
              decision: "deny",
              status: cause.code,
            });
          } catch (recording) {
            return unavailable(recording);
          }
        }
        return cause;
      };
      let failure: ServiceError | undefined;
      try {
        if (
          principal.kind === "anonymous" &&
          (input.format === "pdf" ||
            input.format === "pptx" ||
            input.format === "png")
        )
          throw new ServiceError(
            403,
            "forbidden",
            "File exports require your own sign-in.",
          );
        if (!page.exports.includes(input.format))
          throw new ServiceError(
            403,
            "pages.export_off",
            "This format is switched off for this page.",
            undefined,
            {
              field: "format",
              value: input.format,
              rule: "Use a format in the page's exports.",
              suggestion: JSON.stringify(page.exports),
            },
          );
        if (input.format === "png" && input.block === undefined)
          throw new ServiceError(
            400,
            "pages.export_block_needed",
            "Name the block to download as a picture.",
            undefined,
            {
              field: "block",
              rule: PLACE_RULE,
              suggestion:
                'Send block, such as "0.1" for the second block of the first section.',
            },
          );
        if (input.format !== "png" && input.block !== undefined)
          throw new ServiceError(
            400,
            "pages.export_block_unused",
            "Only a PNG names a block; every other format exports the whole page.",
            undefined,
            {
              field: "block",
              value: input.block,
              rule: "block is sent with format png only.",
              suggestion: "Leave block out, or send format png.",
            },
          );
        const shape = pictureShape(input);
        if (shape !== undefined) throw shape;
        // A sub page exports only when its parent does too.
        if (!(await deps.pageService.allows(principal, "export", page)))
          throw new ServiceError(
            403,
            "forbidden",
            "This page cannot be exported.",
          );
      } catch (cause) {
        failure = cause instanceof ServiceError ? cause : unavailable(cause);
      }
      try {
        await deps.audit.record({
          principal,
          requestId,
          action: "export",
          resource: { kind: "page", id: `page:${page.path}` },
          decision: failure ? "deny" : "allow",
          status: failure?.code ?? "decided",
        });
      } catch (cause) {
        throw unavailable(cause);
      }
      if (failure) throw failure;
      if (input.format === "present") {
        const concrete =
          input.parameter && page.parameter
            ? withParameter(path, page.parameter, input.parameter)
            : path;
        // Validate a supplied entity path without reading any data for it.
        if (concrete !== path)
          await deps.pageService.resolvePage(principal, concrete);
        return { format: "present" as const, page: concrete };
      }
      // An entity page for a key the reader does not see answers as a
      // missing page, as the page itself does.
      const answer = await deps.pageService.getPage(
        principal,
        path,
        requestId,
        "display",
        input.parameter,
      );
      const weekStarts = deps.weekStarts ?? "monday";
      refuseUnreadFilters(answer, input.filters ?? {}, weekStarts);
      refuseUnusedParameter(answer, input.parameter);
      refuseOpenFilters(answer.filter_definitions ?? [], input.filters ?? {});
      const { days } = answer;
      const applied = pageFilters(
        answer.filter_definitions ?? [],
        input.filters ?? {},
        {
          ...days,
          weekStarts,
          shown: answer.filters,
        },
      );
      // Before any block is left out, so each trend keeps its name.
      refuseBlockChoices(answer.sections, input.filters ?? {}, applied);
      answer.sections = withBlockChoices(answer.sections, input.filters ?? {});
      refuseOpenRows(answer.sections, input.filters ?? {});
      if (input.format === "png") {
        try {
          refuseBlockViews(answer.sections, input.filters ?? {});
        } catch (cause) {
          throw await denied(cause);
        }
      } else refuseUnusedViews(input.filters ?? {});
      const openRows = openRowsByTable(answer.sections, input.filters ?? {});
      const allowed = new Set(
        await visibleDatasets(
          deps.authorizer,
          deps.datasets,
          principal,
          "query",
        ),
      );
      const { sections } = answer;
      // A picture keeps its one block: the export pins, renders and audits
      // only what that block reads.
      if (input.format === "png" && input.block !== undefined) {
        let picked: ReturnType<typeof picturedBlock>;
        try {
          picked = picturedBlock(sections, input.block, page.exports, allowed);
        } catch (cause) {
          throw await denied(cause);
        }
        const section = sections[picked.section];
        answer.sections =
          section === undefined ? [] : [{ ...section, blocks: [picked.block] }];
      }
      answer.sections = answer.sections.flatMap((section) => {
        const blocks = section.blocks.filter((block) => {
          const inputs = Object.values(block)[0];
          return (
            (inputs?.exports ?? page.exports).includes(input.format) &&
            readDatasets(block).every((dataset) => allowed.has(dataset))
          );
        });
        return blocks.length ? [{ ...section, blocks }] : [];
      });
      if (
        input.format === "pdf" ||
        input.format === "pptx" ||
        input.format === "png"
      ) {
        if (!deps.pool || !deps.metricCatalog) throw unavailable();
        if (
          principal.kind !== "person" ||
          !principal.connection ||
          principal.impersonation ||
          principal.page_export
        )
          throw new ServiceError(
            403,
            "forbidden",
            "Page exports require your own sign-in.",
          );
        const connection = principal.connection;
        const concrete =
          input.parameter && page.parameter
            ? withParameter(path, page.parameter, input.parameter)
            : path;
        // A trend reads its own window and comparison (trendRanges, docs/specs/
        // 2026-12-07-trend-window.md), which follow from the page's reviewed
        // definition and filters. They widen only the pinned dates of the
        // datasets of the trend's metrics, and its notes scope covers
        // `noteDays`. A tile's sparkline adds its weeks (`sparkPeriods`). The
        // pin bounds days per dataset, not per block: any query on a dataset
        // may read any day pinned for that dataset.
        const trendReads = answer.sections.flatMap((section) =>
          section.blocks.flatMap(({ trend }) => {
            if (!trend) return [];
            const own = filtersOfBlock("trend", trend, applied);
            const ranges = trendRanges(trend, own);
            const comparison =
              trend.compare === false ? null : ranges.comparison;
            return [
              {
                metrics: trend.metrics ?? [],
                notes: trend.annotations !== false,
                range: noteDays(trend, own, ranges),
                ranges: [ranges.range, ...(comparison ? [comparison] : [])],
              },
            ];
          }),
        );
        const required: object[] = [...applied.input.filters];
        if (answer.parameter !== null)
          required.push({
            field: answer.parameter.dimension,
            operator: "is",
            values: [input.parameter ?? answer.parameter.value],
          });
        const figures = await guideFigureReads(
          principal,
          deps.metricCatalog,
          answer.sections,
          {
            filtered: answer.filters.length > 0,
            days,
            allowed,
          },
        );
        const datasets = [
          ...new Set([
            ...pageDatasets(answer.header),
            ...answer.sections.flatMap((section) =>
              section.blocks.flatMap(readDatasets),
            ),
            ...figures.terms.map(({ dataset }) => dataset),
          ]),
        ];
        const queryDatasets = datasets.filter((dataset) =>
          allowed.has(dataset),
        );
        const alertSources = new Map<string, string>();
        const alertReceipts = new Map<string, string>();
        const recordSources = new Map<string, string[]>();
        const attachmentSources = new Map<string, string[]>();
        const described = await visibleDatasets(
          deps.authorizer,
          deps.datasets,
          principal,
        );
        const alertNames = answer.sections.flatMap((section) =>
          section.blocks.flatMap(pageAlertNames),
        );
        if (alertNames.length) {
          for (const rule of deps.alertRules ?? []) {
            if (!alertNames.includes(rule.name)) continue;
            const source = await authorizedAlertSource(
              deps.pool,
              deps.datasets,
              deps.gitSha,
              rule,
              deps.authorizer,
              principal,
            );
            if (!source || !source.datasets.every((ds) => allowed.has(ds)))
              continue;
            alertSources.set(rule.name, rule.metric.dataset);
            alertReceipts.set(rule.name, source.receipt);
            for (const ds of source.datasets)
              if (!datasets.includes(ds)) datasets.push(ds);
          }
          required.push({ alert_rules: [...alertSources.keys()] });
        }
        for (const section of answer.sections)
          for (const scope of section.blocks.flatMap(pageRecordScopes))
            required.push({
              ...scope,
              ...(answer.parameter
                ? { entity_key: input.parameter ?? answer.parameter.value }
                : {}),
            });
        // Records can carry data from datasets absent from the page's metrics.
        // Pin those memberships too, so a later download rechecks their access.
        for (const scope of required) {
          if (
            !("record_type" in scope) ||
            typeof scope.record_type !== "string"
          )
            continue;
          const type = answer.record_types.find(
            (entry) => entry.name === scope.record_type,
          );
          if (!type) throw notFound("not_found");
          const memberships = await recordDatasets(deps.pool, type);
          recordSources.set(type.name, memberships);
          for (const dataset of memberships) {
            if (!allowed.has(dataset)) throw notFound("not_found");
            if (!datasets.includes(dataset)) datasets.push(dataset);
          }
        }
        const annotation = answer.record_types.find(
          (type) => type.name === "annotation",
        );
        if (annotation?.attach !== undefined) {
          const attach = annotation.attach;
          // Each trend asks for its notes over its own range, so every distinct
          // range of a metric is its own exact attachment scope.
          const noteRanges = new Map<string, Map<string, Range>>();
          for (const read of trendReads) {
            if (!read.notes) continue;
            for (const ref of read.metrics) {
              if (
                attach.metrics !== "any" &&
                !attach.metrics.some(
                  ({ dataset, metric }) =>
                    dataset === ref.dataset && metric === ref.metric,
                )
              )
                continue;
              const found =
                noteRanges.get(ref.metric) ?? new Map<string, Range>();
              found.set(`${read.range.start}/${read.range.end}`, read.range);
              noteRanges.set(ref.metric, found);
            }
          }
          const narrow = Object.fromEntries([
            ...applied.input.filters.map(
              ({ field, values }): [string, string[]] => [
                field,
                values.map(String),
              ],
            ),
            ...(answer.parameter === null
              ? []
              : [
                  [
                    answer.parameter.dimension,
                    [input.parameter ?? answer.parameter.value],
                  ] satisfies [string, string[]],
                ]),
          ]);
          for (const [metric, ranges] of noteRanges) {
            const memberships = await recordDatasets(deps.pool, annotation, {
              metric,
            });
            if (
              !memberships.length ||
              !memberships.every((dataset) => allowed.has(dataset))
            )
              continue;
            attachmentSources.set(metric, memberships);
            for (const dataset of memberships)
              if (!datasets.includes(dataset)) datasets.push(dataset);
            for (const range of ranges.values())
              required.push({
                record_type: annotation.name,
                attachment: {
                  metric,
                  from: range.start,
                  to: range.end,
                  narrow,
                },
              });
          }
        }
        required.push(
          ...(await pageExportPeriods(
            principal,
            deps.metricCatalog,
            [
              ...withHeaderMetrics(answer.sections, answer.header),
              { blocks: [{ kpi_tiles: { metrics: figures.terms } }] },
            ],
            [
              applied.range,
              ...(applied.comparison ? [applied.comparison] : []),
            ],
            [
              ...trendReads,
              ...sparkPeriods(answer.sections, applied),
              ...figures.periods,
            ],
            applied,
          )),
        );
        const metricCatalog = deps.metricCatalog;
        const catalogDatasets = await exportCatalogDatasets(
          answer.sections.flatMap((section) => section.blocks),
          datasets,
          described,
          () => metricCatalog.catalogTree(principal),
        );
        // Match the page's projection. A source pinned for records alone
        // cannot supply another split or change the renderer's choice key.
        const rendered = {
          described: new Set(catalogDatasets),
          queried: new Set(queryDatasets),
        };
        required.push({
          row_scopes: Object.fromEntries(
            datasets.map((dataset) => [
              dataset,
              rowScopeFingerprint(deps.datasets, principal, dataset),
            ]),
          ),
          query_datasets: queryDatasets,
          owner_metrics: [
            ...new Set(
              answer.sections.flatMap((section) =>
                section.blocks.flatMap(({ metric_card }) =>
                  metric_card?.metric
                    ? [
                        `${metric_card.metric.dataset}.${metric_card.metric.metric}`,
                      ]
                    : [],
                ),
              ),
            ),
          ],
          explained_metrics: figures.explained,
          alert_sources: Object.fromEntries(alertSources),
          alert_receipts: Object.fromEntries(alertReceipts),
          record_sources: Object.fromEntries(recordSources),
          ...(attachmentSources.size
            ? {
                attachment_sources: {
                  annotation: Object.fromEntries(attachmentSources),
                },
              }
            : {}),
          catalog_datasets: catalogDatasets,
          // The renderer names the entity from the datasets of this export
          // alone, so its name is recorded from the same ones.
          entity_reads: entityReads(
            {
              ...answer,
              // Its page has only the blocks of those datasets, so the header
              // reads what their tiles apply to, and no other tile's field.
              header: visibleHeader(
                answer.header,
                rendered.described,
                rendered.queried,
                visibleSections(sections, rendered.described, rendered.queried),
              ),
              parameter: deps.pageService.entityOf(
                path,
                new Set(queryDatasets),
              ),
            },
            answer.parameter === null
              ? null
              : {
                  field: answer.parameter.dimension,
                  operator: "is",
                  values: [input.parameter ?? answer.parameter.value],
                },
            applied.input.filters,
          ),
          reference_date: days.today,
          // The renderer reads the pinned datasets, so it is told of no other.
          days: daysOf(days, (metric) =>
            rendered.described.has(metric.slice(0, metric.indexOf("."))),
          ),
        });
        const inView = (
          block: Sections[number]["blocks"][number],
          key: string | undefined,
          place: string,
        ) =>
          blockInView(block, rendered.described, rendered.queried, key, place);
        const filters = renderedBlockChoices(
          sections,
          input.filters ?? {},
          inView,
        );
        // The renderer's page leaves out the blocks of datasets it does not
        // read, so the picture's block may stand at another place there.
        const block =
          input.format === "png" && input.block !== undefined
            ? renderedPlace(sections, input.block, inView)
            : undefined;
        if (input.block !== undefined && block === undefined)
          throw await denied(leftOut(input.block, "Export the page as a PDF."));
        try {
          refuseLongAddress({
            path: concrete,
            theme: input.theme ?? "light",
            export: input.format,
            filters,
            ...(block !== undefined && { block, width: input.width }),
          });
        } catch (cause) {
          throw await denied(cause);
        }
        const id = randomUUID();
        const width = block === undefined ? null : (input.width ?? null);
        const queue = drizzle(deps.pool).transaction(async (transaction) => {
          // One person queues a few renders at a time: each holds a renderer
          // and the reader's access for minutes. The lock makes two requests
          // at the cap count one after the other. A render past its grant can
          // no longer start or finish, so it holds none.
          await transaction.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`page_export:${principal.id}`}, 0))`,
          );
          const queued = await transaction.execute<{ queued: number }>(sql`
            select count(*)::int as queued from public.page_export
            where requested_by=${principal.id} and status in ('pending','running')
              and grant_expires_at>clock_timestamp()
          `);
          if ((queued.rows[0]?.queued ?? 0) >= MAX_QUEUED_EXPORTS)
            throw new ServiceError(
              429,
              "pages.export_too_many",
              `You already have ${String(MAX_QUEUED_EXPORTS)} downloads being prepared.`,
              30,
              {
                field: "format",
                value: input.format,
                rule: `A person may have ${String(MAX_QUEUED_EXPORTS)} page downloads queued or running at once.`,
                suggestion: "Wait for one of them to finish, then ask again.",
              },
            );
          // Named columns only: the API holds INSERT on the request columns
          // (migration 0092), and a Drizzle insert lists the rest as DEFAULT.
          await transaction.execute(sql`
            insert into public.page_export(id,page,format,block,width,window_width,filters,parameter,theme,
              requested_by,connection,datasets,required_filters)
            values(${id}::uuid,${concrete},${input.format},${block ?? null},
              ${width},${width === null ? null : (input.window_width ?? windowFor(width))},
              ${JSON.stringify(filters)}::jsonb,
              ${input.parameter ?? resolved.value},${input.theme ?? "light"},
              ${principal.id},${JSON.stringify(connection)}::jsonb,
              array(select jsonb_array_elements_text(${JSON.stringify(datasets)}::jsonb)),${JSON.stringify(required)}::jsonb)
          `);
          // The API may insert request columns only; timestamps and run state
          // stay database-owned, including when their values are DEFAULT.
          await transaction.execute(sql`
            insert into public.job_request(job,args,trigger,requested_by)
            values('page_exports',jsonb_build_object('export_id',${id}::text),
              'manual',${principal.id})
          `);
        });
        // The refusal rolled the queue back; its audit row stands on its own.
        await queue.catch(async (cause: unknown) => {
          throw await denied(cause);
        });
        return { export_id: id, status: "pending" as const };
      }
      return {
        markdown: await deps.pageMarkdown(
          principal,
          answer,
          input.filters,
          input.parameter,
          { requestId, responseSignal, openRows },
        ),
        // Beside the text, for an agent: the exported file holds the page alone.
        layout: answer.layout_definition.name,
        ...(answer.about !== undefined && {
          about: answer.about.map((row) =>
            Object.fromEntries(row.map(({ name, text }) => [name, text])),
          ),
        }),
        ...linked(ui, "page", {
          path:
            input.parameter && page.parameter
              ? withParameter(path, page.parameter, input.parameter)
              : path,
        }),
      };
    },
  };
  return {
    ...operations,
    async export(...args: Parameters<typeof operations.export>) {
      const leave =
        args[0].kind === "anonymous" ? enterAnonymousPageExport() : undefined;
      try {
        return await operations.export(...args);
      } finally {
        leave?.();
      }
    },
  };
}
export type PageExports = ReturnType<typeof createPageExports>;
