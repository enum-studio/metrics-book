import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  Authorizer,
  AccessResource,
  AttributeValue,
} from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  type Report,
  type ReportCatalog,
  validReportPath,
} from "../access/report-catalog.js";
import type { AuditLog } from "../audit/audit-log.js";
import { auditedRead } from "./audited-read.js";
import { invalidName } from "./audit-name.js";
import { type DatasetCatalog, notFound, unavailable } from "./query.js";
import { authorizeInChunks, visibleDatasets } from "./visibility.js";
import type { ReadPool } from "./catalog.js";
import { linked, type LinkTarget } from "./links.js";
import type { Ui } from "./ui.js";
import { metricText } from "./metric-text.js";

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
  | "owner"
  | "order"
  | "endorsed"
  | "og_image"
> & {
  folder: { path: string; label: string; order: number };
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
};

/**
 * What the report's script may do through its host, as git declares it. An
 * anonymous visitor is offered no action: nothing they click can save.
 */
function declared(report: Report, principal: Principal) {
  const { actions, link, links } = report;
  return {
    ...(actions !== undefined &&
      principal.kind !== "anonymous" && { actions: [...actions] }),
    ...(link !== undefined && { link }),
    ...(links !== undefined && { links: [...links] }),
  };
}

export function createReportService({
  pool,
  reports,
  catalog,
  authorizer,
  audit,
  projectRoot,
  ui,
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

  async function textFor(visible: string[], reportIds: string[]) {
    const client = await pool.connect();
    try {
      await client.query("begin isolation level repeatable read read only");
      return await metricText(client, [visible, reportIds]);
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

  function describe(
    report: Report,
    visible: string[],
    text: Awaited<ReturnType<typeof metricText>>,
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
      owner: report.owner,
      endorsed: report.endorsed,
      labels: [...(report.labels ?? [])],
      order: report.order,
      og_image: report.og_image,
      folder: report.folder ?? {
        path: report.path.split("/").slice(0, -1).join("/"),
        label: report.path.split("/").at(-2) ?? "Reports",
        order: 0,
      },
      answers:
        description.trim().match(/^.*?[.!?](?=\s|$)/s)?.[0] ??
        description.trim(),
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
          .map((report) => describe(report, visible, text));
        return { answer, rows: answer.length };
      }),
    getReport: (principal: Principal, path: string) =>
      serve(principal, reportResource(path).id, async () => {
        const report = await find(principal, path);
        const visible = await visibleDatasets(authorizer, catalog, principal);
        const text = await textFor(visible, [reportResource(report.path).id]);
        return { answer: describe(report, visible, text), rows: 1 };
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
              ...declared(report, principal),
            },
            rows: 1,
          };
        },
        requestId,
      ),
  };
}
