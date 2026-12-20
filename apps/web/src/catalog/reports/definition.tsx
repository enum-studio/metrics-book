import { KindLink, SectionOnly } from "../../shell/ui";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { BadgeCheck, Expand, Lock } from "lucide-react";
import { Fragment } from "react";
import { treeQuery, type Tree } from "../../api/catalog";
import { QuestionsSection } from "../../questions/questions-section";
import { ResourceMeta } from "../../shell/resource-meta";
import { useRecordVisit } from "../../home/record-visit";
import { ApiError } from "../../api/client";
import {
  definitionQuery,
  loadReportDatasets,
  reportQuery,
  type Definition as ReportSource,
  type Report,
} from "../../reports/data";
import { ReportFrame } from "../../reports/report";
import { DataRow, DataTable } from "../../shell/data-table";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { Breadcrumbs, catalogCrumb, TechnicalName } from "../../shell/page";
import { ShortText } from "../short-text";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { sentence } from "../../shell/text";
import { REPORT_TABS, type ReportTab } from "../../url-state";
import { words } from "../formula/formula";
import "./definition.css";

function Endorsed() {
  return (
    <span className="badge gap-1" title="Endorsed by its owner">
      <BadgeCheck size={13} strokeWidth={1.75} aria-hidden="true" />
      Endorsed
    </span>
  );
}

const route = getRouteApi("/shell/tree/catalog/reports/$");

const reportsCrumb = {
  label: "Reports",
  link: { to: "/reports/$", params: { _splat: "" } },
} as const;

const TAB_TEXT: Record<ReportTab, string> = {
  report: "Report",
  reads: "What it reads",
  definition: "Definition",
};

/** The datasets the report's frame asks anfra through, as the full-screen page loads them. */
const datasetsQuery = (report: Report) =>
  queryOptions({
    queryKey: ["reports", report.path, "datasets", report.datasets],
    queryFn: () => loadReportDatasets(report.datasets),
  });

/** A metric's dataset and name from its `dataset.metric` id. */
const split = (name: string) => {
  const dot = name.lastIndexOf(".");
  return { dataset: name.slice(0, dot), metric: name.slice(dot + 1) };
};

function metricLabel(tree: Tree | undefined, name: string) {
  const { dataset, metric } = split(name);
  return (
    tree?.domains
      .flatMap((domain) => domain.metrics)
      .find((each) => each.dataset === dataset && each.name === metric)
      ?.label ?? sentence(words(name))
  );
}

function datasetLabel(tree: Tree | undefined, name: string) {
  return (
    tree?.datasets.find((each) => each.name === name)?.label ?? sentence(name)
  );
}

/** Who may open it, by role in words, with the exact role in each title. */
function Audience({ roles }: { roles: readonly string[] }) {
  return roles.map((role, at) => (
    <Fragment key={role}>
      {at > 0 && ", "}
      <span title={role}>{sentence(role)}</span>
    </Fragment>
  ));
}

/** The report in its sandboxed frame, under a bar naming its file. */
function ReportView({
  report,
  definition,
}: {
  report: Report;
  definition: ReportSource;
}) {
  const datasets = useQuery(datasetsQuery(report));
  return (
    <section
      className="report-view"
      aria-label={`${report.label}, as it renders for you`}
    >
      <div className="report-view-bar">
        <span className="report-view-file">
          <Lock size={13} strokeWidth={1.75} aria-hidden="true" />
          <TechnicalName value={`semantic/apps/${report.path}`} />
        </span>
        <span className="text-meta text-ink-secondary">
          Runs with your access. Each query is checked and logged.
        </span>
      </div>
      {datasets.isPending ? (
        <Loading what="the report" />
      ) : datasets.isError ? (
        <ErrorState error={datasets.error} />
      ) : (
        <ReportFrame
          key={report.path}
          brand={definition.brand}
          title={report.label}
          html={definition.html}
          datasets={datasets.data}
          calls={definition}
        />
      )}
    </section>
  );
}

const METRIC_HEAD = ["Metric", "Dataset"];

/** The metrics the report asks for, each with its dataset. */
function Reads({ report, tree }: { report: Report; tree: Tree | undefined }) {
  return (
    <section>
      <h2 className="section-title mb-2">
        Metrics it asks for{" "}
        <span className="text-meta font-normal text-ink-muted">
          {report.metrics.length}
        </span>
      </h2>
      {report.metrics.length === 0 ? (
        <EmptyState title="No metrics named">
          This report names no metrics in its folder&apos;s _meta.yaml entry.
        </EmptyState>
      ) : (
        <DataTable label="Metrics it asks for" head={METRIC_HEAD}>
          {report.metrics.map((name) => {
            const { dataset, metric } = split(name);
            return (
              <DataRow
                key={name}
                linked
                cells={[
                  <Link
                    key="metric"
                    to="/catalog/metrics/$dataset/$metric"
                    params={{ dataset, metric }}
                    className={`link ${LINK_CARD_TARGET}`}
                    title={name}
                  >
                    {metricLabel(tree, name)}
                  </Link>,
                  <Link
                    key="dataset"
                    to="/catalog/datasets/$name"
                    params={{ name: dataset }}
                    className="link"
                    title={dataset}
                  >
                    {datasetLabel(tree, dataset)}
                  </Link>,
                ]}
              />
            );
          })}
        </DataTable>
      )}
      <p className="page-note mt-3">
        A report shows only what it asks for. Each query names a dataset and its
        metrics, never a table, and runs with the access of the person reading
        it.
      </p>
    </section>
  );
}

