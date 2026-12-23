import type { PageFilters, ShellFilter } from "../filters";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The page a tile's number opens, as mb build resolved it: its title, and every
 * filter it lists with the values the tile's `where` promises it (none for the
 * others), plus the filter that takes an entity page's key.
 */
export type TileLink = {
  page: string;
  title: string;
  filters: Readonly<Record<string, readonly string[]>>;
  entity?: string;
};

/** A tile's link as the catalog holds it, or undefined. */
export function tileLinkOf(value: unknown): TileLink | undefined {
  if (!isRecord(value) || !isRecord(value.filters)) return undefined;
  const { page, title, entity } = value;
  if (typeof page !== "string" || typeof title !== "string") return undefined;
  const filters: Record<string, readonly string[]> = {};
  for (const [name, values] of Object.entries(value.filters)) {
    if (!Array.isArray(values)) return undefined;
    filters[name] = values.filter(
      (each): each is string => typeof each === "string",
    );
  }
  return {
    page,
    title,
    filters,
    ...(typeof entity === "string" && { entity }),
  };
}

/** Whether two dimensions are one field: equal when both name their model, else by the field's own name. */
const sameField = (one: string, other: string) =>
  one.includes(".") && other.includes(".")
    ? one === other
    : one.slice(one.indexOf(".") + 1) === other.slice(other.indexOf(".") + 1);

/** The values in every list given; undefined when none is. */
const common = (lists: readonly (readonly string[] | undefined)[]) =>
  lists.reduce<string[] | undefined>(
    (kept, list) =>
      list === undefined
        ? kept
        : kept === undefined
          ? [...list]
          : kept.filter((value) => list.includes(value)),
    undefined,
  );

/**
 * The address of the page a tile's number opens, holding the same group as the
 * number: every filter the page lists is written, so neither its defaults nor
 * the reader's shared values narrow it otherwise.
 *
 * - A filter the tile's `where` promises keeps those values, and of them only
 *   the ones this page's filters on the same field kept too.
 * - The filter that takes an entity page's key gets this page's key.
 * - Any other dimension gets what this page's filters on its field read, or is
 *   cleared (`country=`) where they read nothing.
 * - The period, the comparison and the currency get this page's own.
 *
 * Null where the number's group has no address: a promised value this page's
 * own filters leave out, an entity page's key that is not there, or a filter
 * set here on a field the opened page has no filter on. That page would show
 * more than the number counts.
 */
export function tileLinkSearch(
  link: TileLink,
  shell: readonly ShellFilter[],
  filters: Pick<PageFilters, "period" | "compare" | "currency" | "dimensions">,
  key: string | null,
): Record<string, string | string[]> | null {
  const held = (field: string) =>
    common(
      shell.map((filter) => {
        const values =
          filter.kind === "dimension" &&
          filter.dimension !== undefined &&
          sameField(filter.dimension, field)
            ? (filters.dimensions[filter.name] ?? [])
            : [];
        return values.length === 0 ? undefined : values;
      }),
    );
  const taken = shell.flatMap((filter) =>
    filter.kind === "dimension" &&
    filter.dimension !== undefined &&
    link.filters[filter.name] !== undefined
      ? [filter.dimension]
      : [],
  );
  const dropped = shell.some(
    ({ name, kind, dimension }) =>
      kind === "dimension" &&
      dimension !== undefined &&
      (filters.dimensions[name] ?? []).length > 0 &&
      !taken.some((field) => sameField(field, dimension)),
  );
  if (dropped) return null;
  const search: Record<string, string | string[]> = {};
  for (const [name, promised] of Object.entries(link.filters)) {
    const filter = shell.find((each) => each.name === name);
    if (filter === undefined) continue;
    if (filter.kind === "period") search[name] = filters.period;
    else if (filter.kind === "compare") search[name] = filters.compare;
    else if (filter.kind === "currency") {
      if (filters.currency !== null) search[name] = filters.currency;
    } else if (filter.dimension !== undefined) {
      if (name === link.entity && key === null) return null;
      const values = common([
        held(filter.dimension),
        promised.length === 0 ? undefined : promised,
        name === link.entity && key !== null ? [key] : undefined,
      ]);
      if (values?.length === 0) return null;
      if (filter.pick === "one" && (values?.length ?? 0) > 1) return null;
      search[name] =
        values === undefined
          ? ""
          : values.length === 1
            ? (values[0] ?? "")
            : values;
    }
  }
  return search;
}
