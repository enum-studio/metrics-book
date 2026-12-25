import { dateTimeFormat, isDecimal } from "@metrics-book/charts";
import { useMutation } from "@tanstack/react-query";
import { Check, Copy, ExternalLink } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import type { operations } from "../../../api/schema";
import { CsvButton } from "../../../shell/csv-button";
import { type Column, DataRow, DataTable } from "../../../shell/data-table";
import { calendarDate } from "../../../shell/dates";
import { MASKED_VALUE, maskedValueTitle } from "../../../shell/policy-tags";
import { saveFile } from "../../../shell/save-file";
import { sentence } from "../../../shell/text";
import { useLayoutWidth } from "../../layout/width";
import { csvText, tabbedText } from "../csv";
import { NoValue } from "../no-value";
import "./action-answer.css";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
/** A send the api told this reader the result of. */
type Told = Pick<
  Send,
  "result" | "result_shape" | "masked" | "answer" | "does"
>;
type Shape = NonNullable<Send["result_shape"]>[number];
type Table = Extract<Shape, { type: "table" }>;
type Masks = Parameters<typeof maskedValueTitle>[0];

/** A term and what it holds, such as Sent and when, with the term's exact name. */
export type ResultRow = readonly [string, ReactNode, string?];

/** What to say of an answer that is not shown. Only a lookup was asked anything. */
export function notShown(
  answer: "expired" | "theirs" | "withheld",
  does: Send["does"],
) {
  if (answer === "withheld") return "The answer cannot be shown to you now.";
  if (does === "read")
    return answer === "expired"
      ? "The answer is kept for 24 hours."
      : "It gave an answer. Only the person who asked can read it.";
  return answer === "expired"
    ? "What came back is kept for 24 hours."
    : "Only the person who sent it can see what came back.";
}

const NUMBER = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 20 });
/** Above this many characters a value wraps in a width of its own. */
const LONG_TEXT = 40;

const isTable = (shape: Shape): shape is Table => shape.type === "table";

/** The address as a web address, or none: only those are drawn as a link. */
function webAddress(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}

export function written(value: unknown, type: string): ReactNode {
  if (value === null || value === undefined || value === "") return <NoValue />;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return NUMBER.format(value);
  if (typeof value !== "string") return JSON.stringify(value);
  if (type === "date" && /^\d{4}-\d{2}-\d{2}$/u.test(value))
    return calendarDate(value);
  if (type === "timestamp") {
    // In the reader's own time, as When beside it. One without a zone names no
    // moment, so its clock is written as it came.
    const zoned = /(?:z|[+-]\d{2}:?\d{2})$/iu.test(value);
    const at = Date.parse(zoned ? value : `${value}Z`);
    if (!Number.isNaN(at))
      return dateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: zoned ? undefined : "UTC",
      }).format(at);
  }
  if (type === "url") {
    const url = webAddress(value);
    if (url !== null)
      return (
        // The host is where it leads, whatever the service calls it.
        <a
          href={url.href}
          target="_blank"
          rel="noopener noreferrer"
          title={url.href}
          className="inline-flex items-center gap-1 text-accent underline underline-offset-4"
        >
          <span className="min-w-0 break-all">Open on {url.host}</span>
          <ExternalLink size={14} aria-hidden="true" className="shrink-0" />
        </a>
      );
  }
  return value;
}

/** The single values of a result, as lines of a short list. */
export const answerRows = ({ result, result_shape = [] }: Told): ResultRow[] =>
  result === undefined
    ? []
    : result_shape.flatMap((each): ResultRow[] =>
        isTable(each)
          ? []
          : [[sentence(each.name), written(result[each.name], each.type)]],
      );

const rowsOf = (told: Told, name: string) => {
  const rows = told.result?.[name];
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
};
/** The most decimals among a column's values, so the points stand under each other. */
function decimalsOf(values: readonly unknown[]) {
  return Math.min(
    20,
    Math.max(
      0,
      ...values.map(
        (value) => /^[+-]?\d*\.(\d+)$/u.exec(String(value))?.[1]?.length ?? 0,
      ),
    ),
  );
}
/** A decimal as its column writes them, by its digits: none is rounded away. */
const decimalText = (value: string | number, decimals: number) =>
  new Intl.NumberFormat("en-GB", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value as number);

const linesOf = (told: Told, table: Table) => [
  table.columns.map(({ name }) => name),
  ...rowsOf(told, table.name).map((row) =>
    table.columns.map(({ name }) => row[name] ?? null),
  ),
];

