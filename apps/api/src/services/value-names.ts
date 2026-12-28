import type { ValueNames } from "@metrics-book/charts";
import { z } from "zod";
import type { PageCatalog } from "../access/page-catalog.js";
import { linksOnly } from "./metric-links.js";
import type { DatasetCatalog } from "./query.js";

/** What a person reads for stored values, by `model.field`, as the shell and a page answer it. */
export const valueNamesAnswer = z.record(
  z.string(),
  z.object({
    /** A primary key: a value with a digit is an id, shown as it is stored. */
    key: z.literal(true).optional(),
    /** The project's own names, by stored value. */
    names: z.record(z.string(), z.string()).optional(),
    /** Other words people use for a value, by stored value: searched, never drawn. */
    also_called: z.record(z.string(), z.array(z.string())).optional(),
    /** The order the project lists the field's values in. */
    order: z.array(z.string()).optional(),
    /** Which stored values are a bad state, one to watch or a fine one. */
    tones: z.record(z.string(), z.enum(["bad", "watch", "fine"])).optional(),
    /** What each stored value means, by stored value. */
    descriptions: z.record(z.string(), z.string()).optional(),
  }),
);

/**
 * What a field's stored values mean, for a reader of these datasets. A text that
 * links a metric of another dataset is left out, and so is one with a `[[key]]`:
 * these are plain texts, and nothing here takes a link out of one.
 */
export function readableDescriptions(
  descriptions: Readonly<Record<string, string>> | undefined,
  datasets: ReadonlySet<string>,
): Record<string, string> | undefined {
  const shown = Object.entries(descriptions ?? {}).filter(
    ([, text]) => !text.includes("[[") && linksOnly(text, datasets),
  );
  return shown.length > 0 ? Object.fromEntries(shown) : undefined;
}

/**
 * The fields this reader gets names, other words, an order, tones and descriptions for. All hold values from git,
 * so a field's are sent only to a reader who may query a dataset that holds it
 * without row rules: there, each value with rows can be read already. One named
 * ahead of its first row is sent too, as the pages guide says. A description
 * that links a metric of a dataset they may not query is left out.
 */
export function readableValueNames(
  pages: Pick<PageCatalog, "value_names">,
  catalog: Pick<DatasetCatalog, "rowRules">,
  queryable: ReadonlySet<string>,
): ValueNames {
  return Object.fromEntries(
    (pages.value_names ?? []).flatMap(({ field, datasets, key, ...own }) => {
      const held = datasets.filter((dataset) => queryable.has(dataset));
      if (held.length === 0) return [];
      const open = held.some(
        (dataset) => (catalog.rowRules?.(dataset) ?? []).length === 0,
      );
      const descriptions = readableDescriptions(own.descriptions, queryable);
      const about = {
        ...(key && { key }),
        ...(open && own.names && { names: own.names }),
        ...(open && own.also_called && { also_called: own.also_called }),
        ...(open && own.order && { order: own.order }),
        ...(open && own.tones && { tones: own.tones }),
        ...(open && descriptions && { descriptions }),
      };
      return Object.keys(about).length > 0 ? [[field, about] as const] : [];
    }),
  );
}
