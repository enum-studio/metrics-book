import { blockViewOf, MAP_PLACE } from "@metrics-book/charts/block-view";
import {
  dimensionDefault,
  filterChoices,
  isBlockChoiceKey,
  PERIODS,
  pageFilters,
  readsFilter,
  type DataDays,
  type FilterSearch,
  type ShellFilter,
} from "@metrics-book/charts/page-filters";
import { openRowsPlace } from "@metrics-book/charts/table-breakdown";
import type { PageAnswer } from "./pages.js";
import { ServiceError } from "./service-error.js";

// A page's numbers are read as the answer to the filters sent with them. One
// the page would leave out, or read as its default, is refused instead: an
// agent cannot see that it was ignored, and would quote another month's
// number. Each refusal names what was given, what this page takes and a call
// that works (docs/decisions/pages.md, "A filter a page cannot read is
// refused").

type FilteredPage = Pick<PageAnswer, "filters" | "filter_definitions"> & {
  /** What the example days are worked out from. */
  days: DataDays;
};

/** The most of a caller's own text a refusal repeats. */
const ECHO = 80;
export const echoed = (value: string | readonly string[]) =>
  [value].flat().join(", ").slice(0, ECHO);

/** The filters this page lists, in the shell's order. */
export const listedFilters = ({
  filters,
  filter_definitions: definitions = [],
}: Pick<PageAnswer, "filters" | "filter_definitions">) =>
  definitions.filter(({ name }) => filters.includes(name));

/** What to send for a filter, written as the call takes it. */
const example = ({ name, kind }: ShellFilter) =>
  JSON.stringify({
    [name]:
      kind === "period"
        ? "last_month"
        : kind === "compare"
          ? "prior_year"
          : ["<value>"],
  });

/** Text as a period's or a comparison's name would be written: "Last month" as last_month. */
const asName = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/gu, "_");

const TO_DATE: Readonly<Record<string, string>> = {
  wtd: "week_to_date",
  mtd: "month_to_date",
  qtd: "quarter_to_date",
  ytd: "year_to_date",
};

