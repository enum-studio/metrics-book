import { KindLink } from "../../../shell/ui";
import { formatValue, type NumberBrand } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { paths } from "../../../api/schema";
import { brandQuery } from "../../../shell/brand";
import { periodLabel } from "../../../shell/dates";
import { NothingDrawn } from "../../../shell/states";
import { readable, sentence } from "../../../shell/text";
import { useCsvLines } from "../block-csv";
import { BlockEmpty, BlockFailure } from "../state";
import { useBlockRead } from "../../page-read";
import { usePageViewer, type SignedInPageViewer } from "../../viewer";
import type { BlockProps } from "../types";
import { alertsQuery as alertsData } from "./data";
import { usePageNameOf } from "../../value-names";
import { BlockSkeleton } from "../skeleton";
export { alertsData };

type Alert =
  paths["/api/v1/alerts"]["get"]["responses"][200]["content"]["application/json"]["alerts"][number];
type Entry = Alert & { group: Alert["groups"][number] };
const SEVERITIES = ["critical", "warning", "info"] as const;

function condition({ when, format, expected }: Alert, brand: NumberBrand) {
  const bound = (value: number) =>
    formatValue(value, format, {
      ...brand,
      ...(Number.isInteger(value) ? { minimumFractionDigits: 0 } : {}),
      maximumFractionDigits: 20,
    });
  if ("above" in when)
    return `above ${bound(when.above)}${when.at_most === undefined ? "" : ` and at most ${bound(when.at_most)}`}`;
  if ("below" in when)
    return `below ${bound(when.below)}${when.at_least === undefined ? "" : ` and at least ${bound(when.at_least)}`}`;
  if ("outside" in when)
    return expected
      ? `outside expected range (${expected.min} to ${expected.max})`
      : "outside expected range";
  const direction = when.change.startsWith("+")
    ? "rises"
    : when.change.startsWith("-")
      ? "falls"
      : "changes";
  return `${direction} ${when.change.slice(1)}${direction === "changes" ? " either way" : ""} vs ${when.against === "prior_period" ? "prior period" : "prior year"}`;
}

function AlertItem({
  alert,
  brand,
  compact = false,
}: {
  alert: Entry;
  brand: NumberBrand;
  compact?: boolean;
}) {
  const { rule, metric, period, group, format } = alert;
  const nameOf = usePageNameOf();
  return (
    <li
      data-alert-rule={rule}
      className={
        compact
          ? "py-1 text-meta text-ink-secondary"
          : "rounded border border-border bg-surface p-3 text-ink"
      }
    >
      <KindLink
        kind="metric"
        values={{ dataset: metric.dataset, name: metric.metric }}
        className="underline"
        render={(content) => (
          <Link
            to="/catalog/metrics/$dataset/$metric"
            params={{ dataset: metric.dataset, metric: metric.metric }}
            title={metric.metric}
            // The card's title stands alone, so a phone gives it a 44 px row; a
            // compact line's link sits in its sentence.
            className={
              compact
                ? "underline"
                : "underline pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:items-center"
            }
          >
            {content}
          </Link>
        )}
      >
        {readable(metric.metric)}
      </KindLink>
      {Object.entries(group.by).map(([dimension, value]) => (
        <span key={dimension} className="ml-2" title={dimension}>
          {readable(dimension)}:{" "}
          {value === null ? "(blank)" : nameOf(String(value), dimension)}
        </span>
      ))}
      {compact ? (
        <span> · {periodLabel(period)}</span>
      ) : (
        <p data-alert-summary>
          {group.value !== null && (
            <>
              <span className="look-numbers tabular-nums" data-alert-value>
                {formatValue(group.value, format, brand)}
              </span>
              {group.change === null
                ? ""
                : ` (${group.change > 0 ? "+" : ""}${formatValue(group.change, "0.00%", brand)})`}
              {", "}
            </>
          )}
          <span className="text-meta text-ink-secondary">
            {condition(alert, brand)} · {periodLabel(period)}
          </span>
        </p>
      )}
    </li>
  );
}

