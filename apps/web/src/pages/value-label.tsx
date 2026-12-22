import {
  valueDescription,
  valueTone,
  type ValueNames,
} from "@metrics-book/charts";
import { useMemo, type ReactNode } from "react";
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
 * the field; a value without one is drawn as its name. On a page, a value that
 * is a state (value_tones) has its tone's mark before the name, unless the
 * block draws one of its own (`marked`).
 */
export type LabelOf = (
  value: string,
  field: string,
  how?: { alone?: boolean; marked?: boolean },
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
  return useMemo(() => {
    const labelOf = labeller(names, nameOf);
    return (value, field, how) => {
      const label = labelOf(value, field, how);
      const tone = how?.marked ? undefined : valueTone(value, field, names);
      return tone === undefined ? (
        label
      ) : (
        <span className="value-tone" data-tone={tone}>
          {label}
        </span>
      );
    };
  }, [names, nameOf]);
}

/** The same for a screen that is not a page's own content, such as a filter. */
export function useLabelOf(): LabelOf {
  const names = useValueNames();
  const nameOf = useNameOf();
  return useMemo(() => labeller(names, nameOf), [names, nameOf]);
}
