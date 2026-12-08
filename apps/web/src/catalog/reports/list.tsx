import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { BadgeCheck, FileText, Folder, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import {
  previewQuery,
  reportImage,
  reportsQuery,
  type Report,
} from "../../reports/data";
import { Breadcrumbs, catalogCrumb } from "../../shell/page";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { useShownTheme } from "../../shell/theme";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import type { ReportsState } from "../../url-state";
import "./definition.css";

const counted = (count: number, one: string, many = `${one}s`) =>
  `${String(count)} ${count === 1 ? one : many}`;

/** What a report answers, in its own words: the question, else its description. */
export const answers = (report: Report) => report.answers || report.description;

/** Search looks at the title, the question, the metrics and the file path. */
function matches(report: Report, query: string) {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const text = [
    report.label,
    answers(report),
    ...report.metrics,
    `semantic/apps/${report.path}`,
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

/** Folders in their own order, each with its reports in theirs. */
function byFolder(reports: readonly Report[]) {
  const folders = new Map<
    string,
    { folder: Report["folder"]; reports: Report[] }
  >();
  for (const report of reports) {
    const entry = folders.get(report.folder.path) ?? {
      folder: report.folder,
      reports: [],
    };
    entry.reports.push(report);
    folders.set(report.folder.path, entry);
  }
  return [...folders.values()]
    .sort(
      (a, b) =>
        a.folder.order - b.folder.order ||
        a.folder.label.localeCompare(b.folder.label),
    )
    .map(({ folder, reports }) => ({
      folder,
      reports: reports.sort(
        (a, b) =>
          (a.order ?? Infinity) - (b.order ?? Infinity) ||
          a.label.localeCompare(b.label),
      ),
    }));
}

/**
 * The rendered preview: the report's own og:image when it sets one on this
 * origin, else the api's PNG in the viewer's theme, drawn on a canvas once the
 * card is in view. A missing preview (404) or a busy renderer after its one
 * retry (503) leaves the placeholder.
 */
function Preview({ report }: { report: Report }) {
  const element = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [broken, setBroken] = useState<string>();
  const [painted, setPainted] = useState<Blob>();
  const theme = useShownTheme();
  const image = reportImage(report.og_image);
  const preview = useQuery({
    ...previewQuery(report.path, theme),
    enabled: visible && (image === undefined || broken === image),
  });
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    });
    if (element.current) observer.observe(element.current);
    return () => {
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    const blob = preview.data;
    if (blob)
      void createImageBitmap(blob).then(
        (bitmap) => {
          const target = canvas.current;
          if (!disposed && target) {
            target.width = bitmap.width;
            target.height = bitmap.height;
            target.getContext("2d")?.drawImage(bitmap, 0, 0);
            setPainted(blob);
          }
          bitmap.close();
        },
        () => {
          if (!disposed) setPainted(undefined);
        },
      );
    return () => {
      disposed = true;
    };
  }, [preview.data]);
  const hasImage = image !== undefined && broken !== image;
  const hasPreview = preview.data != null && painted === preview.data;
  return (
    <div ref={element} className="report-thumb" data-preview>
      {hasImage ? (
        <img
          src={image}
          alt=""
          loading="lazy"
          onError={() => {
            setBroken(image);
          }}
        />
      ) : (
        <canvas
          ref={canvas}
          role="img"
          aria-label={`${report.label} preview`}
          hidden={!hasPreview}
        />
      )}
      {!hasImage && !hasPreview && (
        <span className="report-thumb-empty" data-preview-placeholder>
          <FileText size={20} strokeWidth={1.5} aria-hidden="true" />
        </span>
      )}
    </div>
  );
}

function ReportCard({ report }: { report: Report }) {
  return (
    <LinkCard as="article" className="report-card" data-report={report.path}>
      <Preview report={report} />
      <div className="report-card-body">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to="/catalog/reports/$"
            params={{ _splat: report.path }}
            className={`report-card-link ${LINK_CARD_TARGET}`}
          >
            {report.label}
          </Link>
          {report.endorsed && <Endorsed />}
        </div>
        {answers(report) !== "" && (
          <p className="text-ink-secondary">{answers(report)}</p>
        )}
        <p className="report-card-meta">
          <span>{counted(report.metrics.length, "metric")}</span>
          <span>{report.owner}</span>
        </p>
      </div>
    </LinkCard>
  );
}

