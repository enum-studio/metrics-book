/**
 * What a project's class is written as in the markup and in the stylesheet the
 * api serves (project/styles_css.py in the CLI): a name of its own can then
 * never be one of the core's, such as `chip`.
 */
export const OWN_CLASS = "own-";

/**
 * A layout's or a page file's classes as one attribute value, or none: a class
 * of the kit as it is, one of the project's with OWN_CLASS before it.
 */
export const classNames = (classes: readonly string[] | undefined) =>
  classes === undefined || classes.length === 0
    ? undefined
    : classes
        .map((each) => (each.startsWith("mb-") ? each : `${OWN_CLASS}${each}`))
        .join(" ");

/** `class` as a block's inputs carry it: the names, whatever else is there. */
export const classList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((each): each is string => typeof each === "string")
    : [];
