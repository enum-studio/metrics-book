import { useContext, useMemo } from "react";
import type { Meaning } from "../shell/explained";
import { PageDefinition } from "./definition-context";
import { HintsDrawn } from "./hint";
import { PreviewIdentity } from "./preview-context";
import type { PageViewer } from "./viewer";

const NONE = () => undefined;

export type Meanings = {
  metric: (
    dataset: string | undefined,
    name: string,
    shown: string,
  ) => Meaning | undefined;
  dimension: (field: string, shown: string) => Meaning | undefined;
  /**
   * The words the dimension is governed under, as a column of a table heads
   * itself. Unlike a meaning it is read wherever the page is shown, in an
   * export, a print and a preview too.
   */
  label: (field: string) => string | undefined;
};

/**
 * What the names on a page mean, from the sentences the page came with: a
 * metric by its dataset and name, a dimension by `model.field`. Undefined for
 * a name the viewer may not see or that has no description, and for every
 * name where a (?) is not drawn either: an export, a print and a preview.
 */
export function useMeanings(
  viewer: PageViewer | null | undefined,
  /** A metric's meaning also names the page that holds its definition. */
  opens = false,
): Meanings {
  const found = useContext(PageDefinition)?.descriptions;
  const drawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  const open = drawn && !previewed && found?.viewer === viewer;
  const mine = found?.viewer === viewer;
  return useMemo<Meanings>(() => {
    const label = (field: string) =>
      mine ? (found?.dimensions[field]?.label ?? undefined) : undefined;
    if (found === undefined || !open)
      return { metric: NONE, dimension: NONE, label };
    const meaning = (
      entry: { label: string | null; text: string } | undefined,
      shown: string,
    ) => entry && { name: entry.label ?? shown, text: entry.text };
    return {
      metric: (dataset, name, shown) => {
        const said = meaning(found.metrics[`${dataset ?? ""}.${name}`], shown);
        return said && opens && dataset !== undefined
          ? { ...said, opens: { dataset, metric: name } }
          : said;
      },
      dimension: (field, shown) => meaning(found.dimensions[field], shown),
      label,
    };
  }, [found, mine, open, opens]);
}
