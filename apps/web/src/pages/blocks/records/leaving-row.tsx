/*
 * What an action with `from_row` sends of its row (D6 of
 * docs/specs/2026-12-23-apps-and-their-contracts.md). The api reads the values, the
 * person confirms them, and the press carries their digest: this only shows them.
 */
import { isDecimal } from "@metrics-book/charts";
import type { ReactNode, Ref } from "react";
import type { LeavingRow } from "../../../api/client";
import { spelled } from "../../../reports/unseen";
import { calendarDate, utcDateTime } from "../../../shell/dates";
import { loadTime } from "../../freshness";
import { NoValue } from "../no-value";
import { type ResultRow, written } from "../table/action-answer";
import { ResultRows } from "../table/action-send";
import { ALSO_SENT, inWords } from "./leaving-words";

/** A decimal by its digits: no figure of it is rounded, as the service gets it. */
function exact(value: string) {
  const [, sign = "", whole = "", fraction = ""] =
    /^([+-]?)(\d+)(?:\.(\d*))?$/u.exec(value) ?? [];
  if (whole === "") return value;
  const decimals = fraction.replace(/0+$/u, "");
  return `${sign}${whole.replace(/\B(?=(?:\d{3})+$)/gu, ",")}${decimals === "" ? "" : `.${decimals}`}`;
}

function shown({ value, type }: LeavingRow["columns"][number]): ReactNode {
  if (value === null) return <NoValue />;
  // The service gets an empty text here, and nothing for the dash above.
  if (value === "") return "(empty)";
  if (typeof value === "boolean") return written(value, "bool");
  if (type === "number" && isDecimal(value)) return exact(value);
  if (type === "date" && /^\d{4}-\d{2}-\d{2}$/u.test(value))
    return calendarDate(value);
  // Written to the minute; what leaves is under the pointer.
  if (type === "datetime")
    return <span title={value}>{written(value, "timestamp")}</span>;
  // Marks that draw nothing or turn the text around are written out.
  return (
    // Lines of text read from the left, also where single values stand right.
    <bdi className={value.includes("\n") ? "block text-left" : undefined}>
      {spelled(value, true)}
    </bdi>
  );
}

export const leavingRows = ({ columns }: LeavingRow): ResultRow[] =>
  columns.map((column) => [
    column.label ?? inWords(column.name),
    shown(column),
    column.name,
  ]);

/** The values, or why there are none and nothing can be sent. */
export type Leaving =
  | { row: LeavingRow }
  | { reading: true }
  | { why: string; advice?: string | undefined; again?: () => void };

export function LeavingValues({
  id,
  leaving,
  place,
}: {
  id: string;
  leaving: Leaving;
  place: Ref<HTMLElement>;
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
        <ResultRows rows={leavingRows(leaving.row)} />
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
