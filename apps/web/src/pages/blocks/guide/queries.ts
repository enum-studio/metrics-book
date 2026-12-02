import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { pageRead, type MetricRef } from "../../data";
import type { guideRanges } from "../../filters";

type GuideRanges = ReturnType<typeof guideRanges>;

const query = ({ range, comparison }: GuideRanges) => ({
  from: range.start,
  to: range.end,
  compare_from: comparison.start,
  compare_to: comparison.end,
});

/** The sum edges of a metric as a waterfall over the guide period. */
export const bridgeQuery = (ref: MetricRef, ranges: GuideRanges) =>
  queryOptions({
    queryKey: ["guide", "bridge", ref, ranges],
    retry: false,
    queryFn: ({ client, signal }) =>
      pageRead(client, signal, () =>
        read(
          api.GET("/api/v1/metrics/{dataset}/{metric}/bridge", {
            params: { path: ref, query: query(ranges) },
            signal,
          }),
        ),
      ),
  });

/** The product edge of a metric: what moved it over the guide period, in the api's words. */
export const driversQuery = (ref: MetricRef, ranges: GuideRanges) =>
  queryOptions({
    queryKey: ["guide", "drivers", ref, ranges],
    retry: false,
    queryFn: ({ client, signal }) =>
      pageRead(client, signal, () =>
        read(
          api.GET("/api/v1/metrics/{dataset}/{metric}/drivers", {
            params: { path: ref, query: query(ranges) },
            signal,
          }),
        ),
      ),
  });
