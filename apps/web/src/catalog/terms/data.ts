import { metricOfAddress } from "@metrics-book/charts";
import { queryOptions } from "@tanstack/react-query";
import type { LinkOptions } from "@tanstack/react-router";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import { sentence } from "../../shell/text";
import { nested } from "../folders";
import type { Tree } from "../../api/catalog";

export type Term =
  operations["get_term"]["responses"][200]["content"]["application/json"];
type NamedTerm = Pick<Term, "kind" | "name" | "label" | "aliases">;
export const termQuery = (name: string) =>
  queryOptions({
    queryKey: ["catalog", "term", name],
    queryFn: () =>
      read(api.GET("/api/v1/terms/{name}", { params: { path: { name } } })),
  });
export function title(term: Pick<NamedTerm, "kind" | "name" | "label">) {
  const words =
    term.kind === "dimension" && /^(is|has)_/.test(term.name)
      ? term.name.replace(/^(is|has)_/, "")
      : (term.label ?? term.name);
  return words.charAt(0).toUpperCase() + words.slice(1).replaceAll("_", " ");
}
/** The terms by the folder each names, the ones that name none last, as the api lists the metrics. */
export const termFolders = (terms: Tree["terms"]) =>
  nested(
    [
      ...Map.groupBy(
        terms.toSorted((left, right) =>
          title(left).localeCompare(title(right)),
        ),
        (term) => term.domain ?? null,
      ),
    ]
      .sort(([left], [right]) =>
        right === null || (left !== null && left < right) ? -1 : 1,
      )
      .map(([name, items]) => ({ name, items })),
  );
export const otherNames = (term: NamedTerm) =>
  term.aliases.filter(
    (alias) =>
      ![title(term).toLowerCase(), term.name.toLowerCase()].includes(
        alias.trim().toLowerCase(),
      ),
  );
export function sections(description: string | null): Record<string, string> {
  const text = description ?? "";
  const labels = [
    ...text.matchAll(
      /^\s*(?:\*\*)?(Definition|Aliases|Values|Not the same as)(?::\*\*|\*\*:|:)\s*/gm,
    ),
  ];
  const result: Record<string, string> = {
    Definition: text.slice(0, labels[0]?.index).trim(),
  };
  for (const [index, match] of labels.entries())
    if (match[1] !== undefined)
      result[match[1]] = text
        .slice(match.index + match[0].length, labels[index + 1]?.index)
        .trim();
  return result;
}
export function mentions(text: string, term: NamedTerm) {
  return [title(term), term.name, ...term.aliases].some((name) =>
    new RegExp(
      `(?<![\\w])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`,
      "i",
    ).test(text),
  );
}
/** What a name in a term's text reads as, for the names lookup can link. */
export function labelOf(catalog: Tree) {
  const metrics = catalog.domains.flatMap(({ metrics }) => metrics);
  return (key: string) => {
    const concept = catalog.terms.find(
      (term) => term.kind === "term" && (term.name === key || term.id === key),
    );
    if (concept) return concept.label ?? sentence(concept.name);
    const metric = metrics.find((metric) => metric.name === key);
    if (metric) return metric.label ?? sentence(metric.name);
    const field = catalog.terms.find(
      (term) =>
        term.name === key ||
        term.id === key ||
        (term.kind === "dimension" && term.defined_in === key),
    );
    return field && (field.label ?? sentence(field.name));
  };
}

/** The page a key, or the address of a metric's page, opens in this reader's catalog. */
export function lookup(catalog: Tree) {
  const metrics = catalog.domains.flatMap(({ metrics }) => metrics);
  return (key: string) => {
    const opened = metricOfAddress(key);
    const concept = catalog.terms.find(
      (term) => term.kind === "term" && (term.name === key || term.id === key),
    );
    if (concept)
      return {
        to: "/catalog/terms/$name",
        params: { name: concept.id },
      } satisfies LinkOptions;
    const metric = metrics.find((metric) =>
      opened === undefined
        ? metric.name === key
        : metric.name === opened.metric && metric.dataset === opened.dataset,
    );
    if (metric) {
      const link = {
        to: "/catalog/metrics/$dataset/$metric",
        params: { dataset: metric.dataset, metric: metric.name },
      } satisfies LinkOptions;
      // On a guide page a metric link opens the sheet; elsewhere `opens` is ignored.
      return {
        ...link,
        opens: { dataset: metric.dataset, metric: metric.name },
      };
    }
    const fields = catalog.terms.filter(
      (term) =>
        term.name === key ||
        term.id === key ||
        (term.kind === "dimension" && term.defined_in === key),
    );
    const field = fields.length === 1 ? fields[0] : undefined;
    if (field)
      return {
        to: "/catalog/terms/$name",
        params: { name: field.id },
      } satisfies LinkOptions;
    return undefined;
  };
}

/** A standalone host uses the same resolved destination without mounting a router. */
export function catalogHref(reference: ReturnType<ReturnType<typeof lookup>>) {
  if (reference === undefined) return undefined;
  return reference.to === "/catalog/terms/$name"
    ? `/catalog/terms/${encodeURIComponent(reference.params.name)}`
    : `/catalog/metrics/${encodeURIComponent(reference.params.dataset)}/${encodeURIComponent(reference.params.metric)}`;
}
