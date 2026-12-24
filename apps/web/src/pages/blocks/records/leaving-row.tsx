/*
 * What an action with `from_row` sends of its row (D6 of
 * docs/specs/2026-12-23-apps-and-their-contracts.md). The api reads the values, the
 * person confirms them, and the press carries their digest: this only shows them.
 */
import {
  DEFAULT_NUMBER_BRAND,
  formatValue,
  isDecimal,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode, Ref } from "react";
import type { LeavingRow } from "../../../api/client";
import { spelled } from "../../../reports/unseen";
import { brandQuery } from "../../../shell/brand";
import { calendarDate, utcDateTime } from "../../../shell/dates";
import { loadTime } from "../../freshness";
import { NoValue } from "../no-value";
import { type ResultRow, written } from "../table/action-answer";
import { ResultRows } from "../table/action-send";
import { ALSO_SENT, inWords } from "./leaving-words";

/** A decimal by its digits: no figure of it is rounded, as the service gets it. */
export function exact(value: string) {
  const [, sign = "", whole = "", fraction = ""] =
    /^([+-]?)(\d+)(?:\.(\d*))?$/u.exec(value) ?? [];
  if (whole === "") return value;
  const decimals = fraction.replace(/0+$/u, "");
  return `${sign}${whole.replace(/\B(?=(?:\d{3})+$)/gu, ",")}${decimals === "" ? "" : `.${decimals}`}`;
}

/** The digits that say how much it is: no zero at either end counts. */
const digits = (text: string) =>
  text.replace(/\D/gu, "").replace(/^0+|0+$/gu, "");

/**
 * A number as its column's format writes it, which is how the tables do. One that the
 * format would round, or write as words, stands by its digits: all of it is sent.
 */
export function inFormat(value: string, format: string, brand: NumberBrand) {
  const said = formatValue(value, format, brand);
  const whole =
    /\d/u.test(said) &&
    digits(said) === digits(value) &&
    (!value.startsWith("-") || /[-\u2212(]/u.test(said));
  return whole ? said : exact(value);
}

function Formatted({ value, format }: { value: string; format: string }) {
  const brand = useQuery(brandQuery).data ?? DEFAULT_NUMBER_BRAND;
  return inFormat(value, format, brand);
}

/** Text somebody else wrote, standing by itself so it cannot turn what is around it. */
export const Said = ({ text }: { text: string }) => (
  // Lines of text read from the left, also where single values stand right.
  <bdi className={text.includes("\n") ? "block text-left" : undefined}>
    {text}
  </bdi>
);

type Column = LeavingRow["columns"][number];

/** One value of a row, as the service gets it. */
export function shown({ value, type, format }: Column): ReactNode {
  if (value === null) return <NoValue />;
  // The service gets an empty text here, and nothing for the dash above.
  if (value === "") return "(empty)";
  if (typeof value === "boolean") return written(value, "bool");
  if (type === "number" && isDecimal(value))
    return format === undefined ? (
      exact(value)
    ) : (
      <Formatted value={value} format={format} />
    );
  if (type === "date" && /^\d{4}-\d{2}-\d{2}$/u.test(value))
    return calendarDate(value);
  // Written to the minute; what leaves is under the pointer.
  if (type === "datetime")
    return <span title={value}>{written(value, "timestamp")}</span>;
  // Marks that draw nothing or turn the text around are written out.
  return <Said text={spelled(value, true)} />;
}

/** What a value was when the person saw it, and what it is now. */
function changed(was: Column, now: Column): ReactNode {
  // Two moments in one minute would read as the same.
  const seconds =
    now.type === "datetime" &&
    typeof was.value === "string" &&
    typeof now.value === "string" &&
    written(was.value, "timestamp") === written(now.value, "timestamp");
  // One word for a side with nothing, as for a filled field. Where nothing became
  // an empty text, or the other way, the text keeps its own word: they differ there.
  const end = (column: Column, other: Column) =>
    column.value === null || (column.value === "" && other.value !== null) ? (
      "empty"
    ) : seconds ? (
      <Said text={spelled(String(column.value))} />
    ) : (
      shown(column)
    );
  return (
    <>
      {end(was, now)} to {end(now, was)}
    </>
  );
}

/** The values of a row, and for one that changed since `before` was shown, both. */
export const leavingRows = (
  { columns }: LeavingRow,
  before?: LeavingRow,
): ResultRow[] =>
  columns.map((column) => {
    const was = before?.columns.find(({ name }) => name === column.name);
    return [
      column.label ?? inWords(column.name),
      was === undefined || was.value === column.value
        ? shown(column)
        : changed(was, column),
      column.name,
    ];
  });

/** The values, or why there are none and nothing can be sent. */
export type Leaving =
  | {
      row: LeavingRow;
      /** What the person saw before it changed. */
      before?: LeavingRow | undefined;
    }
  | { reading: true }
  | { why: string; advice?: string | undefined; again?: () => void };

export function LeavingValues({
  id,
  leaving,
  place,
}: {
  id?: string;
  leaving: Leaving;
  place?: Ref<HTMLElement>;
}) {
  return (
    <section
      ref={place}
      id={id}
      aria-label={ALSO_SENT}
      data-leaving-row=""
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-meta font-semibold text-ink-secondary">
          {ALSO_SENT}
        </h3>
        {"row" in leaving && (
          <p className="text-meta text-ink-secondary">
            Read{" "}
            <time
              dateTime={leaving.row.read_at}
              title={utcDateTime(leaving.row.read_at)}
            >
              {loadTime(leaving.row.read_at)}
            </time>
          </p>
        )}
      </div>
      {"row" in leaving ? (
        <ResultRows rows={leavingRows(leaving.row, leaving.before)} />
      ) : "reading" in leaving ? (
        <p role="status" className="text-ink-secondary">
          Reading the values
        </p>
      ) : (
        <div role="alert" className="flex flex-col items-start gap-1">
          <p className="font-semibold break-words">{leaving.why}</p>
          {leaving.advice !== undefined && (
            <p className="break-words text-ink-secondary">{leaving.advice}</p>
          )}
          {leaving.again !== undefined && (
            <button
              type="button"
              className="mb-button mt-1"
              onClick={leaving.again}
            >
              Read again
            </button>
          )}
        </div>
      )}
    </section>
  );
}