function CopyTable({ text }: { text: () => string }) {
  const copy = useMutation({
    mutationFn: () => navigator.clipboard.writeText(text()),
  });
  const { isSuccess, reset } = copy;
  useEffect(() => {
    if (!isSuccess) return;
    const timer = setTimeout(reset, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [isSuccess, reset]);
  const Icon = isSuccess ? Check : Copy;
  return (
    <>
      <span role="status" className="text-meta text-ink-secondary">
        {isSuccess
          ? "Copied"
          : copy.isError
            ? "Could not copy. Download the CSV."
            : ""}
      </span>
      <button
        type="button"
        className="icon-button"
        aria-label="Copy the table"
        title="Copy the table"
        onClick={() => {
          copy.mutate();
        }}
      >
        <Icon size={15} aria-hidden="true" />
      </button>
    </>
  );
}

function AnswerTable({
  told,
  table,
  alone,
  again,
}: {
  told: Told;
  table: Table;
  /** The answer holds nothing else, so its heading names it. */
  alone: boolean;
  again: () => Promise<Told>;
}) {
  const wide = useLayoutWidth() === "desktop";
  const rows = rowsOf(told, table.name);
  const label = sentence(table.name);
  // Asked again, as every download is: the file is for whoever is signed in
  // now, with what they may see now, or there is none. It returns nothing, since
  // what a mutation returns outlives the panel.
  const save = useMutation({
    mutationFn: async () => {
      const fresh = await again();
      if (!Array.isArray(fresh.result?.[table.name]))
        throw new Error(
          notShown(
            fresh.answer === undefined || fresh.answer === "shown"
              ? "withheld"
              : fresh.answer,
            fresh.does,
          ),
        );
      saveFile(
        new Blob([csvText(linesOf(fresh, table))], {
          type: "text/csv;charset=utf-8",
        }),
        `${label}.csv`,
      );
    },
  });
  const masks = (column: string): Masks =>
    (told.masked ?? [])
      .filter((each) => each.result === table.name && each.column === column)
      .map(({ tag, mask }) => ({ tag, mask })) as Masks;
  const head = table.columns.map(({ name, type }): Column => {
    const numeric = type === "integer" || type === "decimal";
    const long = rows.some(({ [name]: value }) =>
      typeof value === "string" ? value.length > LONG_TEXT : false,
    );
    return {
      label: sentence(name),
      className: numeric ? "mb-table-num" : long ? "data-long" : undefined,
    };
  });
  const decimals = new Map(
    table.columns.flatMap(({ name, type }) =>
      type === "decimal"
        ? [[name, decimalsOf(rows.map((row) => row[name]))] as const]
        : [],
    ),
  );
  const cell = (value: unknown, name: string, type: string, masked: Masks) => {
    if (masked.length === 0)
      return type === "decimal" &&
        (typeof value === "number" ||
          (typeof value === "string" && isDecimal(value)))
        ? decimalText(value, decimals.get(name) ?? 0)
        : written(value, type);
    const title = maskedValueTitle(masked);
    return (
      <span className={MASKED_VALUE} title={title} data-masked-value>
        <span className="sr-only">{title}</span>
        {value === null || value === undefined ? (
          <span aria-hidden="true" className="inline-block w-6" />
        ) : (
          // A mask gives text, so a rounded number reads as the api wrote it.
          written(value, "text")
        )}
      </span>
    );
  };
  return (
    <section
      data-result-table=""
      aria-label={label}
      className="action-answer flex min-w-0 flex-col gap-2"
    >
      <div className="flex min-h-8 items-center gap-2">
        <p className="min-w-0 flex-1 break-words">
          {!alone && <span className="font-semibold text-ink">{label} · </span>}
          <span className="text-ink-secondary tabular-nums">
            {rows.length === 0
              ? "No rows"
              : `${NUMBER.format(rows.length)} ${rows.length === 1 ? "row" : "rows"}`}
          </span>
        </p>
        {rows.length > 0 && (
          <>
            <CopyTable text={() => tabbedText(linesOf(told, table))} />
            <CsvButton
              busy={save.isPending}
              press={() => {
                save.mutate();
              }}
            />
          </>
        )}
      </div>
      {save.error && (
        <p role="alert" className="text-worse">
          {save.error.message}
        </p>
      )}
      {rows.length > 0 && (
        <DataTable label={label} head={head} matrix={wide}>
          {rows.map((row, at) => (
            <DataRow
              key={at}
              cells={table.columns.map(({ name, type }) =>
                cell(row[name], name, type, masks(name)),
              )}
            />
          ))}
        </DataTable>
      )}
    </section>
  );
}

/** The tables of a result. A table is whole: the core refuses one it would have to cut. */
export function AnswerTables({
  told,
  again,
}: {
  told: Told;
  /** Asks for the result once more, as whoever is signed in now. */
  again: () => Promise<Told>;
}) {
  const shape = told.result === undefined ? [] : (told.result_shape ?? []);
  return shape
    .filter(isTable)
    .map((table) => (
      <AnswerTable
        key={table.name}
        told={told}
        table={table}
        alone={shape.length === 1}
        again={again}
      />
    ));
}
