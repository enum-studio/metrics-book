import { joinApart } from "@metrics-book/charts";
import { ApiError } from "../api/client";
import type { QueryAnswer } from "./page-read";

/** Whether the api would answer some measures of this query wrong in one query. */
export const needsApart = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.kind === "measures_not_together";

/**
 * The query with one of its measures at a time. A block writes its measures
 * last among its fields, as `alias: name`, so they are found word for word.
 */
function oneByOne(
  aql: string,
  fields: readonly { name: string; alias: string }[],
) {
  const written = fields.map(({ name, alias }) => `${alias}: ${name}`);
  const block = (measures: readonly string[]) =>
    `measures { ${measures.join(", ")} }`;
  for (const at of written.keys()) {
    const measures = written.slice(at);
    const [before, after] = aql.split(block(measures));
    if (before !== undefined && after !== undefined)
      return measures.map((one) => `${before}${block([one])}${after}`);
  }
  return [];
}

/**
 * The answer to a query a block sends itself, its measures asked one by one
 * where one query would answer them wrong, as the page read does for a block it
 * plans. The refusal stands where their rows cannot be matched for sure.
 */
export async function askedApart(
  aql: string,
  fields: readonly { name: string; alias: string }[],
  ask: (aql: string) => Promise<QueryAnswer>,
): Promise<QueryAnswer> {
  try {
    return await ask(aql);
  } catch (error) {
    if (!needsApart(error)) throw error;
    const queries = oneByOne(aql, fields);
    const answers: QueryAnswer[] = [];
    if (queries.length > 1)
      for (const query of queries) answers.push(await ask(query));
    const [first] = answers;
    const whole = joinApart(
      answers,
      answers.map((_, at) => [at]),
      aql,
      answers.map(({ warnings }) =>
        warnings.some(({ code }) => code === "breakdown_not_applied"),
      ),
    );
    if (first === undefined || whole === undefined) throw error;
    return {
      ...first,
      ...whole,
      result_id: null,
      next_cursor: null,
      total_rows: whole.result.records.length,
      warnings: answers.flatMap(({ warnings }) => warnings),
      joined: true,
    };
  }
}
