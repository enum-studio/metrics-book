import { queryOptions, useQuery } from "@tanstack/react-query";
import { valueName, type ValueNames } from "@metrics-book/charts";
import { entitiesAql } from "@metrics-book/charts/page-queries";
import { runQuery, type Page } from "./data";
import {
  asQueryFilters,
  cellText,
  columnKind,
  MOST,
  readNarrowed,
  type Chosen,
} from "./narrowing";
import {
  entityPagePath,
  keySegment,
  type QueryInput,
  type ShellFilter,
} from "./filters";

/** What an entity page is read for, with where its entities are listed. */
export type EntityParameter = NonNullable<Page["parameter"]>;
/** One entity: the stable key its address carries, and the name people read. */
export type Entity = { key: string; name: string };

/** The field an entity's name is a value of. */
export const entityNameField = ({ dimension, choices }: EntityParameter) =>
  choices?.label ?? dimension;

/** An entity page, or one of its tabs, at the entity with this key. */
export const withEntity = (path: string, name: string, key: string) =>
  path.replace(`[${name}]`, () => keySegment(key));

/**
 * Whether a key can be a segment of an address. A key of dots would climb to
 * another screen, and the api answers no page for it, for a backslash or for
 * a control character. A slash is written as `keySegment` writes it.
 */
export const openable = (key: string) =>
  key !== "" && key !== "." && key !== ".." && !/[\\\p{Cc}]/u.test(key);

/** The page a block's `link` opens for a key, or null when the key has no address. The router encodes it. */
export const linkedPage = (link: string, key: string) =>
  openable(key) ? entityPagePath(link, key) : null;

/** The entity page a tab belongs to: partners/[partner]/usage is under partners/[partner]. */
export const entityHead = (path: string) =>
  path.slice(0, path.indexOf("]") + 1);

/** The entities the reader may see, at most 1,000, through the query every block uses. */
const entities = (
  parameter: EntityParameter,
  name: string,
  search: string,
  filters: QueryInput["filters"],
  /** The chosen filters that narrow this list. */
  by: readonly Chosen[] = [],
) =>
  queryOptions({
    queryKey: [
      "pages",
      name,
      parameter.dimension,
      parameter.choices ?? null,
      search,
      by,
    ],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ client, signal }) => {
      if (parameter.choices === undefined)
        return { entities: [], cut: false, masked: false, by: [] };
      const { dataset, label } = parameter.choices;
      // A long list is cut at 1,000, and a search then asks the warehouse too.
      const { answer, by: narrowed } = await readNarrowed(by, (narrowing) =>
        runQuery(
          client,
          signal,
          dataset,
          entitiesAql(parameter.dimension, label),
          {
            filters: [...filters, ...asQueryFilters(narrowing)],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        ),
      );
      const masked = (column: string) =>
        answer.masked_fields?.some(({ field }) => field === column) === true;
      const { fields, records } = answer.result;
      const found = new Map<string, Entity>();
      // A key no filter can hold leaves the list short of one value.
      let dropped = false;
      for (const row of records) {
        const value: unknown = row[fields.indexOf("entity_key")];
        const key = cellText(value) ?? "";
        dropped ||= value !== null && cellText(value) === null;
        const shown = masked("entity_name")
          ? ""
          : (cellText(row[fields.indexOf("entity_name")]) ?? "");
        if (key !== "" && !found.has(key))
          found.set(key, { key, name: shown === "" ? key : shown });
      }
      return {
        // A masked key opens no page.
        entities: masked("entity_key") ? [] : [...found.values()],
        cut: records.length >= MOST,
        masked: masked("entity_key"),
        by: narrowed,
        ...(dropped && { dropped }),
        ...columnKind(answer.columns, "entity_key"),
      };
    },
  });

/**
 * An entity list as the narrowing judges it: by its keys, and whole unless it is
 * cut, its keys are masked or dates, or one of them is no filter's value.
 */
export const keyList = (
  list:
    | {
        entities: readonly Entity[];
        cut: boolean;
        masked: boolean;
        by: readonly string[];
        dropped?: boolean;
        numeric?: boolean;
        dated?: boolean;
      }
    | undefined,
) =>
  list && {
    values: list.entities.map(({ key }) => key),
    by: list.by,
    ...(list.numeric && { numeric: list.numeric }),
    whole: !list.cut && !list.masked && !list.dropped && !list.dated,
  };

/** A needed filter's values as the entity lists read them: keys, with no name of their own. */
export const neededParameter = ({
  name,
  dimension = name,
  choices,
}: ShellFilter): EntityParameter => ({
  name,
  dimension,
  value: "",
  ...(choices && { choices: { ...choices, label: null } }),
});

/** Every entity, or those whose name holds `search`, narrowed by `by`. */
export const entitiesQuery = (
  parameter: EntityParameter,
  search = "",
  by: readonly Chosen[] = [],
) =>
  entities(
    parameter,
    "entities",
    search,
    search === ""
      ? []
      : [
          {
            field: parameter.choices?.label ?? parameter.dimension,
            operator: "contains",
            values: [search],
          },
        ],
    by,
  );

/** The one entity with this key, if it is still there for the reader. */
export const entityQuery = (
  parameter: EntityParameter,
  key: string,
  by: readonly Chosen[] = [],
) =>
  entities(
    parameter,
    "entity",
    key,
    [{ field: parameter.dimension, operator: "is", values: [key] }],
    by,
  );

/** The field an entity's shown text is read from: its key's, where it has no name or a masked one. */
export const shownField = (
  parameter: EntityParameter,
  { key, name }: { key: string; name: string },
): string => (name === key ? parameter.dimension : entityNameField(parameter));

/**
 * The open entity's name, from what this tab has read; undefined until it has,
 * and the key where it has no name to show. The switcher asks for it.
 */
export function useEntityName(
  parameter: Page["parameter"],
  /** The page's own names: a print and a preview read no shell. */
  names: ValueNames,
): string | undefined {
  const { data, isPending } = useQuery({
    ...entityQuery(
      parameter ?? { name: "", dimension: "", value: "" },
      parameter?.value ?? "",
    ),
    enabled: false,
  });
  if (parameter?.choices !== undefined && isPending) return undefined;
  const name = data?.entities[0]?.name ?? parameter?.value ?? "";
  return parameter == null
    ? name
    : valueName(
        name,
        shownField(parameter, { key: parameter.value, name }),
        names,
      );
}
