import { KindLink } from "../shell/ui";
import { type NumberBrand } from "@metrics-book/charts";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { usePersonOnScreen } from "../api/account-reference";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client";
import { words } from "../catalog/formula/formula";
import { TechnicalName } from "../shell/page";
import { Sheet } from "../shell/shell";
import { ErrorState, Loading } from "../shell/states";
import { useRecordVisit } from "../home/record-visit";
import { sentence } from "../shell/text";
import { shownTheme, useShownTheme } from "../shell/theme";
import { treeQuery } from "../api/catalog";
import { MetricAlertAction } from "../settings/metric-alert-action";
import { AboutTitle } from "../shell/about-title";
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
import { ShortText } from "../catalog/short-text";
import { usePageViewer } from "../pages/viewer";
import "../pages/fill-page.css";
import "./reports.css";

/** What the app's `_meta.yaml` entry lets its script run, read and open. */
type Calls = Pick<Definition, "actions" | "records" | "link" | "links">;
const NO_ACTIONS: NonNullable<Calls["actions"]> = [];
const NO_RECORDS: string[] = [];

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
  const types = calls.records ?? NO_RECORDS;
  const { link, links } = calls;
  // Only a signed-in person saves or reads records; wait to know who reads
  // before drawing.
  const viewer = usePageViewer(declared.length > 0 || types.length > 0);
  const signedIn = viewer != null && viewer !== "anonymous";
  const actions = useMemo(
    () => (signedIn ? declared.map(({ name }) => name) : []),
    [declared, signedIn],
  );
  const records = signedIn ? types : NO_RECORDS;
  const waiting = unnamed || viewer === undefined;
  const open = useOpenPage();
  const reader = usePersonOnScreen();
  const { confirm, dialog } = useActionConfirm(declared, undefined, reader);
  // Read at the press, for the frame that mounted before the account was in.
  const person = useRef<string>(undefined);
  person.current = reader;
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
      appPlugin({ actions, records, link, links, open, confirm }),
      names,
      () => person.current,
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
    records,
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
  // An app fills the window as a page with `layout: fill` does
  // (docs/decisions/pages.md): one slim bar, and the frame takes the rest.
  return (
    <Sheet wide>
      <div className="fill-page">
        <div className="fill-bar">
          <div className="fill-title">
            <AboutTitle
              key={path}
              name={data.label}
              tip="What this report is, and what it reads"
              about={<AboutReport report={data} />}
            >
              <h1 className="page-title">{data.label}</h1>
            </AboutTitle>
          </div>
          <div className="page-actions flex flex-wrap items-center gap-2">
            <MetricAlertAction
              key={path}
              names={data.metrics}
              context="report"
            />
          </div>
        </div>
        <ReportFrame
          brand={definition.data.brand}
          key={path}
          title={data.label}
          html={drawn}
          datasets={datasets.data}
          calls={definition.data}
        />
      </div>
    </Sheet>
  );
}

/** What the report is, who may open it, who owns it and what it reads. */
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
    <div data-about>
      <h2 className="mb-4 text-heading">{report.label}</h2>
      {report.description !== "" && (
        <p className="mb-4 text-ink-secondary">
          <ShortText text={report.description} />
        </p>
      )}
      <dl className="facts border-t border-border pt-4">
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
        {report.owner !== undefined && (
          <div className="min-w-0">
            <dt>Owner</dt>
            <dd className="wrap-anywhere">{report.owner}</dd>
          </div>
        )}
        <div className="min-w-0">
          <dt>Source file</dt>
          <dd className="text-ink-secondary">
            <TechnicalName value={`semantic/apps/${report.path}`} />
          </dd>
        </div>
      </dl>
      {report.metrics.length > 0 && (
        <section className="mt-4 border-t border-border pt-4">
          <h3 className="mb-2 text-meta text-ink-secondary">
            Metrics in this report ({report.metrics.length})
          </h3>
          <ul className="grid gap-2">
            {report.metrics.map((name) => {
              const dot = name.lastIndexOf(".");
              const dataset = name.slice(0, dot);
              const metric = name.slice(dot + 1);
              return (
                <li key={name}>
                  <KindLink
                    kind="metric"
                    values={{ dataset, name: metric }}
                    className="link"
                    render={(content) => (
                      <Link
                        to="/catalog/metrics/$dataset/$metric"
                        params={{ dataset, metric }}
                        className="link"
                      >
                        {content}
                      </Link>
                    )}
                  >
                    {label(name)}
                  </KindLink>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
