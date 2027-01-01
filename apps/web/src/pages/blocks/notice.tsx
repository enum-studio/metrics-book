import { formatValue } from "@metrics-book/charts";
import { partNames } from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { brandQuery } from "../../shell/brand";
import { NothingDrawn } from "../../shell/states";
import { readable } from "../../shell/text";
import type { MetricRef } from "../data";
import { partSource, useBlockRead, type PartSource } from "../page-read";
import {
  usePageMetricRead,
  usePageViewer,
  usePageViewerFailure,
  type PageMetricRead,
} from "../viewer";
import { useCsvLines } from "./block-csv";
import { noticeQuery } from "./data";
import { BlockFailure } from "./state";
import { metricRef, type BlockProps } from "./types";
import { BlockSkeleton } from "./skeleton";

export const noticeData = (
  metric: MetricRef,
  props: Pick<BlockProps, "filters" | "parameter">,
  descriptor?: PageMetricRead,
  source?: PartSource,
) => noticeQuery(metric, props.filters, props.parameter, descriptor, source);

function Sentence({
  metric,
  text,
  filters,
  parameter,
}: Pick<BlockProps, "filters" | "parameter"> & {
  metric: MetricRef;
  text: string;
}) {
  const { data: brand, error: brandError } = useQuery(brandQuery);
  const viewer = usePageViewer(true);
  const viewerFailure = usePageViewerFailure();
  const descriptor = usePageMetricRead(viewer, metric);
  const read = useBlockRead();
  const query = noticeData(
    metric,
    { filters, parameter },
    descriptor ?? undefined,
    partSource(read ?? undefined, partNames.notice),
  );
  const notice = useQuery(
    descriptor === null || read === null ? { ...query, enabled: false } : query,
  );
  const value = notice.data?.value;
  useCsvLines(
    ["metric", "value"],
    value === undefined || value === null || value === 0
      ? null
      : [[metric.heading ?? readable(metric.metric), value]],
  );
  if (notice.error !== null) return <BlockFailure error={notice.error} />;
  if (brandError !== null) return <BlockFailure error={brandError} />;
  if (viewer === null && viewerFailure !== null)
    return <BlockFailure error={viewerFailure} />;
  const { data } = notice;
  if (data === undefined || brand === undefined)
    return <BlockSkeleton what="the notice" shape="prose" rows={1} />;
  if (data.value === null || data.value === 0) return <NothingDrawn />;
  return (
    <p data-notice className="mb-notice">
      {text.replaceAll("{value}", formatValue(data.value, data.format, brand))}
    </p>
  );
}

/** One sentence with the metric's value in it; nothing at all when the value is zero or empty. */
export default function Notice({ inputs, filters, parameter }: BlockProps) {
  const metric = metricRef(inputs.metric);
  if (metric === undefined || typeof inputs.text !== "string")
    return <NothingDrawn />;
  return (
    <Sentence
      metric={metric}
      text={inputs.text}
      filters={filters}
      parameter={parameter}
    />
  );
}
