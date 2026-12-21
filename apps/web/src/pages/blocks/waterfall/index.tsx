import { waterfallOf, waterfallRanges } from "@metrics-book/charts/waterfall";
import { useContext } from "react";
import { PageDefinition } from "../../definition-context";
import { useQuery } from "@tanstack/react-query";
import { brandQuery } from "../../../shell/brand";
import { waterfallCsv } from "../csv";
import { DownloadText, useCsvOffered } from "../download-csv";
import { Loading } from "../../../shell/states";
import { useBlockRead } from "../../page-read";
import {
  usePageMetricDescriptors,
  usePageViewer,
  usePageViewerFailure,
} from "../../viewer";
import { BlockEmpty, BlockFailure } from "../state";
import type { BlockProps } from "../types";
import { waterfallQuery } from "./data";
import { WaterfallFigure } from "./figure";

export default function Waterfall({ inputs, filters }: BlockProps) {
  const spec = waterfallOf(inputs);
  const referenceDate = useContext(PageDefinition)?.reference_date;
  const ranges = spec && waterfallRanges(spec, filters, referenceDate);
  const viewer = usePageViewer(true);
  const identityError = usePageViewerFailure();
  const descriptors = usePageMetricDescriptors(viewer);
  const source = useBlockRead();
  const brand = useQuery(brandQuery);
  const answer = useQuery(
    waterfallQuery(spec, ranges, source ?? undefined, descriptors, viewer),
  );
  const offersCsv = useCsvOffered(inputs);
  const error = answer.error ?? brand.error ?? identityError;
  if (error) return <BlockFailure error={error} />;
  if (!spec)
    return (
      <BlockFailure
        error={
          new Error(
            "The waterfall needs a balance and dated movements. Run mb check.",
          )
        }
      />
    );
  if (!ranges)
    return <BlockEmpty filtered>No completed days in this period.</BlockEmpty>;
  if (source === undefined)
    return (
      <BlockFailure
        error={new Error("The waterfall needs the page’s data read.")}
      />
    );
  if (!brand.data || !answer.data) return <Loading what="the waterfall" />;
  const { rows, label, openingDate } = answer.data;
  return (
    <WaterfallFigure
      key={spec.scale}
      {...answer.data}
      scale={spec.scale}
      ranges={ranges}
      brand={brand.data}
      tools={
        <DownloadText
          name={`${label}.csv`}
          text={
            offersCsv
              ? () =>
                  waterfallCsv(
                    rows,
                    { openingDate, closingDate: ranges.range.end },
                    ranges.comparison !== null,
                  )
              : undefined
          }
        />
      }
    />
  );
}