/** The file's source, one numbered line each. */
function SourceBlock({ file, html }: { file: string; html: string }) {
  return (
    <section aria-label="Report source" className="min-w-0">
      <h2 className="section-title mb-2">
        <TechnicalName value={file} />
      </h2>
      <pre
        className="report-source"
        tabIndex={0}
        aria-label={`Source of ${file}`}
      >
        <code>
          {html.split("\n").map((line, index) => (
            // The file never reorders, so the position names the line.
            <span key={index} className="source-line">
              {line}
            </span>
          ))}
        </code>
      </pre>
    </section>
  );
}

/** The HTML file read only, with who owns it, who may open it and the command that shows it. */
function Definition({ report, html }: { report: Report; html: string }) {
  const file = `semantic/apps/${report.path}`;
  return (
    <div className="report-definition">
      <SourceBlock file={file} html={html} />
      <aside className="space-y-4">
        <dl className="facts">
          <div className="min-w-0">
            <dt>Defined in</dt>
            <dd>
              <TechnicalName value={file} />
            </dd>
          </div>
          <div className="min-w-0">
            <dt>Owner</dt>
            <dd>{report.owner}</dd>
          </div>
          <div className="min-w-0">
            <dt>Open to</dt>
            <dd>
              {report.audience.length === 0 ? (
                "No role named"
              ) : (
                <Audience roles={report.audience} />
              )}
            </dd>
          </div>
          <div className="min-w-0">
            <dt>In the CLI</dt>
            <dd>
              <code className="[overflow-wrap:anywhere]">
                mb reports show {report.path}
              </code>
            </dd>
          </div>
        </dl>
        <p className="page-note">
          The page, who may open it and who owns it live in this file and its
          folder&apos;s <code>_meta.yaml</code>. Change them through a pull
          request; nothing here edits a report.
        </p>
      </aside>
    </div>
  );
}

/** One report: the report itself, what it reads and how it is defined, in tabs. */
export default function ReportDefinition() {
  const { _splat: path = "" } = route.useParams();
  // The route's search keeps an unknown value beside the validated keys, so read it again here.
  const asked: unknown = route.useSearch().tab;
  const tab = REPORT_TABS.find((each) => each === asked) ?? "report";
  const report = useQuery(reportQuery(path));
  const definition = useQuery(definitionQuery(path));
  const tree = useQuery(treeQuery);
  useRecordVisit(
    "report",
    report.data?.path,
    report.isSuccess && definition.isSuccess,
  );
  const error = report.error ?? definition.error;
  const trail = [catalogCrumb, reportsCrumb] as const;
  if (error instanceof ApiError && error.status === 404)
    return (
      <>
        <Breadcrumbs trail={trail} />
        <h1 className="page-title">Report not found</h1>
        <p className="page-note">
          This report does not exist, or you do not have access to it.
        </p>
        <SectionOnly section="reports">
          <Link
            to="/reports/$"
            params={{ _splat: "" }}
            className="mb-button mt-4"
          >
            Open the reports
          </Link>
        </SectionOnly>
      </>
    );
  if (error)
    return (
      <>
        <Breadcrumbs trail={trail} />
        {error instanceof ApiError && error.status === 403 ? (
          <RefusalState error={error} />
        ) : (
          <ErrorState error={error} />
        )}
      </>
    );
  if (report.data === undefined || definition.data === undefined)
    return (
      <>
        <Breadcrumbs trail={trail} />
        <Loading what="the report" />
      </>
    );
  const data = report.data;
  return (
    <div className="report-page">
      <Breadcrumbs trail={trail} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="page-title">{data.label}</h1>
          <ResourceMeta kind="report" target={data.path} label={data.label} />
          {data.description !== "" && (
            <p className="page-note">
              <ShortText text={data.description} />
            </p>
          )}
        </div>
        <KindLink
          kind="report"
          values={{ path: data.path }}
          className="mb-button primary shrink-0"
          render={(content) => (
            <Link
              to="/reports/$"
              params={{ _splat: data.path }}
              className="mb-button primary shrink-0"
            >
              {content}
            </Link>
          )}
        >
          <Expand size={15} strokeWidth={1.75} aria-hidden="true" />
          Open full screen
        </KindLink>
      </div>
      <p className="report-facts" aria-label="About this report">
        {data.endorsed && <Endorsed />}
        {data.audience.length > 0 && (
          <span>
            Open to <Audience roles={data.audience} />
          </span>
        )}
        <span>Owner {data.owner}</span>
      </p>
      <nav aria-label="Report views" className="tabs">
        {REPORT_TABS.map((id) => (
          <Link
            key={id}
            to="/catalog/reports/$"
            params={{ _splat: data.path }}
            search={{ tab: id === "report" ? undefined : id }}
            // Exact, so the Report tab, whose search is empty, is not active on the others.
            activeOptions={{ exact: true }}
            resetScroll={false}
            aria-current={tab === id ? "page" : undefined}
            className="tab"
          >
            {TAB_TEXT[id]}
          </Link>
        ))}
      </nav>
      {tab === "report" && (
        <ReportView report={data} definition={definition.data} />
      )}
      {tab === "reads" && <Reads report={data} tree={tree.data} />}
      {tab === "definition" && (
        <Definition report={data} html={definition.data.html} />
      )}
      <div className="mt-8">
        <QuestionsSection kind="report" target={data.path} label={data.label} />
      </div>
    </div>
  );
}