/** The days a caller wrote out, first and last: two dates, or a whole month as 2026-11. */
function writtenDays(text: string) {
  const dates = text.match(/\d{4}-\d{2}-\d{2}/gu) ?? [];
  const [start, end] = dates;
  if (dates.length === 2 && start !== undefined && end !== undefined)
    return { start, end };
  const [, month] = /^\s*(\d{4}-(?:0[1-9]|1[0-2]))\s*$/u.exec(text) ?? [];
  if (month === undefined) return undefined;
  const next = new Date(`${month}-01T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1, 0);
  return { start: `${month}-01`, end: next.toISOString().slice(0, 10) };
}

/** The name that means what the caller wrote, where one does. */
function meant(
  { kind, name }: ShellFilter,
  given: string,
  days: DataDays,
  weekStarts: string,
): string | undefined {
  const choices = filterChoices({ kind }) ?? [];
  const named = asName(given);
  const known = [
    named,
    TO_DATE[named],
    named.replace(/^this_/u, "") + "_to_date",
    named.replace(/^(?:previous|prior)_/u, "last_"),
    named.replace(/^(?:previous|last)_/u, "prior_"),
  ].find((each) => each !== undefined && choices.includes(each));
  if (known !== undefined || kind !== "period") return known;
  const written = writtenDays(given);
  return written === undefined
    ? undefined
    : PERIODS.find((period) => {
        const { range, steppedBack } = pageFilters(
          [{ name, kind: "period" }],
          { [name]: period },
          { ...days, weekStarts },
        );
        // On a month's first day both names cover December: `last_month` says it.
        return (
          steppedBack === undefined &&
          range.start === written.start &&
          range.end === written.end
        );
      });
}

/** Whether a key names a choice on one of the page's blocks, which are refused on their own. */
const namesBlock = (key: string) =>
  isBlockChoiceKey(key) ||
  openRowsPlace(key) !== undefined ||
  blockViewOf(key) !== undefined ||
  key === MAP_PLACE;

/**
 * Refuses a filter the page does not list, and a period or comparison it has
 * no name for. `pageFilters` leaves out the one and reads its default for the
 * other. What a filter names on a block is left to `refuseBlockChoices`.
 */
export function refuseUnreadFilters(
  page: FilteredPage,
  search: FilterSearch,
  weekStarts: string,
) {
  const listed = listedFilters(page);
  for (const [key, value] of Object.entries(search)) {
    if (namesBlock(key)) continue;
    const filter = listed.find(({ name }) => name === key);
    if (filter === undefined) throw notListed(listed, key, value);
    if (!readsFilter(filter, value))
      throw notRead(filter, value, page.days, weekStarts);
  }
}

function notListed(
  listed: readonly ShellFilter[],
  key: string,
  value: string | string[],
) {
  const names = listed.map(({ name }) => name);
  // By its field, as a query names it, or in another case.
  const close = listed.find(
    ({ name, dimension }) =>
      dimension === key ||
      dimension?.split(".").at(-1) === asName(key) ||
      name === asName(key),
  );
  const shown = close ?? listed[0];
  return new ServiceError(
    400,
    "pages.filter_not_offered",
    `This page has no filter named ${echoed(key)}.`,
    undefined,
    {
      field: `filters.${echoed(key)}`,
      value: echoed(value),
      rule:
        names.length === 0
          ? "This page takes no filters."
          : `This page takes the filters ${names.join(", ")}.`,
      suggestion:
        shown === undefined
          ? "Leave filters out, or query the metric with the filter you need."
          : close === undefined
            ? `Use one of those names, such as filters: ${example(shown)}, or query the metric with the filter you need.`
            : `Pass filters: ${example(shown)}.`,
    },
  );
}

function notRead(
  filter: ShellFilter,
  value: string | string[],
  days: DataDays,
  weekStarts: string,
) {
  const { name, kind } = filter;
  const given = [value].flat().join(" to ");
  const right = meant(filter, given, days, weekStarts);
  const what = kind === "period" ? "period" : "comparison";
  return new ServiceError(
    400,
    "pages.filter_value_unknown",
    `The filter ${name} has no ${what} ${JSON.stringify(echoed(value))}.`,
    undefined,
    {
      field: `filters.${name}`,
      value: echoed(value),
      rule: `${name} is one of ${(filterChoices(filter) ?? []).join(", ")}.${
        kind === "period" ? " It takes no dates." : ""
      }`,
      suggestion:
        right === undefined
          ? `Pass filters: ${example(filter)}.${
              kind === "period"
                ? " For any other days, query the metric with a filter on its date."
                : ""
            }`
          : `Pass filters: ${JSON.stringify({ [name]: right })}.`,
    },
  );
}

/** Refuses an entity's key for a page that is not one entity's: it would read the whole page. */
export function refuseUnusedParameter(
  page: Pick<PageAnswer, "parameter">,
  parameter: string | undefined,
) {
  if (parameter === undefined || page.parameter !== null) return;
  throw new ServiceError(
    400,
    "pages.parameter_unused",
    "This page is not about one entity, so it takes no parameter.",
    undefined,
    {
      field: "parameter",
      value: echoed(parameter),
      rule: "A page whose path ends in a name in brackets, such as products/[product], takes a parameter.",
      suggestion:
        "Leave parameter out, or list the pages for the one with a parameter.",
    },
  );
}

/**
 * Refuses a currency other than the page's own in a file of text. The filter
 * only labels the page: no number is converted, so another code beside them
 * would be wrong.
 */
export function refuseOtherCurrency(page: FilteredPage, search: FilterSearch) {
  for (const filter of listedFilters(page)) {
    if (filter.kind !== "currency") continue;
    const given = [search[filter.name] ?? []].flat().filter(Boolean);
    if (given.length === 0) continue;
    if (given.length === 1 && given[0] === filter.default) continue;
    throw new ServiceError(
      400,
      "pages.filter_value_unknown",
      `The page's numbers are not converted to ${echoed(given)}.`,
      undefined,
      {
        field: `filters.${filter.name}`,
        value: echoed(given),
        rule: "A currency filter names the currency the numbers are already in. It converts none of them.",
        suggestion:
          typeof filter.default === "string"
            ? `Pass filters: ${JSON.stringify({ [filter.name]: filter.default })}, or leave ${filter.name} out.`
            : `Leave ${filter.name} out.`,
      },
    );
  }
}

/** The values a caller gave each dimension filter of the page, its defaults left out. */
export const givenValues = (page: FilteredPage, search: FilterSearch) =>
  listedFilters(page).flatMap((filter) => {
    const { kind, dimension, name } = filter;
    if (kind !== "dimension" || dimension === undefined) return [];
    const usual = dimensionDefault(filter);
    const values = [
      ...new Set([search[name] ?? []].flat().filter((each) => each !== "")),
    ].filter((each) => !usual.includes(each));
    return values.length === 0
      ? []
      : [{ name, dimension, values, choices: filter.choices }];
  });

/**
 * Refuses filters and an entity for the list of pages, or for a page of the
 * Metrics Book, whose figures keep their own days: neither would follow them.
 */
export function refuseUnfiltered(
  input: { filters?: FilterSearch | undefined; parameter?: string | undefined },
  path: string | undefined,
) {
  const field =
    Object.keys(input.filters ?? {}).length > 0
      ? "filters"
      : input.parameter !== undefined
        ? "parameter"
        : undefined;
  if (field === undefined) return;
  throw new ServiceError(
    400,
    field === "filters" ? "pages.filter_not_offered" : "pages.parameter_unused",
    path === undefined
      ? `The list of pages takes no ${field}.`
      : `${echoed(path)} takes no ${field}.`,
    undefined,
    {
      field,
      value: echoed(
        field === "filters"
          ? Object.keys(input.filters ?? {})
          : (input.parameter ?? ""),
      ),
      rule:
        path === undefined
          ? `Only a page takes ${field}, by its path.`
          : "A page of the Metrics Book reads its figures over its own days.",
      suggestion:
        path === undefined
          ? `Send path beside ${field}: call get_page without either for the paths.`
          : `Leave ${field} out, or query the metric with the filter you need.`,
    },
  );
}
