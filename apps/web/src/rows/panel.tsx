import {
  formatResultCell,
  formatValue,
  isDecimal,
  type NumberBrand,
} from "@metrics-book/charts";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { CsvLink } from "../shell/csv-button";
import { useState } from "react";
import { api, read } from "../api/client";
import { resultPage } from "../api/result-page";
import { brandQuery } from "../shell/brand";
import { DataRow, DataTable } from "../shell/data-table";
import { calendarDate, periodLabel } from "../shell/dates";
import { SideSheet } from "../shell/side-sheet";
import { ErrorState, Loading } from "../shell/states";
import { Select } from "../shell/page";
import { usePhone } from "../shell/phone";
import { readable } from "../shell/text";
import type { RowsAnswer, RowsFilter, RowsTarget } from "./open";
import { linkedPage, useEntityName } from "../pages/entity";
import { useOpenPage } from "../pages/use-filters";
import { useNameOf, useValueNames, type NameOf } from "../pages/value-names";
import { otherPageSearch } from "../url-state";

const PAGE = 100;
/** The longest value a cell keeps on one line, in characters. */
const SHORT_TEXT = 24;

type Rows = NonNullable<RowsAnswer["rows"]>;
type Column = Rows["columns"][number];
type Cell = Rows["records"][number][number];
type Shown = { at: number; column: Column };

const rowsOf = async (
  target: RowsTarget,
  part: string | undefined,
  signal: AbortSignal,
) => {
  const { range, date, dataset, metric } = target;
  return read(
    api.POST("/api/v1/metrics/{name}/rows", {
      signal,
      params: { path: { name: `${dataset}.${metric}` } },
      body: {
        filters: [
          ...target.filters,
          ...(range !== undefined && date !== undefined
            ? [
                {
                  field: date,
                  operator: "between" as const,
                  values: [range.start, range.end] as [string, string],
                },
              ]
            : []),
        ],
        ...(range !== undefined &&
          date === undefined && { from: range.start, to: range.end }),
        ...(part !== undefined && { part }),
        page_size: PAGE,
      },
    }),
  );
};

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10);

/** The entity an open page is for, in words: what it is, and its name. */
type OfPage = { field: string; key: string; text: string };

function filterText(
  filter: RowsFilter,
  nameOf: NameOf,
  entity: OfPage | undefined,
): string {
  // The page holds every number to its entity by key, which nobody reads.
  if (
    filter.field === entity?.field &&
    filter.operator === "is" &&
    filter.values.length === 1 &&
    filter.values[0] === entity.key
  )
    return entity.text;
  const field = readable(filter.field.split(".").at(-1) ?? filter.field);
  switch (filter.operator) {
    case "is_null":
      return `${field}: no value`;
    case "is_not_null":
      return `${field}: any value`;
    case "between":
      return `${field}: ${periodLabel({ start: filter.values[0], end: nextDay(filter.values[1]) })}`;
    case "is":
    case "is_not": {
      const values = filter.values.map((value) =>
        value === ""
          ? "no value"
          : typeof value === "number"
            ? String(value)
            : nameOf(String(value), filter.field),
      );
      const words =
        values.length > 3
          ? `${values.slice(0, 3).join(", ")} and ${String(values.length - 3)} more`
          : values.join(", ");
      return `${field}: ${filter.operator === "is" ? "" : "not "}${words}`;
    }
  }
}

const count = (value: number) => new Intl.NumberFormat("en").format(value);
const rowsText = (value: number) =>
  `${count(value)} ${value === 1 ? "row" : "rows"}`;

/** What became of the rows that add nothing: a 0 counts towards an average. */
const leftOutText = ({ how }: RowsAnswer["part"], rows: number) => {
  const one = rows === 1;
  return `${count(rows)} ${
    how !== null && how in SUMMARY
      ? one
        ? "has no value and is"
        : "have no value and are"
      : one
        ? "adds nothing and is"
        : "add nothing and are"
  } left out`;
};

const SUMMARY = {
  average: "average",
  median: "median",
  lowest: "lowest",
  highest: "highest",
} as const;

/** The part these rows come to, where that is not the metric itself. */
const partOf = ({ metric, part }: RowsAnswer) =>
  part.name === metric.name ? null : part.label;

