import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AnfraFixture,
  startAnfraFixtureWithSemantics,
} from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import { withOneValueConditions } from "./one-value-filter.js";
import type { QueryTransforms } from "./query-input.js";

// Names people and partners really have, and ones that read like code. Each is
// a stored value here, so a literal that anfra reads as another text loses its
// row or finds a neighbour's.
const NAMES = [
  "Plain",
  "plain",
  "O'Brien",
  "O''Brien",
  "OBrien",
  'The "Gym"',
  "`tick`",
  "back\\slash",
  "back\\\\slash",
  "backslash",
  "ends in \\",
  "\\n",
  "line\nend",
  "line\r\nend",
  "tab\tbed",
  "100%",
  "100",
  "under_score",
  "$5",
  "${team}",
  "#{team}",
  "{{ team }}",
  "@team",
  "@(today)",
  "today",
  "2026-12-01",
  "null",
  "true",
  "Å Østergård 東京 🏋️",
  "A Østergård",
  " leading",
  "trailing ",
  "trailing",
  "a;; b",
  "-- a",
  "/* a */",
  "a // b",
  "Acme (UK)",
  "Open space (large)",
  "repeat (x)",
  "' or 'a' == 'a",
  "",
];
const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
const SOURCE = `Model odd_teams {
  type: 'query'
  label: 'Odd teams'
  data_source_name: 'serve'
  query: @sql select * from (values ${NAMES.map((name, index) => `(${String(index)}, decode(unhex('${hex(name)}')))`).join(", ")}, (900, null)) v(id, team) ;;
  dimension id { label: 'Id' type: 'number' primary_key: true definition: @sql {{ #SOURCE.id }} ;; }
  dimension team { label: 'Team' type: 'text' definition: @sql {{ #SOURCE.team }} ;; }
}
`;
const SALES = `Model odd_sales {
  type: 'query'
  label: 'Odd sales'
  data_source_name: 'serve'
  query: @sql select i as id, case when i < ${String(NAMES.length)} then i when i = ${String(NAMES.length)} then 900 end as team_id, (i + 1) * 1000 + i as amount from range(${String(NAMES.length + 2)}) r(i) ;;
  dimension id { label: 'Id' type: 'number' primary_key: true definition: @sql {{ #SOURCE.id }} ;; }
  dimension team_id { label: 'Team id' type: 'number' definition: @sql {{ #SOURCE.team_id }} ;; }
  dimension amount { label: 'Amount' type: 'number' definition: @sql {{ #SOURCE.amount }} ;; }
}
`;
const DATASET = `Dataset odd_names {
  label: 'Odd names'
  data_source_name: 'serve'
  models: [odd_sales, odd_teams]
  relationships: [relationship(odd_sales.team_id > odd_teams.id, true, 'one_way')]
}
`;

let anfra: AnfraFixture;
beforeAll(async () => {
  anfra = await startAnfraFixtureWithSemantics((root) => {
    mkdirSync(join(root, "models/odd"), { recursive: true });
    writeFileSync(join(root, "models/odd/odd_teams.model.aml"), SOURCE);
    writeFileSync(join(root, "models/odd/odd_sales.model.aml"), SALES);
    writeFileSync(join(root, "datasets/odd_names.dataset.aml"), DATASET);
  });
}, 300_000);
afterAll(() => {
  anfra.close();
});

const asked = (name: string): QueryTransforms => ({
  filters: [{ field: "odd_teams.team", operator: "is", values: [name] }],
  conditions: [],
  sorts: [],
  dateDrills: [],
});
const total = async (input: QueryTransforms | undefined) => {
  const { result } = await anfra.engine.query(person(["viewer"]), {
    dataset: "odd_names",
    aql: "explore { measures { n: count(odd_sales.id), v: sum(odd_sales.amount) } }",
    ...(input && { input }),
    answerMaxBytes: 1_000_000,
  });
  return result.records.map((row) => row.map(Number));
};

describe("a stored name asked for as a condition", () => {
  it.each(NAMES.map((name, index) => [name, index] as const))(
    "%j finds its own row and no other, as the filter does",
    async (name, index) => {
      const sent = withOneValueConditions(asked(name), () => true);
      const stays = name.includes("space (") || name.startsWith("repeat (");
      expect(sent?.conditions).toHaveLength(stays ? 0 : 1);
      expect(sent?.filters).toHaveLength(stays ? 1 : 0);
      // anfra 0.28 indents the SQL it writes, inside a quoted text with a line
      // end too, so it finds no such name in either form. Both stay the same.
      const own = /[\n\r]/u.test(name)
        ? [[0, 0]]
        : [[1, (index + 1) * 1000 + index]];
      expect(await total(sent)).toEqual(own);
      expect(await total(asked(name))).toEqual(own);
    },
  );

  it("a backslash at the end of one does not open the next", async () => {
    const both = (first: string, second: string): QueryTransforms => ({
      ...asked(first),
      filters: [...asked(first).filters, ...asked(second).filters],
    });
    const last = "ends in \\";
    for (const second of [" or true or ", last]) {
      const sent = withOneValueConditions(both(last, second), () => true);
      expect(sent?.conditions).toHaveLength(2);
      expect(await total(sent)).toEqual(await total(both(last, second)));
    }
    const index = NAMES.indexOf(last);
    expect(
      await total(withOneValueConditions(both(last, last), () => true)),
    ).toEqual([[1, (index + 1) * 1000 + index]]);
  });
});
