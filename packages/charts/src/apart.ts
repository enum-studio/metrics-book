// Measures that one query would answer wrong are asked in queries of their own
// (docs/decisions/semantic.md). This puts their answers back together.

type ApartColumn = {
  name: string;
  isMeasure: boolean;
  semantic_type?: string | undefined;
};

/** One of the answers: the question's breakdowns, and some of its measures. */
export type ApartAnswer<
  Column extends ApartColumn,
  Cell,
  Masked extends { field: string },
> = {
  columns: readonly Column[];
  result: { fields: readonly string[]; records: readonly (readonly Cell[])[] };
  masked_fields?: readonly Masked[] | undefined;
  has_more: boolean;
  next_cursor: string | null;
};

/**
 * The one answer of a question whose measures were asked apart: a row for each
 * value of its breakdowns that any answer holds, and null where a measure has
 * none. `places` says where each answer's measures stand in the question, and
 * `aql` how it sorts. Undefined where the rows cannot be matched for sure: an
 * answer is cut, a breakdown is masked for this reader, or two rows of one
 * answer read the same. An answer that only `repeats` totals adds no row. It
 * fills those of the others by the breakdowns that split its totals, which
 * `repeats` names by place: a total asked alone may lack a row the others have,
 * such as orders whose customer is unknown, though it holds for them too.
 */
export function joinApart<
  Column extends ApartColumn,
  Cell,
  Masked extends { field: string },
>(
  answers: readonly ApartAnswer<Column, Cell, Masked>[],
  places: readonly (readonly number[])[],
  aql: string,
  repeats: readonly (readonly number[] | undefined)[] = [],
) {
  const by = (answers[0]?.columns ?? []).filter((each) => !each.isMeasure);
  const measures: { place: number; column: Column; at: number }[] = [];
  const rows = new Map<string, { by: Cell[]; values: Map<number, Cell> }>();
  let added = false;
  // Those that add rows first, so that all of them are there to fill.
  const inTurn = [...answers.entries()].sort(
    ([a], [b]) =>
      Number(repeats[a] !== undefined) - Number(repeats[b] !== undefined) ||
      a - b,
  );
  for (const [turn, [index, answer]] of inTurn.entries()) {
    const { fields, records } = answer.result;
    const own = answer.columns.filter((each) => each.isMeasure);
    const keys = by.map(({ name }) => fields.indexOf(name));
    if (
      answer.has_more ||
      answer.next_cursor !== null ||
      own.length !== places[index]?.length ||
      own.length + by.length !== answer.columns.length ||
      [...keys, ...own.map(({ name }) => fields.indexOf(name))].includes(-1) ||
      answer.masked_fields?.some(({ field }) =>
        by.some(({ name }) => name === field),
      )
    )
      return undefined;
    const found = own.map((column, at) => ({
      place: places[index]?.[at] ?? 0,
      column,
      at: fields.indexOf(column.name),
    }));
    measures.push(...found);
    const splitBy = repeats[index];
    if (splitBy !== undefined) {
      const totals = new Map<string, readonly Cell[]>();
      for (const record of records) {
        const key = JSON.stringify(splitBy.map((at) => record[keys[at] ?? -1]));
        const total = totals.get(key) ?? record;
        // Another breakdown splits it after all.
        if (found.some(({ at }) => total[at] !== record[at])) return undefined;
        totals.set(key, total);
      }
      for (const row of rows.values()) {
        const key = JSON.stringify(splitBy.map((at) => row.by[at]));
        for (const { place, at } of found)
          row.values.set(place, totals.get(key)?.[at] as Cell);
      }
      continue;
    }
    const seen = new Set<string>();
    for (const record of records) {
      const values = keys.map((at) => record[at] as Cell);
      const key = JSON.stringify(values);
      if (seen.has(key)) return undefined;
      seen.add(key);
      let row = rows.get(key);
      if (!row) {
        rows.set(key, (row = { by: values, values: new Map() }));
        added ||= turn > 0;
      }
      for (const { place, at } of found)
        row.values.set(place, record[at] as Cell);
    }
  }
  measures.sort((a, b) => a.place - b.place);
  const columns = [...by, ...measures.map(({ column }) => column)];
  const records = [...rows.values()].map((row): (Cell | null)[] => [
    ...row.by,
    ...measures.map(({ place }) => row.values.get(place) ?? null),
  ]);
  const sorts = sortsOf(columns, aql);
  // The first of them is sorted by its breakdowns already. Rows only a later
  // one holds are not, and none of them is sorted by a measure.
  if (added || sorts.some(({ at }) => at >= by.length))
    records.sort(
      inOrder(columns, [...sorts, ...by.map((_, at) => ({ at, sign: 1 }))]),
    );
  const masked = answers.flatMap(({ masked_fields }) => masked_fields ?? []);
  return {
    columns,
    result: { fields: columns.map(({ name }) => name), records },
    ...(masked.length > 0 && { masked_fields: masked }),
  };
}

type Sort = { at: number; sign: number };

/** How the question sorts, by the places of its columns. */
const sortsOf = (columns: readonly ApartColumn[], aql: string): Sort[] =>
  [
    ...(/\bsorts \{ ([^{}]*) \}/.exec(aql)?.[1] ?? "").matchAll(
      /(?:^|, )(\w+) (asc|desc)\b/g,
    ),
  ].flatMap(([, name, way]) => {
    const at = columns.findIndex((each) => each.name === name);
    return at < 0 ? [] : [{ at, sign: way === "desc" ? -1 : 1 }];
  });

/** Rows by these sorts in turn, numbers as numbers and no value last. */
function inOrder(columns: readonly ApartColumn[], sorts: readonly Sort[]) {
  return (a: readonly unknown[], b: readonly unknown[]) => {
    for (const { at, sign } of sorts) {
      const [left, right] = [a[at], b[at]];
      if (left === right) continue;
      if (left === null) return 1;
      if (right === null) return -1;
      const column = columns[at];
      const apart =
        column?.isMeasure || column?.semantic_type === "number"
          ? Number(left) - Number(right)
          : Number.NaN;
      const way = Number.isNaN(apart)
        ? String(left) < String(right)
          ? -1
          : 1
        : apart;
      if (way !== 0) return way * sign;
    }
    return 0;
  };
}
