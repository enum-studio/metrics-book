import { stringify } from "yaml";
import type { Block, Selection } from "./build.js";
import type { ListMetric } from "./list.js";

// A new block as a person hands it to whoever maintains the pages
// (docs/specs/2026-12-23-ask-in-search.md, decision 8). The built block names
// a limit by its field; a page file names it by the breakdown the metric
// offers, which is all this turns back.

/** The longest title `mb check` takes; the frame needs none. */
const TITLE_MOST = 32;
/** The most names one figure's `where` takes. */
const WHERE_MOST = 3;

type Figure = {
  metric: string;
  dataset: string;
  label?: string;
  where?: readonly { field: string; values: readonly string[] }[];
};

/** A stored value as the page file writes it for a field of this type. */
function written(value: string, type: string | null | undefined) {
  if (type === "truefalse") return value === "true";
  return type === "number" ? Number(value) : value;
}

/**
 * The block as YAML for a page file, or null where a page file cannot say it:
 * a limit the metric offers no breakdown for, or a pivot's, which is a filter
 * of its page.
 */
export function pageBlock(
  block: Block,
  selection: Selection,
  metrics: ReadonlyMap<string, ListMetric>,
): string | null {
  if (selection.kind === "pivot" && selection.values.length > 0) return null;
  const [entry] = Object.entries<unknown>(block);
  if (entry === undefined) return null;
  const [kind, built] = entry as [string, Record<string, unknown>];
  const figures = (built[kind === "table" ? "columns" : "metrics"] ??
    []) as Figure[];
  const listed: unknown[] = [];
  for (const { metric, dataset, label, where } of figures) {
    const key = `${dataset}.${metric}`;
    if (where === undefined) {
      // A table's column written as a bare name is a dimension.
      listed.push(kind === "table" ? { metric: key } : key);
      continue;
    }
    const splits = metrics.get(key)?.splits ?? [];
    const named: [string, unknown][] = [];
    for (const { field, values } of where) {
      const split = splits.find((each) => each.field === field);
      if (split?.breakdown === undefined) return null;
      const own = values.map((value) => written(value, split.type));
      named.push([split.breakdown, own.length === 1 ? own[0] : own]);
    }
    if (named.length > WHERE_MOST) return null;
    listed.push({ metric: key, where: Object.fromEntries(named), label });
  }
  const { title, rows, columns, dataset } = built;
  const short =
    typeof title === "string" && Array.from(title).length <= TITLE_MOST;
  return stringify([
    {
      [kind]: {
        ...(short && { title }),
        ...(rows !== undefined && { rows }),
        ...(kind === "table"
          ? { columns: listed }
          : {
              ...(columns !== undefined && { columns }),
              ...(dataset !== undefined && { dataset }),
              metrics: listed,
            }),
      },
    },
  ]);
}
