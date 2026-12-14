import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ApiError } from "../api/client";
import {
  usageReportQuery,
  type UsageKind,
  type UsageReport,
} from "../api/usage";
import { StackedBars } from "../charts/stacked-bars";
import { calendarDate } from "../shell/dates";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import { DOORS, Meter, number } from "../usage/parts";
import "../usage/usage.css";
import { USAGE_REPORT_RANGES } from "./url-state";

const RANGE_LABELS = {
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
} as const;
const SHOWN = 20;

const weekLabel = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const week = (start: string) =>
  weekLabel.format(new Date(`${start}T00:00:00Z`));
const times = (count: number) =>
  count === 1 ? "1 time" : `${number(count)} times`;

/** The median wait for an answer in the unit a person reads: hours under a day, else days. */
export function answerTime(hours: number | null): string {
  if (hours === null) return "no question answered yet";
  return hours < 24
    ? `answered in ${hours.toFixed(1)} hours, median`
    : `answered in ${(hours / 24).toFixed(1)} days, median`;
}

type Resource = { kind: UsageKind; target: string; label: string };

/** A resource's own page. The key is its bare name, as the api names it. */
export function ResourceLink({ kind, target: name, label }: Resource) {
  const split = name.indexOf(".");
  switch (kind) {
    case "metric":
      return split < 0 ? (
        <>{label}</>
      ) : (
        <Link
          className="link"
          to="/catalog/metrics/$dataset/$metric"
          params={{
            dataset: name.slice(0, split),
            metric: name.slice(split + 1),
          }}
          title={name}
        >
          {label}
        </Link>
      );
    case "dataset":
      return (
        <Link
          className="link"
          to="/catalog/datasets/$name"
          params={{ name }}
          title={name}
        >
          {label}
        </Link>
      );
    case "source":
      return (
        <Link
          className="link"
          to="/catalog/data-sources/$source"
          params={{ source: name }}
          title={name}
        >
          {label}
        </Link>
      );
    case "report":
      return (
        <Link
          className="link"
          to="/catalog/reports/$"
          params={{ _splat: name }}
          title={name}
        >
          {label}
        </Link>
      );
    case "page":
      return (
        <Link
          className="link"
          to="/pages/$"
          params={{ _splat: name }}
          title={name}
        >
          {label}
        </Link>
      );
    case "model":
      return (
        <Link className="link" to="/catalog/models" title={name}>
          {label}
        </Link>
      );
  }
}

function Card({
  title,
  note,
  aside,
  children,
}: {
  title: string;
  note?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel min-w-0" aria-label={title}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="section-title">{title}</h2>
        {aside !== undefined && (
          <span className="text-meta text-ink-muted tabular-nums">{aside}</span>
        )}
      </div>
      {note !== undefined && (
        <p className="mt-0.5 text-meta text-ink-muted">{note}</p>
      )}
      {children}
    </section>
  );
}

function Rows({ children }: { children: ReactNode }) {
  return <ul className="mt-3 divide-y divide-border">{children}</ul>;
}

function Row({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
      <span className="min-w-0 break-words">{children}</span>
      {end !== undefined && (
        <span className="shrink-0 text-meta text-ink-muted tabular-nums">
          {end}
        </span>
      )}
    </li>
  );
}

function Nothing({ children }: { children: ReactNode }) {
  return <p className="mt-3 text-ink-muted">{children}</p>;
}

/** Whether the api counted a single read in the window: false on a fresh install. */
export const hasReads = (report: UsageReport) =>
  report.doors_weekly.some((row) => DOORS.some(({ key }) => row[key] > 0)) ||
  report.numbers.people_reading > 0;

