import { expect, test } from "vitest";
import { wideAqlTexts } from "./aql-literals.js";
import {
  inputAqlTexts,
  MAX_GROUPED_PARTS,
  queryTransforms,
} from "./query-input.js";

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

test("an or filter takes groups of field filters, and nothing beside them", () => {
  const filter = { field: "orders.status", operator: "is", values: ["paid"] };
  const group = { filters: [filter, filter] };
  const accepts = (filters: unknown[]) =>
    queryTransforms.safeParse({ ...base, filters }).success;
  expect(accepts([filter, { or: [group, { filters: [filter] }] }])).toBe(true);
  for (const refused of [
    { or: [] },
    { or: [{ filters: [] }] },
    { or: [group, {}] },
    { or: [{ filters: [{ or: [group] }] }] },
    { or: [{ ...group, or: [group] }] },
    { ...filter, or: [group] },
    { or: [group], conditions: [] },
    { or: [{ filters: [{ ...filter, values: [17] }] }] },
    { or: Array.from({ length: 1001 }, () => group) },
  ])
    expect(accepts([refused]), JSON.stringify(refused).slice(0, 80)).toBe(
      false,
    );
});

test("a huge or is refused on its size, before the schema reads it", () => {
  const bad = { field: "a", operator: "is", values: Array(1000).fill(0) };
  const plain = { field: "a.b", operator: "is", values: ["x"] };
  // Each filter counts with its values, and each group counts too.
  const sized = (parts: number) => [
    {
      or: Array.from({ length: parts / 10 }, () => ({
        filters: [{ ...plain, values: Array(8).fill("x") }],
      })),
    },
  ];
  for (const filters of [
    [{ or: Array(510).fill({ filters: [bad] }) }],
    Array(3).fill({ or: Array(1000).fill({ filters: Array(100).fill({}) }) }),
    Array(300_000).fill({}),
    [...sized(MAX_GROUPED_PARTS), { or: [{ filters: [plain] }] }],
  ]) {
    const { error } = queryTransforms.safeParse({ ...base, filters });
    expect(error?.issues).toEqual([
      expect.objectContaining({
        path: ["filters"],
        message: expect.stringContaining("At most 100 filters") as string,
      }),
    ]);
  }
  expect(
    queryTransforms.safeParse({ ...base, filters: sized(MAX_GROUPED_PARTS) })
      .success,
  ).toBe(true);
});

test("a bad filter is named once, as the kind it was meant to be", () => {
  const issues = (filter: object) =>
    queryTransforms
      .safeParse({ ...base, filters: [filter, filter] })
      .error?.issues.map(({ path, message }) => [path.join("."), message]);
  expect(issues({ field: "a.b", values: [1, 2] })).toEqual([
    [
      "filters.0.operator",
      "Invalid input: expected string, received undefined",
    ],
  ]);
  expect(issues({ or: [{ filters: [{ field: "a.b", values: [] }] }] })).toEqual(
    [
      [
        "filters.0.or.0.filters.0.operator",
        "Invalid input: expected string, received undefined",
      ],
    ],
  );
});

test("every AQL field inside an or group is scanned at its own place", () => {
  const plain = { field: "a.b", operator: "is", values: ["x"] };
  for (const key of ["field", "operator", "modifier", "aggregation"])
    expect(
      scan({
        filters: [
          plain,
          {
            or: [
              { filters: [plain] },
              { filters: [plain, { ...plain, [key]: "space(9)" }] },
            ],
          },
        ],
      })?.field,
    ).toBe(`input.filters[1].or[1].filters[1].${key}`);
  expect(
    scan({
      filters: [{ or: [{ filters: [{ ...plain, values: ["repeat (x)"] }] }] }],
    }),
  ).toBeUndefined();
});
