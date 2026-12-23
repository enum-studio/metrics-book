/** A layout's or a page file's classes as one attribute value, or none. */
export const classNames = (classes: readonly string[] | undefined) =>
  classes === undefined || classes.length === 0 ? undefined : classes.join(" ");

/** `class` as a block's inputs carry it: the names, whatever else is there. */
export const classList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((each): each is string => typeof each === "string")
    : [];
