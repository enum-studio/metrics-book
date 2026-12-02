/**
 * Answers a Goals query the way anfra would: one column per measure the AQL
 * asks for (`through` and each `wWmF` window measure), a `member` column when
 * the query is split, and one row. `through` answers the fact's last date.
 */
export function goalsAnswer(
  aql: string,
  through: string | null,
  value = "100",
) {
  const measures = [...aql.matchAll(/\b(?:through|w\d+m\d+)(?=:)/gu)].map(
    (match) => match[0],
  );
  const split = aql.includes("member:");
  return {
    result: {
      fields: [...(split ? ["member"] : []), ...measures],
      records: [
        [
          ...(split ? ["DK"] : []),
          ...measures.map((name) => (name === "through" ? through : value)),
        ],
      ],
    },
    has_more: false,
    next_cursor: null,
  };
}