function Evaluated({
  rules,
  viewer,
}: {
  rules: string[];
  viewer: SignedInPageViewer;
}) {
  // Inside a page read, the read answers the block's rules; it waits for the
  // read to start rather than asking on its own. A preview or export render
  // asks GET /api/v1/alerts itself, so the renderer checks each rule and its
  // datasets against what the render declared; its read leaves alerts out.
  const inRead = useBlockRead();
  const read = viewer.startsWith("preview:") ? undefined : inRead;
  const query = alertsData(rules, viewer, read ?? undefined);
  const { data, error } = useQuery(
    read === null ? { ...query, enabled: false } : query,
  );
  const { data: brand, error: brandError } = useQuery(brandQuery);
  // The file keeps the stored value, as a table's does.
  useCsvLines(
    [
      "severity",
      "metric",
      "breakdown",
      "value",
      "change",
      "condition",
      "period",
    ],
    data === undefined || brand === undefined
      ? null
      : data.alerts.flatMap((alert) =>
          alert.groups
            .filter((group) => group.triggered || group.value === null)
            .map((group) => [
              group.triggered ? alert.severity : "no value",
              readable(alert.metric.metric),
              Object.entries(group.by)
                .map(
                  ([dimension, value]) =>
                    `${readable(dimension)}: ${value === null ? "(blank)" : String(value)}`,
                )
                .join("; "),
              group.value,
              group.change,
              condition(alert, brand),
              periodLabel(alert.period),
            ]),
        ),
  );
  if (error !== null) return <BlockFailure error={error} />;
  if (brandError !== null) return <BlockFailure error={brandError} />;
  if (data === undefined || brand === undefined)
    return <BlockSkeleton what="the alerts" shape="list" />;
  const groups = data.alerts.flatMap((alert) =>
    alert.groups.map((group) => ({ ...alert, group })),
  );
  const triggered = groups.filter(({ group }) => group.triggered);
  const missing = groups.filter(
    ({ group }) => group.value === null && !group.triggered,
  );
  if (triggered.length === 0 && missing.length === 0)
    return <BlockEmpty>No metric needs attention right now.</BlockEmpty>;
  const items = (entries: Entry[], compact = false) =>
    entries.map((alert) => (
      <AlertItem
        key={`${alert.rule}:${JSON.stringify(alert.group.by)}`}
        alert={alert}
        brand={brand}
        compact={compact}
      />
    ));
  return (
    <div className="flex flex-col gap-4">
      {SEVERITIES.map((severity) => {
        const alerts = triggered.filter((alert) => alert.severity === severity);
        if (alerts.length === 0) return null;
        return (
          <section key={severity} data-alert-severity={severity}>
            <h3 className="text-section text-ink">
              {severity === "info" ? "For information" : sentence(severity)}
            </h3>
            <ul className="flex flex-col gap-2">{items(alerts)}</ul>
          </section>
        );
      })}
      {missing.length > 0 && (
        <section data-alert-missing className="text-ink-secondary">
          <h3 className="text-section">
            Alert rules with no value this period
          </h3>
          <ul className="flex flex-col gap-2">{items(missing, true)}</ul>
        </section>
      )}
    </div>
  );
}

export default function Alerts({ inputs }: BlockProps) {
  const viewer = usePageViewer(true);
  const rules =
    typeof inputs.rules === "string"
      ? [inputs.rules]
      : Array.isArray(inputs.rules)
        ? inputs.rules.filter(
            (value: unknown): value is string => typeof value === "string",
          )
        : [];
  if (rules.length === 0)
    return (
      <section role="alert" className="text-ink-secondary">
        Declare at least one alert rule in this block.
      </section>
    );
  if (viewer === null || viewer === "anonymous") return <NothingDrawn />;
  if (viewer === undefined)
    return <BlockSkeleton what="the alerts" shape="list" />;
  return <Evaluated rules={rules} viewer={viewer} />;
}
