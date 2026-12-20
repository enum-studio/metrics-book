import { valueDescription, type ValueNames } from "@metrics-book/charts";
import { useCallback, type ReactNode } from "react";
import { Explained } from "../shell/explained";
import {
  usePageNameOf,
  usePageValueNames,
  useNameOf,
  useValueNames,
  type NameOf,
} from "./value-names";

/**
 * A stored value as a person reads it: its name, and what it means where the
 * project described it, on hover and keyboard focus inside a control, on a
 * tap or a click where the name stands alone (`alone`). The description is
 * definition text from git that the api sends only to a reader who may read
 * the field; a value without one is drawn as its name.
 */
export type LabelOf = (
  value: string,
  field: string,
  how?: { alone?: boolean },
) => ReactNode;

const labeller =
  (names: ValueNames, nameOf: NameOf): LabelOf =>
  (value, field, how) => {
    const name = nameOf(value, field);
    const text = valueDescription(value, field, names);
    return text === undefined ? (
      name
    ) : (
      <Explained alone={how?.alone ?? false} meaning={{ name, text }}>
        {name}
      </Explained>
    );
  };

/** Labels a value in a block of the open page. */
export function usePageLabelOf(): LabelOf {
  const names = usePageValueNames();
  const nameOf = usePageNameOf();
  return useCallback(labeller(names, nameOf), [names, nameOf]);
}

/** The same for a screen that is not a page's own content, such as a filter. */
export function useLabelOf(): LabelOf {
  const names = useValueNames();
  const nameOf = useNameOf();
  return useCallback(labeller(names, nameOf), [names, nameOf]);
}
