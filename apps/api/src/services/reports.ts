import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import type {
  Authorizer,
  AccessResource,
  AttributeValue,
} from "../access/authorize.js";
import { actionResource, type CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { technicalOwnerFor } from "./metric-facts.js";
import {
  type Report,
  type ReportCatalog,
  validReportPath,
} from "../access/report-catalog.js";
import type { AuditLog } from "../audit/audit-log.js";
import { auditedRead } from "./audited-read.js";
import { invalidName } from "./audit-name.js";
import { recordDatasets } from "./records.js";
import { type DatasetCatalog, notFound, unavailable } from "./query.js";
import {
  authorizeInChunks,
  offeredActions,
  queryableEntities,
  visibleDatasets,
} from "./visibility.js";
import type { ReadPool } from "./catalog.js";
import { linked, type LinkTarget } from "./links.js";
import type { Ui } from "./ui.js";
import { metricText, shortTextFor } from "./metric-text.js";

export interface ReportLookup {
  names(): string[];
  attributes(path: string): Promise<Record<string, AttributeValue> | null>;
}
export interface ReportVisibility {
  visibleReportIds(principal: Principal): Promise<string[]>;
}

const reportResource = (
  path: string,
  attr: Record<string, AttributeValue> = {},
): AccessResource => ({
  kind: "report",
  id: validReportPath(path) ? `report:${path}` : invalidName(path),
  attr,
});

/** One report-view decision per request, shared by report, catalog and search reads. */
export async function visibleReportIds(
  authorizer: Authorizer,
  reports: ReportLookup,
  principal: Principal,
): Promise<string[]> {
  try {
    const names = reports.names();
    if (new Set(names).size !== names.length)
      throw new Error("the report catalog lists a path twice");
    const entries = await Promise.all(
      names.map(async (path) => {
        const attr = await reports.attributes(path);
        return attr === null ? null : reportResource(path, attr);
      }),
    );
    const resources = entries.filter((entry) => entry !== null);
    const decisions = await authorizeInChunks(
      authorizer,
      principal,
      "view",
      resources,
    );
    return resources
      .filter((_, index) => decisions[index] === true)
      .map(({ id }) => id);
  } catch (cause) {
    throw unavailable(cause);
  }
}

export type ReportAnswer = Pick<
  Report,
  | "path"
  | "label"
  | "description"
  | "audience"
  | "order"
  | "endorsed"
  | "og_image"
> & {
  folder: { path: string; label: string; order: number };
  /**
   * Who keeps the report. A team name reaches every reader; an address only
   * the channels that may carry one, so it can be left out.
   */
  owner?: string;
  /** Its folders' labels, then its own: they organize, never decide access. */
  labels: string[];
  link: string | null;
  link_target: LinkTarget;
  answers: string;
  datasets: string[];
  metrics: string[];
};
export type ReportDeps = {
  pool: ReadPool;
  reports: ReportCatalog;
  catalog: DatasetCatalog;
  authorizer: Authorizer;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  projectRoot: string;
  /** What the project serves; links follow it. */
  ui: Ui;
  /**
   * The declared actions and where their entities' datasets are read, to
   * decide which a reader is offered; none is offered without.
   */
  actions?: {
    declared: readonly CatalogAction[];
    db: Pick<Pool, "query">;
  };
  /** Which of these pages the reader may open; without it a report links none. */
  openPages?: (
    principal: Principal,
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
};

export function createReportService({
  pool,
  reports,
  catalog,
  authorizer,
  audit,
  projectRoot,
  ui,
  actions: project,
  openPages,
}: ReportDeps) {
  const apps = join(realpathSync(projectRoot), "semantic/apps");
  // Only snapshot paths enter this map. A request never constructs a filename.
  const files = new Map(
    [...reports.values()].map((report) => {
      if (!validReportPath(report.path))
        throw new Error("invalid report catalog path");
      return [report.path, join(apps, report.path)];
    }),
  );
  const lookup: ReportLookup = {
    names: () => [...reports.keys()],
    attributes: (path) => {
      const report = reports.get(path);
      return Promise.resolve(
        report === undefined
          ? null
          : {
              audience: [...report.audience],
              owner: report.owner,
              datasets: [...report.datasets],
            },
      );
    },
  };
  const permitted = (principal: Principal) =>
    visibleReportIds(authorizer, lookup, principal);

  const serve = <T>(
    principal: Principal,
    id: string,
    work: () => Promise<{ answer: T; rows: number }>,
    requestId?: string,
  ) => auditedRead(audit, "report", principal, id, work, requestId);

  async function find(principal: Principal, path: string): Promise<Report> {
    const report = validReportPath(path) ? reports.get(path) : undefined;
    const [allowed] = await authorizer.authorize(principal, "view", [
      reportResource(
        path,
        report === undefined
          ? {}
          : {
              audience: [...report.audience],
              owner: report.owner,
              datasets: [...report.datasets],
            },
      ),
    ]);
    if (report === undefined || allowed !== true)
      throw notFound("report_not_found");
    return report;
  }

  /**
   * The report's actions this reader is offered, by the rule the page screens
   * follow. An action the project does not declare is offered to nobody.
   */
  async function offered(
    principal: Principal,
    actions: NonNullable<Report["actions"]>,
  ) {
    const names = new Set(actions.map(({ name }) => name));
    const wanted =
      project?.declared.filter(({ name }) => names.has(name)) ?? [];
    if (project === undefined || wanted.length === 0) return [];
    const [decisions, queryable, memberships] = await Promise.all([
      authorizeInChunks(
        authorizer,
        principal,
        "run",
        wanted.map(actionResource),
      ),
      visibleDatasets(authorizer, catalog, principal, "query"),
      Promise.all(
        [...new Set(wanted.flatMap(({ entity }) => entity ?? []))].map(
          async (entity) => ({
            entity,
            datasets: await recordDatasets(project.db, {
              name: entity,
              entity,
            }),
          }),
        ),
      ),
    ]);
    const run = new Set(
      offeredActions(
        wanted,
        decisions,
        queryableEntities(memberships, new Set(queryable)),
      ).map(({ name }) => name),
    );
    return actions.filter(({ name }) => run.has(name));
  }

  /**
   * What the report's script may do through its host: what git declares, less
   * the actions this reader may not run and the pages they may not open. An anonymous visitor gets no action
   * and no records: nothing they click can save.
   */
  async function hostCalls(principal: Principal, report: Report) {
    const { actions, records, link, links } = report;
    const signedIn = principal.kind !== "anonymous";
    const linked = [...(link === undefined ? [] : [link]), ...(links ?? [])];
    const open =
      linked.length === 0 ? undefined : await openPages?.(principal, linked);
    const others = links?.filter((page) => open?.has(page)) ?? [];
    return {
      ...(actions !== undefined &&
        signedIn && { actions: await offered(principal, actions) }),
      ...(records !== undefined && signedIn && { records: [...records] }),
      ...(link !== undefined && open?.has(link) && { link }),
      ...(others.length > 0 && { links: others }),
    };
  }

  async function textFor(visible: string[], reportIds: string[]) {
    const client = await pool.connect();
    try {
      await client.query("begin isolation level repeatable read read only");
      const allowed: [string[], string[]] = [visible, reportIds];
      return {
        text: await metricText(client, allowed),
        short: await shortTextFor(client, allowed),
      };
    } finally {
      await client.query("rollback").then(
        () => {
          client.release();
        },
        (cause: unknown) => {
          client.release(
            cause instanceof Error ? cause : new Error(String(cause)),
          );
        },
      );
    }
  }

  /** A description's first sentence, the line a list shows. */
  const firstLine = (text: string) =>
    text.trim().match(/^.*?[.!?](?=\s|$)/s)?.[0] ?? text.trim();

  function describe(
    principal: Principal,
    report: Report,
    visible: string[],
    { text, short }: Awaited<ReturnType<typeof textFor>>,
  ): ReportAnswer {
    const datasets = report.datasets.filter((dataset) =>
      visible.includes(dataset),
    );
    const description =
      text(report.description, reportResource(report.path).id) ?? "";
    return {
      path: report.path,
      ...linked(ui, "report", { path: report.path }),
      label: report.label,
      description,
      audience: report.audience,
      owner: technicalOwnerFor(principal, report.owner) ?? undefined,
      endorsed: report.endorsed,
      labels: [...(report.labels ?? [])],
      order: report.order,
      og_image: report.og_image,
      folder: report.folder ?? {
        path: report.path.split("/").slice(0, -1).join("/"),
        label: report.path.split("/").at(-2) ?? "Reports",
        order: 0,
      },
      // One line people read: its [[key]] references as names.
      answers: short(
        firstLine(report.description),
        reportResource(report.path).id,
        "whole",
      ),
      datasets,
      metrics: report.metrics.filter((metric) =>
        datasets.includes(metric.slice(0, metric.lastIndexOf("."))),
      ),
    };
  }

  return {
    visibleReportIds: permitted,
    listReports: (principal: Principal) =>
      serve(principal, "reports", async () => {
        const entries = [...reports.values()];
        const allowed = await permitted(principal);
        const visible = await visibleDatasets(authorizer, catalog, principal);
        const text = await textFor(visible, allowed);
        const answer = entries
          .filter((report) => allowed.includes(reportResource(report.path).id))
          .map((report) => describe(principal, report, visible, text));
        return { answer, rows: answer.length };
      }),
    getReport: (principal: Principal, path: string) =>
      serve(principal, reportResource(path).id, async () => {
        const report = await find(principal, path);
        const visible = await visibleDatasets(authorizer, catalog, principal);
        const text = await textFor(visible, [reportResource(report.path).id]);
        return { answer: describe(principal, report, visible, text), rows: 1 };
      }),
    getDefinition: (principal: Principal, path: string, requestId?: string) =>
      serve(
        principal,
        reportResource(path).id,
        async () => {
          const report = await find(principal, path);
          const file = files.get(report.path);
          if (file === undefined) throw unavailable();
          // The image is immutable. Reject links in any segment, and non-files,
          // rather than letting a catalog entry reach outside semantic/apps.
          if ((await realpath(file)) !== file || !(await stat(file)).isFile())
            throw unavailable();
          return {
            answer: {
              path: report.path,
              html: await readFile(file, "utf8"),
              ...(await hostCalls(principal, report)),
            },
            rows: 1,
          };
        },
        requestId,
      ),
  };
}
