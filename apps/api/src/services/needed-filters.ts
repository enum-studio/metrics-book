import {
  openFilters,
  type FilterSearch,
} from "@metrics-book/charts/page-filters";
import type { PageFilterDefinition } from "./pages.js";
import { ServiceError } from "./service-error.js";

/**
 * Refuses a read or an export of a page whose needed filter has no value, or
 * one with several where the page or a `pick: one` filter takes one. It answers
 * what to pass, since an empty page would look like an answer, and a value
 * picked among several would be a wrong one.
 */
export function refuseOpenFilters(
  definitions: readonly PageFilterDefinition[],
  search: FilterSearch,
) {
  const [open] = openFilters(definitions, search);
  if (open === undefined) return;
  const { name, dimension = name, needed, pick, choices } = open;
  const given = [search[name] ?? []].flat().filter(Boolean).length;
  // With no value, only a needed filter is open: its message says more.
  if (pick === "one" && given > 1)
    throw new ServiceError(
      400,
      "pages.filter_takes_one",
      `The filter ${name} takes one value, and ${String(given)} were given.`,
      undefined,
      {
        field: `filters.${name}`,
        value: given,
        rule: `The project lets a reader pick one value of ${name} (${dimension}) at a time.`,
        suggestion: `Pass filters: {"${name}": ["<value>"]}${
          // Not "leave it out": a filter left out reads its default.
          needed === undefined ? `, or {"${name}": []} for all` : ""
        }.`,
      },
    );
  const count = needed === "one" ? "one value" : "one or more values";
  throw new ServiceError(
    400,
    "pages.filter_needed",
    `This page needs ${count} of the filter ${name} before it reads anything.`,
    undefined,
    {
      field: `filters.${name}`,
      value: given,
      rule: `The page takes ${count} of ${name} (${dimension}).`,
      suggestion: `Pass filters: {"${name}": ["<value>"]}.${
        choices === undefined
          ? ""
          : ` For the values, query explore { dimensions { ${dimension} } } on ${choices.dataset}.`
      }`,
    },
  );
}
