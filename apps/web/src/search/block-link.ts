// Where a found block is opened: its page, scrolled to the block, with the
// presses a question needs already made.

export type BlockTarget = {
  path: string;
  /** `<section>.<block>`, as the reader's page numbers them. */
  place: string;
  key: string;
  /** The split a question needs, and where the page's address keeps it. */
  opens?: { split: string; key: string };
  /** Page filters to set, by the field each reads. */
  filters?: readonly { field: string; values: readonly string[] }[];
  /** What the page's own period and comparison are set to, where it has them. */
  period?: string | null;
  compare?: string | null;
};

const HIT = /^block:(.+)\/(\d+\.\d+)-([0-9a-f]{12})$/u;

/** The block a search hit of kind `block` points at. */
export function blockTarget(hit: {
  id: string;
  opens?: { split: string; key: string };
}): BlockTarget | undefined {
  const [, path, place, key] = HIT.exec(hit.id) ?? [];
  if (path === undefined || place === undefined || key === undefined)
    return undefined;
  return { path, place, key, ...(hit.opens && { opens: hit.opens }) };
}

/** The link to it. `definitions` are the shell's filters, for `filters`. */
export function blockLink(
  { path, place, key, opens, filters = [], period, compare }: BlockTarget,
  definitions: readonly {
    name: string;
    kind: string;
    dimension?: string;
  }[] = [],
) {
  const search: Record<string, string | string[]> = {};
  for (const { field, values } of filters) {
    const filter = definitions.find(
      (each) => each.kind === "dimension" && each.dimension === field,
    );
    if (filter !== undefined) search[filter.name] = [...values];
  }
  for (const { name, kind } of definitions) {
    const value =
      kind === "period" ? period : kind === "compare" ? compare : null;
    if (value) search[name] = value;
  }
  // Where the reader's own press on the split would put it.
  if (opens !== undefined) search[opens.key] = opens.split;
  return {
    to: "/pages/$" as const,
    params: { _splat: path },
    search,
    hash: `block=${place}-${key}`,
  };
}
