/** Explore groups field references; a computed segment needs an ad hoc dimension first. */
export function segmentDimension(field: string, alias: string) {
  const parts = field.split(".");
  parts[parts.length - 1] = `page_segment_${alias}`;
  const reference = parts.join(".");
  return {
    reference,
    declaration: `dimension ${reference} = coalesce(${field}, '');`,
  };
}

/**
 * One output name per field, in order: the field's own last name part, so the
 * table's CSV heads its columns with names a person recognises. A name taken
 * earlier, or one that is not a plain identifier, gets a numbered fallback.
 */
export function readableAliases(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name, index) => {
    const last = (name.split(".").at(-1) ?? "").toLowerCase();
    const stem = /^[a-z][a-z0-9_]*$/.test(last)
      ? last
      : `column_${String(index + 1)}`;
    let alias = stem;
    for (let n = 2; taken.has(alias); n++) alias = `${stem}_${String(n)}`;
    taken.add(alias);
    return alias;
  });
}