/** What the reader has to know before reading the rows; nothing when they add up. */
function Said({ answer, brand }: { answer: RowsAnswer; brand: NumberBrand }) {
  const { status, part, reason, rows } = answer;
  const called = partOf(answer);
  const number = called ?? "the number";
  const money = (value: string | null) =>
    value === null ? "no value" : formatValue(value, part.format, brand);
  if (status === "summary" && part.how !== null && part.how in SUMMARY)
    return (
      <p>
        {called ?? "The number"} is the{" "}
        {SUMMARY[part.how as keyof typeof SUMMARY]} of these rows.
      </p>
    );
  if (status === "capped" && rows !== null)
    return (
      <p>
        These are the {count(rows.listed)}{" "}
        {part.how === "lowest" ? "smallest" : "largest"}
        {rows.total === null ? "" : ` of ${count(rows.total)}`} rows
        {rows.share === null
          ? ""
          : `, ${formatValue(rows.share, "0.0%", brand)} of ${number}`}
        .
      </p>
    );
  if (status === "differs" && reason !== null) {
    // The sum can be right while a join repeats a row.
    const sum = rows?.sum ?? null;
    const right = sum !== null && Number(sum) === Number(part.value);
    return (
      <p className="mb-notice" role="note">
        {!right && <strong>These rows do not add up to {number}. </strong>}
        {reason.message}
        {sum !== null &&
          money(sum) !== money(part.value) &&
          ` The rows come to ${money(sum)}, ${number} is ${money(part.value)}.`}
      </p>
    );
  }
  return null;
}

