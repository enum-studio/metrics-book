/**
 * Whether `key` of this object is a drawn table's listed `metrics`: figures it
 * names for their words alone, which the table does not read. They are no read
 * of their dataset, for an export's scope or a preview's access. A drawn pivot's
 * `metrics` are real reads: its `columns` is a string, a table's a list or absent.
 */
export const isListedForWords = (value: object, key: string): boolean =>
  key === "metrics" &&
  "rows" in value &&
  "draw" in value &&
  typeof value.draw === "string" &&
  !("columns" in value && typeof value.columns === "string");