export function Endorsed() {
  return (
    <span className="badge gap-1" title="Endorsed by its owner">
      <BadgeCheck size={13} strokeWidth={1.75} aria-hidden="true" />
      Endorsed
    </span>
  );
}

export default function ReportList() {
  // The index route's id keeps its trailing slash at run time, which the route types drop.
  const search: ReportsState = useSearch({ strict: false });
  const { q = "", only } = search;
  const go = useNavigate();
  const navigate = (
    next: (previous: ReportsState) => ReportsState,
    replace = false,
  ) =>
    go({
      to: "/catalog/reports",
      search: next(search),
      replace,
      resetScroll: false,
    });
  const reports = useQuery(reportsQuery);
  const header = (
    <>
      <Breadcrumbs trail={[catalogCrumb]} />
      <h1 className="page-title">Reports</h1>
      <p className="page-note">
        Data apps written in the project. Each one answers a question with
        governed metrics, and shows only what your access allows.
      </p>
    </>
  );
  if (reports.isPending)
    return (
      <>
        {header}
        <Loading what="reports" />
      </>
    );
  if (reports.isError)
    return (
      <>
        {header}
        {reports.error instanceof ApiError && reports.error.status === 403 ? (
          <RefusalState error={reports.error} />
        ) : (
          <ErrorState error={reports.error} />
        )}
      </>
    );
  const all = reports.data;
  if (all.length === 0)
    return (
      <>
        {header}
        <EmptyState title="No reports yet">
          There are no reports you can open. Add one under semantic/apps/
          through a pull request.
        </EmptyState>
      </>
    );
  const endorsed = all.filter((report) => report.endorsed).length;
  const shown = all.filter(
    (report) => (only !== "endorsed" || report.endorsed) && matches(report, q),
  );
  const folders = byFolder(shown);
  return (
    <div className="reports-library">
      {header}
      <div className="report-tools">
        <label className="report-search">
          <span className="sr-only">Search reports</span>
          <Search size={15} strokeWidth={1.75} aria-hidden="true" />
          <input
            className="field"
            type="search"
            placeholder="Search by question, metric or file"
            autoComplete="off"
            defaultValue={q}
            onChange={(event) => {
              const value = event.currentTarget.value.trim();
              void navigate(
                (previous) => ({
                  ...previous,
                  q: value === "" ? undefined : value,
                }),
                true,
              );
            }}
          />
        </label>
        <div className="segmented" role="group" aria-label="Which reports">
          {(
            [
              [undefined, "All", all.length],
              ["endorsed", "Endorsed", endorsed],
            ] as const
          ).map(([value, label, count]) => (
            <button
              key={label}
              type="button"
              aria-pressed={only === value}
              onClick={() => {
                void navigate((previous) => ({ ...previous, only: value }));
              }}
            >
              {label}
              <span className="tab-count">{count}</span>
            </button>
          ))}
        </div>
        <p className="report-count" aria-live="polite">
          {counted(shown.length, "report")} in{" "}
          {counted(folders.length, "folder")}
        </p>
      </div>
      {folders.length === 0 ? (
        <EmptyState title="No report matches">
          {q === ""
            ? "No report is endorsed yet. Show all reports instead."
            : "Search looks at each report's question, metrics and file."}
        </EmptyState>
      ) : (
        folders.map(({ folder, reports: inFolder }) => (
          <section
            key={folder.path}
            className="report-folder"
            aria-labelledby={`report-folder-${folder.path}`}
            data-folder={folder.path}
          >
            <div className="report-folder-head">
              <h2 id={`report-folder-${folder.path}`} className="section-title">
                <Folder size={16} strokeWidth={1.75} aria-hidden="true" />
                {folder.label}{" "}
                <span className="text-meta font-normal text-ink-muted">
                  {inFolder.length}
                </span>
              </h2>
              <code className="text-meta text-ink-muted">
                semantic/apps/{folder.path === "" ? "" : `${folder.path}/`}
              </code>
            </div>
            <div className="report-grid">
              {inFolder.map((report) => (
                <ReportCard key={report.path} report={report} />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
