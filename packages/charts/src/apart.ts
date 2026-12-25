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
 * `aql` how it sorts, which here may be by breakdowns alone. Undefined where
 * the rows cannot be matched for sure: an answer is cut, a breakdown is masked
 * for this reader, or two rows of one answer read the same. An answer that
 * only `repeats` a total fills the others' rows and adds none, as in one query.
 */
export function joinApart<
  Column extends ApartColumn,
  Cell,
  Masked extends { field: string },
>(
  answers: readonly ApartAnswer<Column, Cell, Masked>[],
  places: readonly (readonly number[])[],
  aql: string,
  repeats: readonly boolean[] = [],
) {
  const adds = answers.map((_, at) => !repeats[at]);
  if (!adds.includes(true)) adds.fill(true);
  const by = (answers[0]?.columns ?? []).filter((each) => !each.isMeasure);
  const measures: { place: number; column: Column; at: number }[] = [];
  const rows = new Map<string, { by: Cell[]; values: Map<number, Cell> }>();
  let added = false;
  // Those that add rows first, so that all of them are there to fill.
  const inTurn = [...answers.entries()].sort(
    ([a], [b]) => Number(adds[b]) - Number(adds[a]) || a - b,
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
    const seen = new Set<string>();
    for (const record of records) {
      const values = keys.map((at) => record[at] as Cell);
      const key = JSON.stringify(values);
      if (seen.has(key)) return undefined;
      seen.add(key);
      let row = rows.get(key);
      if (!row) {
        if (!adds[index]) continue;
        rows.set(key, (row = { by: values, values: new Map() }));
        added ||= turn > 0;
      }
      for (const { place, at } of found)
        row.values.set(place, record[at] as Cell);
    }
  }
  measures.sort((a, b) => a.place - b.place);
  const all = [...rows.values()];
  // The first of them is sorted already; rows only a later one holds are not.
  if (added) all.sort(inOrder(by, aql));
  const masked = answers.flatMap(({ masked_fields }) => masked_fields ?? []);
  return {
    columns: [...by, ...measures.map(({ column }) => column)],
    result: {
      fields: [...by, ...measures.map(({ column }) => column)].map(
        ({ name }) => name,
      ),
      records: all.map((row): (Cell | null)[] => [
        ...row.by,
        ...measures.map(({ place }) => row.values.get(place) ?? null),
      ]),
    },
    ...(masked.length > 0 && { masked_fields: masked }),
  };
}

/** By the breakdowns as the question sorts them, then upwards, no value last. */
function inOrder(by: readonly ApartColumn[], aql: string) {
  const sorts = /\bsorts \{ ([^{}]*) \}/.exec(aql)?.[1] ?? "";
  const asked = [...sorts.matchAll(/(?:^|, )(\w+) (asc|desc)\b/g)].flatMap(
    ([, name, way]) => {
      const at = by.findIndex((each) => each.name === name);
      return at < 0 ? [] : [{ at, sign: way === "desc" ? -1 : 1 }];
    },
  );
  const order = [...asked, ...by.map((_, at) => ({ at, sign: 1 }))];
  return (a: { by: unknown[] }, b: { by: unknown[] }) => {
    for (const { at, sign } of order) {
      const [left, right] = [a.by[at], b.by[at]];
      if (left === right) continue;
      if (left === null) return 1;
      if (right === null) return -1;
      const way =
        by[at]?.semantic_type === "number"
          ? Number(left) - Number(right)
          : String(left) < String(right)
            ? -1
            : 1;
      if (way !== 0) return way * sign;
    }
    return 0;
  };
}
