import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { echarts } from "../../charts/echarts";
import { useChartTheme } from "../../charts/theme";
import { CsvLink } from "../../shell/csv-button";
import { USAGE_MEASURES, USAGE_RANGES } from "../../url-state";
import { bytes, dateTime } from "./format";
import {
  CONTAINERS,
  containerLoad,
  diskUse,
  headline,
  queryPeriod,
  usageCsv,
  usageOptions,
  type Graph,
  type Usage,
} from "./usage";
import "./ops.css";

const MEASURE_LABELS = {
  cpu: "CPU",
  memory: "Memory",
  disk: "Disk",
  queries: "Queries",
} as const satisfies Record<Graph, string>;

const RANGE_LABELS = {
  "24h": "24 h",
  "7d": "7 days",
  "31d": "31 days",
} as const satisfies Record<Usage["range"], string>;

const percent = (value: number) =>
  `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 }).format(value)}%`;

/** The measure and range switches; the URL holds both. */
function Switches({ graph, range }: { graph: Graph; range: Usage["range"] }) {
  return (
    <div className="ops-switches">
      <nav aria-label="Measure" className="mb-segmented">
        {USAGE_MEASURES.map((value) => (
          <Link
            key={value}
            to="/admin/ops"
            search={{ range, measure: value === "cpu" ? undefined : value }}
            aria-current={graph === value ? "page" : undefined}
            activeOptions={{ includeSearch: true, explicitUndefined: true }}
            activeProps={{}}
            replace
            resetScroll={false}
          >
            {MEASURE_LABELS[value]}
          </Link>
        ))}
      </nav>
      <nav aria-label="Range" className="mb-segmented">
        {USAGE_RANGES.map((value) => (
          <Link
            key={value}
            to="/admin/ops"
            search={{
              range: value,
              measure: graph === "cpu" ? undefined : graph,
            }}
            aria-current={range === value ? "page" : undefined}
            activeOptions={{ includeSearch: true, explicitUndefined: true }}
            activeProps={{}}
            replace
            resetScroll={false}
          >
            {RANGE_LABELS[value]}
          </Link>
        ))}
      </nav>
    </div>
  );
}

/** What uses the disk: the measured items and Other, summing to the latest reading. */
function DiskUse({ usage }: { usage: Usage }) {
  const use = diskUse(usage.disk);
  if (use === null) return null;
  const share = (value: number) =>
    use.used > 0 ? percent((value / use.used) * 100) : "-";
  return (
    <>
      <table className="ops-containers" aria-label="What uses the disk">
        <thead>
          <tr>
            <th scope="col">On the disk</th>
            <th scope="col">Size</th>
            <th scope="col">Share</th>
          </tr>
        </thead>
        <tbody>
          {use.rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">{row.name}</th>
              <td>
                <span>{bytes(row.bytes)}</span>
              </td>
              <td>
                <span>{share(row.bytes)}</span>
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Used</th>
            <td>
              <span>{bytes(use.used)}</span>
            </td>
            <td>
              <span>100%</span>
            </td>
          </tr>
        </tfoot>
      </table>
      <p className="text-meta text-ink-muted">
        {use.observed === null
          ? "From the latest disk report."
          : `From the disk report of ${dateTime(use.observed)}.`}{" "}
        Other is everything the report does not measure. Run{" "}
        <code>mb ops disk</code> for a new report.
      </p>
    </>
  );
}

/** Under the chart: each container's now and peak, or what the queries are. */
function Below({ usage, graph }: { usage: Usage; graph: Graph }) {
  if (graph === "queries")
    return (
      <p className="text-meta text-ink-secondary">
        Queries through anfra from people, agents, reports and syncs, counted
        per UTC {queryPeriod(usage)} with their p95. Each one was decided by
        Cerbos and is in the audit log.
      </p>
    );
  if (graph === "disk") return <DiskUse usage={usage} />;
  const rows = containerLoad(usage, graph);
  if (rows.length === 0) return null;
  const value = (reading: number) =>
    graph === "cpu" ? (
      <span>{percent(reading)}</span>
    ) : (
      <>
        <span>{bytes(reading)}</span>{" "}
        <span className="text-ink-muted">
          ({percent((reading / usage.memory_total_bytes) * 100)})
        </span>
      </>
    );
  return (
    <table
      className="ops-containers"
      aria-label={`${MEASURE_LABELS[graph]} by container`}
    >
      <thead>
        <tr>
          <th scope="col">Container</th>
          <th scope="col">Now</th>
          <th scope="col">Peak</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name}>
            <th scope="row">
              <span
                aria-hidden="true"
                className={`ops-container-dot ops-container-${String(CONTAINERS.indexOf(row.name))}`}
              />
              <code>{row.name}</code>
            </th>
            <td>{value(row.now)}</td>
            <td>{value(row.peak)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Server load as one chart: CPU, memory, disk or queries over 24 hours, 7
 * days or 31 days. A line above it gives now and the peak; pipeline runs
 * shade CPU and memory; disk draws its size dashed.
 */
export function LoadChart({ usage, graph }: { usage: Usage; graph: Graph }) {
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  const [csv, setCsv] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(
      new Blob([usageCsv(usage, graph)], { type: "text/csv;charset=utf-8" }),
    );
    setCsv(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [usage, graph]);
  useEffect(() => {
    if (!target.current) return;
    const chart = echarts.init(target.current, theme.echarts, {
      renderer: "svg",
    });
    const draw = () => {
      chart.resize();
      chart.setOption(
        usageOptions(usage, theme, graph, target.current?.clientWidth ?? 375),
        true,
      );
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(target.current);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [usage, graph, theme]);
  const title = MEASURE_LABELS[graph];
  const line = headline(usage, graph);
  return (
    <section className="panel ops-load min-w-0" aria-label="Server load">
      <div className="ops-load-head">
        <h2 className="section-title">Server load</h2>
        <Switches graph={graph} range={usage.range} />
      </div>
      <p className="ops-headline" data-ops-headline>
        {line ?? "No readings in this range."}
      </p>
      <div
        ref={target}
        role="img"
        aria-label={`${title} over the last ${RANGE_LABELS[usage.range]}. ${line ?? ""} Download the CSV for the numbers.`}
        className={
          graph === "queries" ? "h-96 min-w-0" : "h-64 min-w-0 sm:h-80"
        }
      />
      <div className="ops-load-foot">
        {(graph === "cpu" || graph === "memory") && (
          <p className="text-meta text-ink-muted">
            <span className="ops-band-key" aria-hidden="true" />
            Shaded: pipeline runs. Times are UTC.
          </p>
        )}
        {graph === "disk" && (
          <p className="text-meta text-ink-muted">
            Dashed: the disk's size, {bytes(usage.disk.size_bytes)}. Times are
            UTC.
          </p>
        )}
        {graph === "queries" && (
          <p className="text-meta text-ink-muted">
            {usage.budget_p95_ms === null
              ? "No query p95 budget configured."
              : "Dashed: the strictest dataset p95 budget in perf/budgets.yml."}
          </p>
        )}
        {csv !== undefined && (
          <CsvLink
            href={csv}
            name={`${graph}-${usage.range}.csv`}
            about={`Download ${title} CSV`}
          />
        )}
      </div>
      <Below usage={usage} graph={graph} />
    </section>
  );
}
