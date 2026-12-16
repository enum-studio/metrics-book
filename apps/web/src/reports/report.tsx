import { KindLink } from "../shell/ui";
import { type NumberBrand } from "@metrics-book/charts";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client";
import { words } from "../catalog/formula/formula";
import { Breadcrumbs, TechnicalName } from "../shell/page";
import { Sheet } from "../shell/shell";
import { ErrorState, Loading } from "../shell/states";
import { useRecordVisit } from "../home/record-visit";
import { sentence } from "../shell/text";
import { shownTheme, useShownTheme } from "../shell/theme";
import { treeQuery } from "../api/catalog";
import { MetricAlertAction } from "../settings/metric-alert-action";
import {
  loadReportDatasets,
  definitionQuery,
  reportQuery,
  type Definition,
  type Report,
} from "./data";
import { ownFontsQuery, withOwnFonts } from "./fonts";
import { useActionConfirm, useOpenPage } from "./action-confirm";
import { appPlugin } from "./calls";
import { mountReport, type Datasets } from "./host";
import { shellQuery } from "../pages/data";
import { useValueNames } from "../pages/value-names";
import { usePageViewer } from "../pages/viewer";
import "./reports.css";

/** What the app's `_meta.yaml` entry lets its script run and open. */
type Calls = Pick<Definition, "actions" | "link" | "links">;
const NO_ACTIONS: NonNullable<Calls["actions"]> = [];

