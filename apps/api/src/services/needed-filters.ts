import {
  openFilters,
  type FilterSearch,
} from "@metrics-book/charts/page-filters";
import type { PageFilterDefinition } from "./pages.js";
import { ServiceError } from "./service-error.js";

/**
 * Refuses a read or an export of a page whose needed filter has no value, or
 * has several where the page takes one. It answers what to pass and where the
 * values are, since an empty page would look like an answer.
 */
export function refuseOpenFilters(
  definitions: readonly PageFilterDefinition[],
  search: FilterSearch,
) {
  const [open] = openFilters(definitions, search);
  if (open === undefined) return;
  const { name, dimension = name, needed, choices } = open;
  const given = [search[name] ?? []].flat().filter(Boolean).length;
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
