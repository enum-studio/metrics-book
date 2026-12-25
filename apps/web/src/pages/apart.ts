import { joinApart } from "@metrics-book/charts";
import { ApiError } from "../api/client";
import type { QueryAnswer } from "./page-read";

/** Whether the api would answer some measures of this query wrong in one query. */
export const needsApart = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.kind === "measures_not_together";

type Field = { name: string; alias: string };

/**
 * The query with these of its measures at a time, by their places. A block
 * writes its measures last among its fields, as `alias: name`, so they are
 * found word for word.
 */
function inGroups(
  aql: string,
  fields: readonly Field[],
  groups: readonly (readonly number[])[],
) {
  const measures = fields.slice(fields.length - groups.flat().length);
  const block = (some: readonly Field[]) =>
    `measures { ${some.map(({ name, alias }) => `${alias}: ${name}`).join(", ")} }`;
  const [before, after, more] = aql.split(block(measures));
  if (before === undefined || after === undefined || more !== undefined)
    return [];
  return groups.map((places) => {
    const some = places.flatMap((at) => measures[at] ?? []);
    return { aql: `${before}${block(some)}${after}`, fields: some };
  });
}

/**
 * The answer to a query a block sends itself, asked in the queries the refusal
 * names where one query would answer some of its measures wrong, as the page
 * read does for a block it plans. The refusal stands where their rows cannot
 * be matched for sure.
 */
export async function askedApart(
  aql: string,
  fields: readonly Field[],
  ask: (aql: string) => Promise<QueryAnswer>,
): Promise<QueryAnswer> {
  try {
    return await ask(aql);
  } catch (error) {
    if (!needsApart(error)) throw error;
    const apart = error.detail?.apart ?? [];
    const places = apart.map((each) => each.places);
    const answers: QueryAnswer[] = [];
    // One of them may be refused too: the engine joins its lists anew.
    for (const part of inGroups(aql, fields, places))
      answers.push(await askedApart(part.aql, part.fields, ask));
    const [first] = answers;
    const whole =
      first &&
      joinApart(
        answers,
        places,
        aql,
        apart.map(({ repeats }) => repeats),
      );
    if (first === undefined || whole === undefined) throw error;
    const warnings = new Map(
      answers.flatMap((answer) =>
        answer.warnings.map((each) => [JSON.stringify(each), each] as const),
      ),
    );
    return {
      ...first,
      ...whole,
      result_id: null,
      next_cursor: null,
      total_rows: whole.result.records.length,
      warnings: [...warnings.values()],
      joined: true,
    };
  }
}