/** One part of a ratio at a time: buttons side by side, a menu on a phone. */
function PartSwitch({
  parts,
  chosen,
  choose,
}: {
  parts: RowsAnswer["parts"];
  chosen: string;
  choose: (name: string) => void;
}) {
  const phone = usePhone();
  if (phone || parts.length > 3)
    return (
      <Select
        className="max-w-full min-w-0"
        aria-label="Part of the number"
        value={chosen}
        onChange={(event) => {
          choose(event.target.value);
        }}
      >
        {parts.map(({ name, label }) => (
          <option key={name} value={name}>
            {label}
          </option>
        ))}
      </Select>
    );
  return (
    <div
      role="tablist"
      aria-label="Part of the number"
      className="mb-segmented max-w-full flex-wrap"
    >
      {parts.map(({ name, label }) => (
        <button
          key={name}
          type="button"
          role="tab"
          aria-selected={name === chosen}
          onClick={() => {
            choose(name);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Why there is no list, where the metric's own page says what it is built on. */
const BUILT_ON: ReadonlySet<string> = new Set([
  "share_of_total",
  "running_total",
  "nested_totals",
  "conditional",
  "many_parts",
  "not_modelled",
]);

/** No list: why, and what would open it. */
function NoRows({
  reason,
  target,
}: {
  reason: NonNullable<RowsAnswer["reason"]>;
  target: RowsTarget;
}) {
  return (
    <div className="space-y-3" data-rows-none={reason.code}>
      <p className="text-ink">{reason.message}</p>
      {reason.suggestion !== null && !BUILT_ON.has(reason.code) && (
        <p className="text-ink-secondary">{reason.suggestion}</p>
      )}
      {reason.tag?.description != null && (
        <p className="text-meta text-ink-secondary">
          {readable(reason.tag.name)}: {reason.tag.description}
        </p>
      )}
      {BUILT_ON.has(reason.code) && (
        <Link
          className="mb-button"
          to="/catalog/metrics/$dataset/$metric"
          params={{ dataset: target.dataset, metric: target.metric }}
        >
          Open the metric
        </Link>
      )}
    </div>
  );
}

/** A number without a format, such as a year or an id: its digits, without the zeros a decimal type adds. */
const digits = (value: string) =>
  /^[+-]?\d+\.\d+$/u.test(value) ? value.replace(/\.?0+$/u, "") : value;

function cellText(
  value: Cell,
  { name, field, type, format = null, role, mask }: Column,
  valueFormat: string | null,
  brand: NumberBrand,
  nameOf: NameOf,
): string {
  if (value === null) return "";
  if (typeof value === "boolean") return nameOf(String(value), field ?? name);
  if (role === "value") return formatValue(value, valueFormat, brand);
  if (mask !== null) return value;
  if (type === "number" && isDecimal(value))
    return format === null ? digits(value) : formatValue(value, format, brand);
  if (type === "date" && /^\d{4}-\d{2}-\d{2}/u.test(value))
    return calendarDate(value);
  if (type === "datetime") return value.replace(/\.0+(?=Z?$)/u, "");
  if (type === "text" && role !== "key") return nameOf(value, field ?? name);
  return formatResultCell(value, { semantic_type: type ?? undefined });
}

/** The key of the page a name links to, which the row holds as a column. */
function keyOf(
  record: readonly Cell[],
  columns: Rows["columns"],
  { link }: Column,
): string {
  const at = columns.findIndex(({ name }) => name === link?.key);
  const key = record[at];
  return typeof key === "string" ? key : "";
}

function List({
  answer,
  rows,
  brand,
}: {
  answer: RowsAnswer;
  rows: Rows;
  brand: NumberBrand;
}) {
  const { part } = answer;
  const nameOf = useNameOf();
  // A page's filters go with its reader; a metric's own page has none of them.
  const onPage = useLocation({
    select: ({ pathname }) => pathname.startsWith("/pages/"),
  });
  const counted = part.how === "count" || part.how === "distinct";
  const shown = rows.columns
    .map((column, at): Shown => ({ at, column }))
    .filter(({ column }) => column.shown);
  // Each row of a count adds 1, which is no column to look for.
  const columns = rows.columns.length - (counted ? 1 : 0);
  const more = useInfiniteQuery({
    queryKey: ["rows", "more", rows.result_id],
    enabled: false,
    retry: false,
    initialPageParam: rows.next_cursor,
    queryFn: async ({ pageParam, signal }) => {
      if (pageParam === null) return { records: [], next: null };
      const page = await resultPage(rows.result_id, pageParam, PAGE, signal);
      const at = rows.columns.map(({ name }) =>
        page.result.fields.indexOf(name),
      );
      return {
        records: page.result.records.map((record) =>
          at.map((index): Cell => {
            const cell = record[index];
            return typeof cell === "string" || typeof cell === "boolean"
              ? cell
              : cell == null
                ? null
                : JSON.stringify(cell);
          }),
        ),
        next: page.next_cursor,
      };
    },
    getNextPageParam: (last) => last.next,
  });
  const pages = more.data?.pages ?? [];
  const records = [...rows.records, ...pages.flatMap((page) => page.records)];
  const left =
    pages.length === 0 ? rows.next_cursor !== null : more.hasNextPage;
  if (records.length === 0)
    return (
      <p className="text-ink-secondary">
        {rows.left_out === 0
          ? "No rows: nothing adds to this number."
          : `No rows: ${leftOutText(part, rows.left_out)}.`}
      </p>
    );
  return (
    <div className="space-y-3">
      <DataTable
        label="Rows"
        head={shown.map(({ column }) => ({
          label: column.label,
          ...(column.role === "value" && { className: "mb-table-num" }),
        }))}
      >
        {records.map((record, index) => (
          <DataRow
            key={String(index)}
            cells={shown.map(({ at, column }) => {
              const key = keyOf(record, rows.columns, column);
              const named = cellText(
                record[at] ?? null,
                column,
                part.format,
                brand,
                nameOf,
              );
              // A thing without a name is known by its key.
              const text = named === "" ? key : named;
              // A short value, such as a key, never breaks in the middle.
              const value =
                text === "" || text.length > SHORT_TEXT ? (
                  text
                ) : (
                  <span className="whitespace-nowrap">{text}</span>
                );
              const path =
                column.link === null ? null : linkedPage(column.link.page, key);
              return path === null ? (
                value
              ) : (
                <Link
                  className="link"
                  to="/pages/$"
                  params={{ _splat: path }}
                  search={(previous) =>
                    onPage ? otherPageSearch(previous) : {}
                  }
                >
                  {value}
                </Link>
              );
            })}
          />
        ))}
      </DataTable>
      {more.error !== null && <ErrorState error={more.error} />}
      <div className="flex flex-wrap items-center gap-3">
        {left && (
          <button
            type="button"
            className="mb-button"
            disabled={more.isFetching}
            onClick={() => {
              void (pages.length === 0 ? more.refetch() : more.fetchNextPage());
            }}
          >
            {more.isFetching ? "Loading…" : "Show more"}
          </button>
        )}
        <span
          className="text-meta text-ink-muted tabular-nums"
          title={
            rows.hidden_columns.length === 0
              ? undefined
              : `Not listed: ${rows.hidden_columns.join(", ")}`
          }
        >
          {left || rows.left_out > 0
            ? `${count(records.length)} of ${rowsText(rows.listed + rows.left_out)}`
            : rowsText(records.length)}
          {rows.left_out > 0 && ` · ${leftOutText(part, rows.left_out)}`}
          {columns > shown.length
            ? ` · ${String(shown.length)} of ${String(columns)} columns, all in the CSV`
            : ""}
          {rows.dropped_columns.length > 0 &&
            ` · ${rows.dropped_columns.join(", ")} left out: some rows have none`}
          {rows.unchecked_columns.length > 0 &&
            answer.status !== "capped" &&
            ` · rows without ${rows.unchecked_columns.join(", ")} may be missing`}
        </span>
      </div>
    </div>
  );
}

/** The rows behind the number a reader clicked: the number, its filters, the count, the CSV and the rows. */
export default function RowsPanel({
  target,
  opener,
  close,
}: {
  target: RowsTarget;
  opener: HTMLElement | null;
  close: () => void;
}) {
  const [part, setPart] = useState<string>();
  const nameOf = useNameOf();
  const parameter = useOpenPage()?.parameter ?? null;
  const entityName = useEntityName(parameter, useValueNames());
  const entity =
    parameter === null || entityName === undefined
      ? undefined
      : {
          field: parameter.dimension,
          key: parameter.value,
          text: `${readable(parameter.name)}: ${entityName}`,
        };
  const brand = useQuery(brandQuery);
  const answer = useQuery({
    queryKey: ["rows", target, part],
    queryFn: ({ signal }) => rowsOf(target, part, signal),
    retry: false,
    // The parts and the number stay while another part is read.
    placeholderData: (previous) => previous,
    // Read again, the list would be another result and lose the pages opened
    // since. The cache drops it some minutes after the panel closes.
    staleTime: Infinity,
  });
  const { data } = answer;
  // While another part is read the old one's rows are not its rows.
  const reading = answer.isPlaceholderData;
  const error = answer.error ?? brand.error;
  const several = data !== undefined && data.parts.length > 1;
  // The rows come to a part's value, which is then shown beside the metric's.
  const called = data === undefined ? null : partOf(data);
  const apart = several || (called !== null && data?.part.value != null);
  // Past the cap the sentence above the rows says how many it shows.
  const listed =
    data?.rows == null || data.status === "capped" || reading
      ? null
      : data.rows.listed;
  const limits = [
    ...(target.range === undefined
      ? []
      : [
          periodLabel({
            start: target.range.start,
            end: nextDay(target.range.end),
          }),
        ]),
    ...target.filters.map((filter) => filterText(filter, nameOf, entity)),
    ...(data?.held_to == null
      ? []
      : [`On ${calendarDate(data.held_to.value)}`]),
    ...(listed === null || apart ? [] : [rowsText(listed)]),
  ];
  return (
    <SideSheet
      label={`Rows behind ${target.label}`}
      heading={target.label}
      opener={opener}
      onClose={close}
      width="sm:max-w-[min(72rem,calc(100%-4rem))]"
    >
      <div className="space-y-4" data-rows-panel data-status={data?.status}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 space-y-1">
            {data !== undefined &&
              brand.data !== undefined &&
              data.value !== null && (
                <p className="look-numbers text-title leading-none font-semibold tabular-nums">
                  {formatValue(data.value, data.metric.format, brand.data)}
                </p>
              )}
            {limits.length > 0 && (
              <p className="text-meta text-ink-secondary wrap-anywhere">
                {limits.join(" · ")}
              </p>
            )}
          </div>
          {data?.rows != null && data.rows.listed > 0 && !reading && (
            <CsvLink href={data.rows.csv_url} />
          )}
        </div>
        {data !== undefined && apart && brand.data !== undefined && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {several ? (
              <PartSwitch
                parts={data.parts}
                chosen={part ?? data.part.name}
                choose={setPart}
              />
            ) : (
              <p className="text-ink-secondary">{called}</p>
            )}
            {!reading && data.part.value !== null && (
              <p className="look-numbers tabular-nums" data-rows-part>
                {formatValue(data.part.value, data.part.format, brand.data)}
                {listed === null ? "" : ` · ${rowsText(listed)}`}
              </p>
            )}
          </div>
        )}
        {error !== null ? (
          <ErrorState error={error} />
        ) : data === undefined || brand.data === undefined || reading ? (
          <Loading what="the rows" />
        ) : data.rows === null ? (
          data.reason !== null && (
            <NoRows reason={data.reason} target={target} />
          )
        ) : (
          <>
            <Said answer={data} brand={brand.data} />
            <List
              key={data.rows.result_id}
              answer={data}
              rows={data.rows}
              brand={brand.data}
            />
          </>
        )}
      </div>
    </SideSheet>
  );
}
