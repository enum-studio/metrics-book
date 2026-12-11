import { expect, test } from "vitest";
import { wideAqlTexts } from "./aql-literals.js";
import { inputAqlTexts, queryTransforms } from "./query-input.js";

const long = "x".repeat(5000);
const base = { filters: [], conditions: [], sorts: [], dateDrills: [] };

function scan(input: Record<string, unknown>) {
  return wideAqlTexts(
    inputAqlTexts(queryTransforms.parse({ ...base, ...input })),
  );
}

// One case per raw AQL field of the structured input.
const FIELDS = [
  [
    "conditions[].expr",
    { conditions: [{ expr: `a == '${long}'` }] },
    "input.conditions[0].expr",
  ],
  [
    "filters[].field",
    { filters: [{ field: "repeat('a', 9)", operator: "=", values: ["x"] }] },
    "input.filters[0].field",
  ],
  [
    "filters[].operator",
    { filters: [{ field: "a", operator: "space(9)", values: ["x"] }] },
    "input.filters[0].operator",
  ],
  [
    "filters[].modifier",
    {
      filters: [
        { field: "a", operator: "=", values: ["x"], modifier: "lpad (1)" },
      ],
    },
    "input.filters[0].modifier",
  ],
  [
    "filters[].aggregation",
    {
      filters: [
        { field: "a", operator: "=", values: ["x"], aggregation: "rpad(1)" },
      ],
    },
    "input.filters[0].aggregation",
  ],
  [
    "sorts[].field",
    { sorts: [{ field: "repeat('a', 9)", direction: "asc" }] },
    "input.sorts[0].field",
  ],
  [
    "dateDrills[].field",
    { dateDrills: [{ field: "repeat('a', 9)", grain: "month" }] },
    "input.dateDrills[0].field",
  ],
  [
    "dateDrills[].grain",
    { dateDrills: [{ field: "a", grain: "space(9)" }] },
    "input.dateDrills[0].grain",
  ],
] as const;

test.each(FIELDS)(
  "a wide constant or pad call in %s is refused",
  (_, input, field) => {
    expect(scan(input)).toMatchObject({ field });
  },
);

test("every string field of the schema is read, so a new one cannot skip the scan", () => {
  const input = queryTransforms.parse({
    filters: [
      {
        field: "f",
        operator: "o",
        values: ["v"],
        modifier: "m",
        aggregation: "g",
      },
    ],
    conditions: [{ expr: "e" }],
    sorts: [{ field: "s", direction: "desc" }],
    dateDrills: [{ field: "d", grain: "r" }],
  });
  expect(inputAqlTexts(input).map(({ text }) => text)).toEqual([
    "f",
    "o",
    "m",
    "g",
    "e",
    "s",
    "d",
    "r",
  ]);
});

test("a filter's values are data: quotes, long text and plain words pass", () => {
  expect(
    scan({
      filters: [
        {
          field: "customers.name",
          operator: "=",
          values: [
            "O'Brien",
            "Open space (large)",
            "repeat (x)",
            long.repeat(19),
          ],
        },
      ],
    }),
  ).toBeUndefined();
});
