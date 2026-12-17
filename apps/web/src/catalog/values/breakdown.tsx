import { type NumberBrand, formatValue } from "@metrics-book/charts";
import { DataRow, DataTable } from "../../shell/data-table";
import { Explained, type Meaning } from "../../shell/explained";
import { sentence } from "../../shell/text";
import { RowsNumber } from "../../rows/number";
import type { RowsTarget } from "../../rows/open";
import type { Values } from "./queries";

export const comparisonLabel = (compare: Values["compare"]) =>
  compare === "previous_period" ? "Previous period" : "Last year";
/** A period such as `90d` or `12m` as the date range control names it. */
export const periodLabel = (period: string) =>
  `Last ${period.slice(0, -1)} ${period.endsWith("m") ? "months" : "days"}`;
export const percent = (value: number | null, brand: NumberBrand) =>
  value === null
    ? "-"
    : `${value > 0 ? "+" : ""}${formatValue(value, "0.0%", brand)}`;
export function Breakdown({
  brand,
  breakdown,
  meaning,
  headline,
  compare,
  format,
  share,
  member,
  select,
  memberName,
  rowsOf = () => null,
}: {
  brand: NumberBrand;
  breakdown: NonNullable<Values["breakdown"]>;
  /** What the field the metric is split by is. */
  meaning?: Meaning;
  headline: Values["headline"];
  compare: Values["compare"];
  format: string | null;
  share: boolean;
  member: string | undefined;
  select: (member: string | undefined) => void;
  /** A member as a person reads it. */
  memberName: (member: string) => string;
  /** A member's value, or the total's, as a number that opens its rows. */
  rowsOf?: (member: string | undefined) => RowsTarget | null;
}) {
  const { rows, members } = breakdown;
  const number = (label: string) => ({
    label,
    className: "values-number look-numbers tabular-nums",
  });
  return (
    <DataTable
      label={`By ${sentence(breakdown.field)}`}
      head={[
        {
          label: sentence(breakdown.field),
          heading: (
            <Explained alone meaning={meaning}>
              {sentence(breakdown.field)}
            </Explained>
          ),
        },
        number("Value"),
        ...(share ? [number("Share")] : []),
        ...(compare === "none"
          ? []
          : [number(comparisonLabel(compare)), number("Change")]),
      ]}
    >
      {[
        ...rows,
        {
          member: "Total",
          ...headline,
          share:
            rows.length === 0 ||
            headline.value === null ||
            Number(headline.value) === 0
              ? null
              : 1,
        },
      ].map((row, index) => {
        const all = index === rows.length;
        const colour = members.indexOf(row.member);
        return (
          <DataRow
            key={all ? "Total" : row.member}
            onSelect={() => {
              select(all ? undefined : row.member);
            }}
            cells={[
              <button
                key="member"
                type="button"
                className="values-member"
                aria-pressed={
                  all ? member === undefined : member === row.member
                }
              >
                {!all && (
                  <span
                    aria-hidden="true"
                    className={`values-dot member-${colour >= 0 && colour < 8 ? String(colour + 1) : "other"}`}
                  />
                )}
                {all ? row.member : memberName(row.member)}
              </button>,
              row.value === null ? (
                formatValue(row.value, format, brand)
              ) : (
                <RowsNumber
                  key="value"
                  target={rowsOf(all ? undefined : row.member)}
                >
                  {formatValue(row.value, format, brand)}
                </RowsNumber>
              ),
              ...(share
                ? [
                    row.share === null
                      ? "-"
                      : formatValue(row.share, "0.0%", brand),
                  ]
                : []),
              ...(compare === "none"
                ? []
                : [
                    formatValue(row.comparison, format, brand),
                    row.value === null && row.comparison !== null
                      ? "No current value"
                      : percent(row.change, brand),
                  ]),
            ]}
          />
        );
      })}
    </DataTable>
  );
}