/** The report's sections, from the api's answer. */
export function UsageReportView({ report }: { report: UsageReport }) {
  const { numbers } = report;
  const last = report.doors_weekly.at(-1);
  const agentsSummary = `Agents read ${number(report.doors_weekly[0]?.mcp ?? 0)} in the first week and ${number(last?.mcp ?? 0)} in the last.`;
  const tools = report.agent_tools.tools;
  const busiest = Math.max(1, ...tools.map((tool) => tool.calls));
  const [filterName = "via", filterValue = "mcp"] =
    report.agent_tools.audit_filter.split("=");
  const unread = report.not_read_90d;
  return (
    <>
      <dl
        className="kpi-tiles grid grid-cols-2 lg:grid-cols-4"
        aria-label="Summary"
      >
        <div>
          <dt className="look-label text-meta text-ink-muted">
            People who read something
          </dt>
          <dd className="mt-1 font-semibold">
            {number(numbers.people_reading)}
          </dd>
          <dd className="text-meta text-ink-muted">
            of {number(numbers.people_with_access)} with access
          </dd>
        </div>
        <div>
          <dt className="look-label text-meta text-ink-muted">
            Agents and service accounts
          </dt>
          <dd className="mt-1 font-semibold">
            {number(numbers.agents_active)}
          </dd>
          <dd className="text-meta text-ink-muted">
            {number(numbers.mcp_reads)} reads through MCP
          </dd>
        </div>
        <div>
          <dt className="look-label text-meta text-ink-muted">
            Searches that found nothing
          </dt>
          <dd className="mt-1 font-semibold">
            {number(numbers.searches_missed)}
          </dd>
          <dd className="text-meta text-ink-muted">
            {report.searches_missed.length} different{" "}
            {report.searches_missed.length === 1 ? "word" : "words"}
          </dd>
        </div>
        <div>
          <dt className="look-label text-meta text-ink-muted">
            Open questions
          </dt>
          <dd className="mt-1 font-semibold">
            {number(numbers.questions_open)}
          </dd>
          <dd className="text-meta text-ink-muted">
            {answerTime(numbers.median_hours_to_answer)}
          </dd>
        </div>
      </dl>
      <Card title="Reads by door" aside="Weekly, last 13 weeks">
        {/* The chart's one visible line under its title, as the kit asks. */}
        <p data-mb-summary className="mb-1 text-meta text-ink-secondary">
          {agentsSummary}
        </p>
        <StackedBars
          categories={report.doors_weekly.map((row) => week(row.week_start))}
          stacks={DOORS.map(({ key, label }) => ({
            name: label,
            values: report.doors_weekly.map((row) => row[key]),
          }))}
          label={`Reads per week by door, last ${String(report.doors_weekly.length)} weeks. ${agentsSummary}`}
        />
        <ul
          data-legend
          className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-meta"
        >
          {DOORS.map(({ key, label }, index) => (
            <li key={key} className="flex items-center gap-1.5">
              <span
                className={`u-swatch u-swatch-${String(index + 1)}`}
                aria-hidden="true"
              />
              {label}{" "}
              <strong className="tabular-nums">
                {number(last?.[key] ?? 0)}
              </strong>
            </li>
          ))}
        </ul>
      </Card>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card
          title="Read a lot, documented little"
          note="Fixing these helps the most people and agents. Ordered by reads."
        >
          {report.read_a_lot_documented_little.length === 0 ? (
            <Nothing>Nothing has been read yet in this range.</Nothing>
          ) : (
            <Rows>
              {report.read_a_lot_documented_little.map((item) => (
                <Row
                  key={`${item.kind}:${item.key}`}
                  end={
                    item.documentation_score === null
                      ? `${number(item.reads)} reads, score not measured yet`
                      : `${number(item.reads)} reads, score ${String(item.documentation_score)}`
                  }
                >
                  <ResourceLink
                    kind={item.kind}
                    target={item.key}
                    label={item.label}
                  />
                </Row>
              ))}
            </Rows>
          )}
          {!report.quality_joined && (
            <p className="mt-3 text-meta text-ink-muted">
              The documentation score joins this list once Quality is measured.
              Until then it shows the most read.
            </p>
          )}
        </Card>
        <Card
          title={
            report.history_since !== null &&
            unread.since === report.history_since
              ? `Not read since ${calendarDate(report.history_since)}`
              : "Not read in 90 days"
          }
          aside={number(unread.total)}
          note="Candidates to retire. Retiring is a pull request; the owner decides."
        >
          {unread.items.length === 0 ? (
            <Nothing>
              {unread.since === null
                ? "No reads counted yet."
                : unread.since === report.history_since
                  ? `Everything was read since ${calendarDate(unread.since)}.`
                  : "Everything was read in the last 90 days."}
            </Nothing>
          ) : (
            <Rows>
              {unread.items.slice(0, SHOWN).map((item) => (
                <Row
                  key={`${item.kind}:${item.key}`}
                  end={
                    item.owner_email === null && item.owner_team === null
                      ? "no owner"
                      : `owner ${item.owner_email ?? item.owner_team ?? ""}`
                  }
                >
                  <ResourceLink
                    kind={item.kind}
                    target={item.key}
                    label={item.label}
                  />
                </Row>
              ))}
            </Rows>
          )}
          {unread.total > Math.min(SHOWN, unread.items.length) && (
            <p className="mt-3 text-meta text-ink-muted">
              {number(unread.total - Math.min(SHOWN, unread.items.length))}{" "}
              more.
            </p>
          )}
        </Card>
      </div>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card title="Searches that found nothing">
          {report.searches_missed.length === 0 ? (
            <Nothing>Every search found something.</Nothing>
          ) : (
            <Rows>
              {report.searches_missed.map((item) => (
                <Row
                  key={item.query}
                  end={`${times(item.count)} · last ${week(item.last_day)}`}
                >
                  <strong>{item.query}</strong>
                  <span className="block text-meta text-ink-secondary">
                    {item.suggestion?.text ??
                      "No metric measures it yet. A new metric is a pull request"}
                  </span>
                </Row>
              ))}
            </Rows>
          )}
        </Card>
        <Card title="Agent tools" aside="MCP calls">
          {tools.length === 0 ? (
            <Nothing>No agent has called a tool in this range.</Nothing>
          ) : (
            <Rows>
              {tools.map((tool) => (
                <li key={tool.tool} className="flex items-center gap-3 py-2">
                  <span className="min-w-0 flex-1 break-words">
                    <code>{tool.tool}</code>
                    {tool.refused > 0 && (
                      <span className="block text-meta text-ink-secondary">
                        <Link
                          className="link"
                          to="/admin/audit"
                          search={{
                            [filterName]: filterValue,
                            decision: "deny",
                          }}
                        >
                          {number(tool.refused)} refused
                        </Link>{" "}
                        by access rules
                      </span>
                    )}
                  </span>
                  <Meter share={tool.calls / busiest} />
                  <span className="w-14 shrink-0 text-right text-meta tabular-nums">
                    {number(tool.calls)}
                  </span>
                </li>
              ))}
            </Rows>
          )}
        </Card>
      </div>
      <Card title="Teams" aside="People who read something, of the team">
        {report.teams.length === 0 ? (
          <Nothing>No team has three readers yet, so none is listed.</Nothing>
        ) : (
          <Rows>
            {report.teams.map((team) => (
              <li key={team.team} className="flex items-center gap-3 py-2">
                <span className="min-w-0 flex-1 break-words">
                  <strong>{team.label}</strong>
                  {team.most_read_metric !== null && (
                    <span className="block text-meta text-ink-secondary">
                      Most read: {team.most_read_metric}
                    </span>
                  )}
                </span>
                {team.share !== null && <Meter share={team.share} />}
                <span className="w-24 shrink-0 text-right text-meta tabular-nums">
                  {team.members > 0
                    ? `${number(team.readers)} of ${number(team.members)}`
                    : number(team.readers)}
                </span>
              </li>
            ))}
          </Rows>
        )}
      </Card>
    </>
  );
}

