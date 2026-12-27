import { formatValue, type NumberBrand } from "@metrics-book/charts";
import { RowsNumber } from "../../rows/number";
import type { RowsTarget } from "../../rows/open";
import { comparisonLabel, percent } from "./breakdown";
import type { Values } from "./queries";

/** A metric's number over a period, with its change on the comparison. */
export function Headline({
  headline,
  brand,
  format,
  compare = "last_year",
  rows = null,
}: {
  headline: Values["headline"];
  brand: NumberBrand;
  format: string | null;
  compare?: Values["compare"];
  /** The number as one that opens its rows. */
  rows?: RowsTarget | null;
}) {
  const { change, verdict } = headline;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <strong
        data-headline-value
        className="look-numbers text-[2rem] leading-none font-semibold tracking-tight tabular-nums sm:text-[2.5rem]"
      >
        <RowsNumber target={headline.value === null ? null : rows}>
          {formatValue(headline.value, format, brand)}
        </RowsNumber>
      </strong>
      {compare !== "none" && (
        <span
          className={`inline-flex items-center rounded-full px-2 text-meta leading-6 font-medium tabular-nums ${
            verdict === "worse"
              ? "bg-worse-soft text-worse"
              : verdict === "better"
                ? "bg-better-soft text-better"
                : "bg-sunken text-ink"
          }`}
        >
          {change !== null && verdict !== "flat"
            ? `${change > 0 ? "↑" : "↓"} `
            : ""}
          {verdict === "flat" && change !== null
            ? formatValue(change, "0.0%", brand)
            : headline.value === null && headline.comparison !== null
              ? "No current value"
              : change === null
                ? "No comparison value"
                : percent(change, brand)}
          {verdict ? ` ${verdict}` : ""}
        </span>
      )}
      {compare !== "none" &&
        headline.value === null &&
        headline.comparison !== null && (
          <span>{`${comparisonLabel(compare)}: ${formatValue(headline.comparison, format, brand)}`}</span>
        )}
    </div>
  );
}