export function ReportFrame({
  html,
  brand,
  datasets,
  title,
  calls,
}: {
  html: string;
  brand: NumberBrand;
  datasets: Datasets;
  title: string;
  calls: Calls;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<Error>();
  const theme = useShownTheme();
  const names = useValueNames();
  // The frame runs its queries when it mounts: once, with the names in.
  const { isPending: unnamed } = useQuery(shellQuery);
  const mounted = useRef<ReturnType<typeof mountReport>>(undefined);
  const declared = calls.actions ?? NO_ACTIONS;
  const { link, links } = calls;
  // Only a signed-in person saves; wait to know who reads before drawing.
  const viewer = usePageViewer(declared.length > 0);
  const signedIn = viewer != null && viewer !== "anonymous";
  const actions = useMemo(
    () => (signedIn ? declared.map(({ name }) => name) : []),
    [declared, signedIn],
  );
  const waiting = unnamed || viewer === undefined;
  const open = useOpenPage();
  const { confirm, dialog } = useActionConfirm(declared);
  useEffect(() => {
    if (!loaded || waiting) return;
    const body = frame.current?.contentDocument?.body;
    if (!body) {
      setError(new Error("Report frame unavailable"));
      return;
    }
    mounted.current = mountReport(
      body,
      html,
      datasets,
      shownTheme(),
      title,
      false,
      brand,
      undefined,
      appPlugin({ actions, link, links, open, confirm }),
      names,
    );
    return () => {
      mounted.current?.unmount();
      mounted.current = undefined;
    };
  }, [
    loaded,
    waiting,
    html,
    datasets,
    title,
    brand,
    actions,
    link,
    links,
    open,
    confirm,
    names,
  ]);
  useEffect(() => {
    mounted.current?.setTheme(theme);
  }, [theme, loaded]);
  return (
    <>
      {error ? <ErrorState error={error} /> : null}
      {dialog}
      <iframe
        ref={frame}
        title="Report host"
        src="/report-frame"
        className="report-host"
        onLoad={() => {
          setLoaded(true);
        }}
      />
    </>
  );
}

export default function ReportPage() {
  const { _splat: path = "" } = getRouteApi("/shell/reports/$").useParams();
  const report = useQuery(reportQuery(path));
  const definition = useQuery(definitionQuery(path));
  useRecordVisit(
    "report",
    report.data?.path,
    report.isSuccess && definition.isSuccess,
  );
  const datasets = useQuery(
    queryOptions({
      queryKey: ["reports", path, "datasets", report.data?.datasets],
      enabled: report.data !== undefined,
      queryFn: async () => {
        if (!report.data) throw new Error("Report metadata missing");
        return loadReportDatasets(report.data.datasets);
      },
    }),
  );
  const html = definition.data?.html ?? "";
  const fonts = useQuery(ownFontsQuery(html));
  const drawn = useMemo(
    () => withOwnFonts(html, fonts.data ?? {}),
    [html, fonts.data],
  );
  const error = report.error ?? definition.error ?? datasets.error;
  if (error instanceof ApiError && error.status === 404)
    return (
      <Sheet>
        <h1 className="page-title">Report not found</h1>
        <p className="page-note">
          This report does not exist, or you do not have access to it.
        </p>
        <Link to="/" className="mb-button mt-4">
          Go to home
        </Link>
      </Sheet>
    );
  if (error)
    return (
      <Sheet>
        <ErrorState error={error} />
      </Sheet>
    );
  if (!report.data || !definition.data || !datasets.data || !fonts.data)
    return (
      <Sheet>
        <Loading what="the report" />
      </Sheet>
    );
  const data = report.data;
  return (
    <main id="main" tabIndex={-1} className="flex flex-1 flex-col outline-none">
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-1.5">
        <Breadcrumbs
          className=""
          trail={[{ label: "Home", link: { to: "/" } }]}
          current={data.label}
        />
        <MetricAlertAction key={path} names={data.metrics} context="report" />
      </div>
      <AboutReport report={data} />
      <ReportFrame
        brand={definition.data.brand}
        key={path}
        title={data.label}
        html={drawn}
        datasets={datasets.data}
        calls={definition.data}
      />
    </main>
  );
}

/** What the report is, who may open it, who owns it and what it reads, above the frame. */
function AboutReport({ report }: { report: Report }) {
  const tree = useQuery(treeQuery);
  const label = (name: string) => {
    const dot = name.lastIndexOf(".");
    const metric = tree.data?.domains
      .flatMap((domain) => domain.metrics)
      .find(
        (each) =>
          each.dataset === name.slice(0, dot) &&
          each.name === name.slice(dot + 1),
      );
    return metric?.label ?? sentence(words(name));
  };
  return (
    <section
      aria-label="About this report"
      className="border-b border-border px-4 py-2"
    >
      <p className="text-ink-secondary">{report.description}</p>
      <dl className="facts mt-2 flex-row flex-wrap gap-x-6 gap-y-2">
        {report.audience.length > 0 && (
          <div className="min-w-0">
            <dt>Audience</dt>
            <dd>
              {report.audience.map((role, at) => (
                <Fragment key={role}>
                  {at > 0 && ", "}
                  <span title={role}>{sentence(role)}</span>
                </Fragment>
              ))}
            </dd>
          </div>
        )}
        <div className="min-w-0">
          <dt>Owner</dt>
          <dd>{report.owner}</dd>
        </div>
        <div className="min-w-0">
          <dt>Source file</dt>
          <dd className="text-ink-secondary">
            <TechnicalName value={`semantic/apps/${report.path}`} />
          </dd>
        </div>
        <div className="min-w-0">
          <dt>Metrics in this report ({report.metrics.length})</dt>
          <dd className="flex flex-wrap gap-x-3">
            {report.metrics.map((name) => {
              const dot = name.lastIndexOf(".");
              return (
                <KindLink
                  kind="metric"
                  values={{
                    dataset: name.slice(0, dot),
                    name: name.slice(dot + 1),
                  }}
                  className="link"
                  render={(content) => (
                    <Link
                      key={name}
                      to="/catalog/metrics/$dataset/$metric"
                      params={{
                        dataset: name.slice(0, dot),
                        metric: name.slice(dot + 1),
                      }}
                      className="link"
                    >
                      {content}
                    </Link>
                  )}
                >
                  {label(name)}
                </KindLink>
              );
            })}
          </dd>
        </div>
      </dl>
    </section>
  );
}