/** The loading, refusal, error and empty states round the report. */
export function UsageReportBody({
  query,
}: {
  query: UseQueryResult<UsageReport>;
}) {
  if (query.isPending) return <Loading what="the usage report" />;
  if (query.isError) {
    const { error } = query;
    return error instanceof ApiError && error.status === 403 ? (
      <RefusalState error={error} />
    ) : (
      <ErrorState
        error={error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  }
  const report = query.data;
  if (!hasReads(report))
    return (
      <EmptyState title="No reads counted yet">
        Usage is counted from the audit log once an hour. Open a metric or ask
        an agent a question, then check back here.
      </EmptyState>
    );
  return <UsageReportView report={report} />;
}

export default function UsageReportPage() {
  const { range } = getRouteApi(
    "/shell/notree/administration/admin/usage",
  ).useSearch();
  const report = useQuery(usageReportQuery(range));
  return (
    <div className="block-stack flex flex-col">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="page-title">Usage</h1>
          <p className="page-note">
            Who reads Metrics Book, through which door, and what they could not
            find. Counts only: no one is named. A page opened in the app counts
            once a visit. Up to version 0.5.11 a visit counted about twice, and
            pages the server read on its own to keep them fast counted too.
            Those counts are kept, so reads fall from the upgrade. Server load
            is on{" "}
            <Link className="link" to="/admin/ops">
              Operations
            </Link>
            .
          </p>
        </div>
        <nav aria-label="Range" className="mb-segmented">
          {USAGE_REPORT_RANGES.map((value) => (
            <Link
              key={value}
              to="/admin/usage"
              search={{ range: value }}
              aria-current={range === value ? "page" : undefined}
            >
              {RANGE_LABELS[value]}
            </Link>
          ))}
        </nav>
      </header>
      <UsageReportBody query={report} />
    </div>
  );
}
