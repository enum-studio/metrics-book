import {
  changeText,
  dateTimeFormat,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  waterfallChange,
  waterfallDifference,
  waterfallPlot,
  type WaterfallRanges,
  type WaterfallRow,
  type WaterfallSpec,
} from "@metrics-book/charts/waterfall";
import { useContext, useId, useState, type ReactNode } from "react";
import { WaterfallChart } from "../../../charts/waterfall";
import type { Range } from "../../filters";
import { useBlockView } from "../../block-choices";
import { PreviewIdentity } from "../../preview-context";
import "./waterfall.css";

const balance = (row: WaterfallRow) =>
  row.kind === "opening" || row.kind === "closing";
const direction = (value: number, better: WaterfallRow["better"]) => {
  if (!value || better === "neither") return undefined;
  return (better === "up" ? value > 0 : value < 0) ? "better" : "worse";
};

const date = (
  iso: string,
  locale: string,
  options: Intl.DateTimeFormatOptions,
) =>
  dateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(
    new Date(`${iso}T00:00:00Z`),
  );
const shortDate = (value: string, locale: string) =>
  date(value, locale, { day: "numeric", month: "short" });

function period({ start, end }: Range, locale: string) {
  if (start.endsWith("-01")) {
    if (start.endsWith("-01-01") && end === `${start.slice(0, 4)}-12-31`)
      return start.slice(0, 4);
    const last = new Date(`${start}T00:00:00Z`);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    if (last.toISOString().slice(0, 10) === end)
      return date(start, locale, { month: "short", year: "numeric" });
  }
  return dateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).formatRange(new Date(`${start}T00:00:00Z`), new Date(`${end}T00:00:00Z`));
}

export function WaterfallFigure({
  rows,
  ranges,
  label,
  openingDate,
  scale,
  formats,
  brand,
  tools,
}: {
  rows: WaterfallRow[];
  ranges: WaterfallRanges;
  label: string;
  openingDate: string;
  scale: WaterfallSpec["scale"];
  formats: (string | null)[];
  brand: NumberBrand;
  /** What stands at the end of the caption. */
  tools?: ReactNode;
}) {
  const id = useId();
  const interactive = useContext(PreviewIdentity) === undefined;
  const [asked, setScale] = useBlockView("waterfall", "scale");
  const selected = asked === "zoomed" || asked === "zero" ? asked : scale;
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const active = hover ?? focus;
  const focusRow = (index: number | null) => {
    if (index !== null) setHover(null);
    setFocus(index);
  };
  const opening = rows[0];
  const closing = rows.at(-1);
  if (!opening || !closing) return null;
  const zoomed = waterfallPlot(rows, "zoomed");
  const domain = selected === "zoomed" ? zoomed : waterfallPlot(rows, "zero");
  const from = shortDate(openingDate, brand.locale);
  const to = shortDate(ranges.range.end, brand.locale);
  const prior = ranges.comparison && period(ranges.comparison, brand.locale);
  const net =
    closing.current !== null && opening.current !== null
      ? waterfallDifference(closing.current, opening.current)
      : null;
  const closingChange = waterfallChange(closing.current, closing.comparison);
  const netFormat = formats.at(-1) ?? null;
  const amount = (value: WaterfallRow["current"], index: number) => {
    if (value === null) return rows[index]?.withheld ? "Not available" : "—";
    return formatValue(value, formats[index] ?? null, {
      ...brand,
      signDisplay:
        rows[index]?.kind === "opening" || rows[index]?.kind === "closing"
          ? "auto"
          : "exceptZero",
    });
  };
  return (
    <div className="mb-waterfall">
      <figure className="mb-card" aria-labelledby={id}>
        <figcaption className="mb-waterfall-caption">
          <div>
            <h3 id={id}>
              {closing.current === null
                ? label
                : `${amount(closing.current, rows.length - 1)} ${label} on ${to}`}
            </h3>
            <div className="mb-waterfall-facts">
              {net !== null && (
                <span>
                  <strong data-tone={direction(Number(net), closing.better)}>
                    {formatValue(net, netFormat, {
                      ...brand,
                      signDisplay: "exceptZero",
                    })}
                  </strong>{" "}
                  since {from}
                </span>
              )}
              {prior &&
                closingChange !== null &&
                closing.current !== null &&
                closing.comparison !== null && (
                  <span>
                    <strong
                      data-tone={direction(
                        Number(
                          waterfallDifference(
                            closing.current,
                            closing.comparison,
                          ),
                        ),
                        closing.better,
                      )}
                    >
                      {changeText(closingChange, brand)}
                    </strong>{" "}
                    vs {prior}
                  </span>
                )}
            </div>
          </div>
          <div data-tools className="flex items-center gap-2">
            {interactive && zoomed && zoomed.baseline !== 0 && (
              <div
                className="mb-segmented"
                role="group"
                aria-label="Chart scale"
              >
                {(["zoomed", "zero"] as const).map((mode) => (
                  <button
                    type="button"
                    key={mode}
                    aria-pressed={selected === mode}
                    onClick={() => {
                      setScale(mode);
                    }}
                  >
                    {mode === "zoomed" ? "Zoomed" : "From zero"}
                  </button>
                ))}
              </div>
            )}
            {tools}
          </div>
        </figcaption>
        <div className="mb-waterfall-layout">
          {domain && (
            <WaterfallChart
              domain={domain}
              baseline={formatValue(domain.baseline, netFormat, brand)}
              active={active}
              hover={setHover}
              focus={focusRow}
              bars={rows.map((row, index) => ({
                label:
                  row.kind === "opening"
                    ? from
                    : row.kind === "closing"
                      ? to
                      : row.label,
                amount: amount(row.current, index),
                total: balance(row),
                tone:
                  row.kind === "step" && row.current !== null
                    ? direction(Number(row.current), row.better)
                    : undefined,
              }))}
            />
          )}
          <table aria-label={label}>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Movement</span>
                </th>
                <th scope="col">{period(ranges.range, brand.locale)}</th>
                {prior && (
                  <>
                    <th scope="col">{prior}</th>
                    <th scope="col">Change</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const change = waterfallChange(row.current, row.comparison);
                const tone =
                  row.current !== null &&
                  row.comparison !== null &&
                  change !== null
                    ? direction(
                        Number(
                          waterfallDifference(row.current, row.comparison),
                        ),
                        row.better,
                      )
                    : undefined;
                return (
                  <tr
                    key={index}
                    data-total={balance(row) || undefined}
                    data-active={index === active || undefined}
                    tabIndex={domain ? 0 : undefined}
                    onMouseEnter={() => {
                      setHover(index);
                    }}
                    onMouseLeave={() => {
                      setHover(null);
                    }}
                    onFocus={() => {
                      focusRow(index);
                    }}
                    onBlur={() => {
                      setFocus(null);
                    }}
                  >
                    <th scope="row">{row.label}</th>
                    <td data-mb-sealed={row.withheld ? "" : undefined}>
                      {amount(row.current, index)}
                    </td>
                    {prior && (
                      <>
                        <td data-mb-sealed={row.withheld ? "" : undefined}>
                          {amount(row.comparison, index)}
                        </td>
                        <td data-tone={tone}>
                          {change === null ? "—" : changeText(change, brand)}
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </figure>
    </div>
  );
}
