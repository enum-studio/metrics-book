import { joinApart } from "@metrics-book/charts";
import type { QueryAnswer } from "./query.js";
import {
  ServiceError,
  type ApartGroup,
  type RefusalDetail,
} from "./service-error.js";

export type ApartQuery = ApartGroup & { aql: string };

/**
 * The refusal of a query whose measures answer right only apart
 * (docs/decisions/semantic.md). It holds the queries to ask instead, none
 * where the query's text cannot be taken apart.
 */
export class MeasuresApart extends ServiceError {
  constructor(
    message: string,
    detail: RefusalDetail,
    readonly queries: readonly ApartQuery[],
  ) {
    super(400, "measures_not_together", message, undefined, {
      ...detail,
      ...(queries.length > 0 && {
        apart: queries.map(({ places, repeats }) => ({ places, repeats })),
      }),
    });
  }
}

type Answer = QueryAnswer<string | null> & {
  /** Put together from several queries, so no stored result holds it whole. */
  joined?: true;
};

/**
 * The answer to a query a page, a file or a goal builds, whose measures are
 * asked apart where one query would answer them wrong. Each is a governed
 * query of its own through `ask`: decided, masked, proved and recorded like any
 * other. `more` is told how many queries that adds, and may refuse them. Where
 * their rows cannot be matched for sure, the refusal stands.
 */
export async function answerApart(
  aql: string,
  ask: (aql: string) => Promise<Answer>,
  more?: (queries: number) => void,
): Promise<Answer> {
  try {
    return await ask(aql);
  } catch (error) {
    if (!(error instanceof MeasuresApart)) throw error;
    const { queries } = error;
    if (queries.length < 2) throw error;
    more?.(queries.length);
    const answers: Answer[] = [];
    // One after another: a read keeps to the lanes it has.
    for (const query of queries)
      answers.push(await answerApart(query.aql, ask, more));
    const [first] = answers;
    const whole = joinApart(
      answers,
      queries.map(({ places }) => places),
      aql,
      queries.map(({ repeats }) => repeats),
    );
    if (first === undefined || whole === undefined) throw error;
    const warnings = new Map(
      answers.flatMap((answer) =>
        answer.warnings.map((each) => [JSON.stringify(each), each] as const),
      ),
    );
    // The request it names is the first query's; every one has its own audit row.
    const answer: Answer = {
      ...first,
      ...whole,
      result_id: null,
      total_rows: whole.result.records.length,
      link: null,
      warnings: [...warnings.values()],
      joined: true,
    };
    delete answer.csv_status;
    return answer;
  }
}
