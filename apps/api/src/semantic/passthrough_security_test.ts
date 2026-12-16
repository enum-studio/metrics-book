import { describe, expect, it } from "vitest";
import { passthroughCall } from "./passthrough.js";

// Fix 3g: anfra's SQL passthrough functions paste native SQL into the plan,
// the one door every masking-checker hole since 3a came in through. The
// query service refuses caller AQL that names one while a tag is masked; this
// proves the scan finds each one wherever the caller can put it.
const orders = "fct_orders_base__orders";
const TEN = [
  "Sql_Text",
  "SQL_NUMBER",
  "sql_Date",
  "Sql_DateTime",
  "sQl_TrueFalse",
  "Agg_Text",
  "AGG_NUMBER",
  "agg_Date",
  "Agg_DateTime",
  "aGg_TrueFalse",
];

describe("the passthrough scan", () => {
  it("finds the P-C1 call in caller AQL", () => {
    const aql = `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', sql_text('concat', sql_text('COLUMNS','^customer_id$'), ${orders}.shipping_country_code), 'c_1') } }`;
    expect(passthroughCall(aql)).toEqual({
      field: "aql",
      name: "sql_truefalse",
    });
  });
  it.each(TEN)("finds %s in any case", (fn) => {
    expect(
      passthroughCall(
        `explore { dimensions { k: ${fn}('upper', ${orders}.shipping_country_code) } }`,
      ),
    ).toEqual({ field: "aql", name: fn.toLowerCase() });
  });
  it("finds ai_ functions and calls inside string literals", () => {
    for (const [aql, name] of [
      [
        `explore { dimensions { k: AI_Complete('m', ${orders}.order_id) } }`,
        "ai_complete",
      ],
      [
        `explore { dimensions { k: ${orders}.order_id } filters { ${orders}.order_id == 'sql_text' } }`,
        "sql_text",
      ],
      [
        `explore { dimensions { k: x.agg_number ( 'sum' , 1 ) } }`,
        "agg_number",
      ],
    ] as const)
      expect(passthroughCall(aql)).toEqual({ field: "aql", name });
  });
  // Security L1: anfra's `params { }` operators glue to a value, so the name
  // may follow a letter or a digit.
  it("finds a call glued to a prefix", () => {
    for (const glued of ["issql_text", "1sql_text", "inagg_number"])
      expect(
        passthroughCall(`explore { params { m.p ${glued}('COLUMNS', 'x') } }`),
      ).toEqual({ field: "aql", name: glued.replace(/^(is|1|in)/, "") });
  });
  it("needs a call for ai_ and leaves a field named ai_score alone", () => {
    expect(
      passthroughCall(
        `explore { dimensions { k: ${orders}.ai_score } filters { ${orders}.ai_score > 1 } }`,
      ),
    ).toBeUndefined();
    expect(
      passthroughCall(`explore { dimensions { k: ai_complete ('m', 1) } }`),
    ).toEqual({ field: "aql", name: "ai_complete" });
  });
  it("finds a call anywhere in the query input", () => {
    const aql = `explore { dimensions { k: ${orders}.shipping_country_code } }`;
    const call = `sql_text('COLUMNS', '^customer_id$')`;
    const empty = { filters: [], conditions: [], sorts: [], dateDrills: [] };
    for (const [input, field] of [
      [
        {
          ...empty,
          filters: [{ field: call, operator: "is", values: ["c_1"] }],
        },
        "input.filters[0].field",
      ],
      [
        {
          ...empty,
          filters: [
            {
              field: `${orders}.order_id`,
              operator: "is",
              values: ["1", call],
            },
          ],
        },
        "input.filters[0].values[1]",
      ],
      [
        {
          ...empty,
          filters: [
            {
              or: [
                { filters: [{ field: call, operator: "is", values: ["c_1"] }] },
              ],
            },
          ],
        },
        "input.filters[0].or[0].filters[0].field",
      ],
      [
        {
          ...empty,
          conditions: [{ expr: `sql_truefalse('starts_with', ${call}, 'c')` }],
        },
        "input.conditions[0].expr",
      ],
      [
        { ...empty, sorts: [{ field: call, direction: "asc" }] },
        "input.sorts[0].field",
      ],
      [
        { ...empty, dateDrills: [{ field: call, grain: "year" }] },
        "input.dateDrills[0].field",
      ],
    ] as const)
      expect(passthroughCall(aql, input)).toMatchObject({ field });
  });
  it("leaves AQL that names no passthrough function alone", () => {
    for (const aql of [
      `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`,
      `explore { dimensions { k: lower(${orders}.sql_texts) } measures { n: sum(${orders}.my_agg_numbers) } filters { ${orders}.ai_score > 1 } }`,
    ])
      expect(
        passthroughCall(aql, {
          filters: [
            { field: `${orders}.order_id`, operator: "is", values: ["1"] },
          ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        }),
      ).toBeUndefined();
  });
});
