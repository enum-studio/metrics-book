import { expect, it, vi } from "vitest";
import { meQuery } from "../../../shell/theme";
import { close } from "../../test-open";
import { notes, open, rows, TABLE } from "./test-breakdown";
import { answer, parts, PARTS, served } from "./test-breakdown-client";

vi.mock("../../../api/client", async (importOriginal) =>
  (await import("./test-breakdown-client")).breakdownClient(
    await importOriginal<typeof import("../../../api/client")>(),
  ),
);

const OPEN = "?table.0.0.open=Footwear&table.0.0.open=Bags";

it("shows the refusal alone where the finer dimension is masked for the reader", async () => {
  served.answer = () => ({
    status: 403,
    body: {
      error: "masked_field_use",
      message: "products.sub_category is masked for you.",
    },
  });
  await open(OPEN);
  expect(rows().map(([name]) => name)).toEqual([
    "Footwear",
    "products.sub_category is masked for you.",
    "Bags",
    "products.sub_category is masked for you.",
  ]);
  // Neither a count of the parts nor a difference, which would be a total.
  expect(document.querySelector(".data-part")).toBeNull();
  expect(notes()).toEqual([]);
});

it("tells the reader of a public demo that parts are refused, and not why", async () => {
  const REFUSED = "Parts by sub category cannot be shown.";
  const LIMIT = "The result exceeds the public demo's byte allowance.";
  for (const [status, error, message, said] of [
    [403, "masked_field_use", "products.sub_category is masked.", REFUSED],
    [403, "policy_tags.lineage_untagged", "sub_category is locked.", REFUSED],
    [400, "engine_query_failed", "No field sub_category.", REFUSED],
    [400, "demo_result_too_large", LIMIT, LIMIT],
  ] as const) {
    served.answer = () => ({ status, body: { error, message } });
    await open(
      OPEN,
      undefined,
      {},
      (client) => {
        client.setQueryData(meQuery.queryKey, {
          kind: "anonymous",
          id: "anonymous",
          name: "Public demo",
          email: "",
          may_admin: false,
          access_version: "v1",
          theme: "system",
        });
      },
      "anonymous",
    );
    expect(rows()[1]?.[0]).toBe(said);
    expect(document.body.textContent).not.toContain("sub_category");
    expect(document.body.textContent).not.toContain("Try again");
    close();
  }
});

it("leaves a withheld column out of the part read, and says nothing of it", async () => {
  served.table = {
    ...answer(
      ["category", "customers"],
      [
        ["Footwear", 12],
        ["Bags", 5],
      ],
    ),
    table_layout: {
      dataset: "shop",
      key: "products.category",
      fields: [
        { name: "products.category", alias: "category" },
        { name: "customers", alias: "customers" },
      ],
      withheld: ["net_sales", "rating"].map((name) => ({
        dataset: "shop",
        name,
        error: { status: 403, code: "masked_field_use", message: "Withheld" },
      })),
    },
  };
  served.answer = () => ({
    status: 200,
    body: answer(
      ["category", "sub_category", "customers"],
      [
        ["Footwear", "Sneakers", 6],
        ["Footwear", "Boots", 9],
      ],
    ),
  });
  await open("?table.0.0.open=Footwear");
  expect(served.queries).toHaveLength(1);
  expect(served.queries[0]?.aql).toContain("measures { customers: customers }");
  expect(served.queries[0]?.aql).not.toMatch(/rating|net_sales: /u);
  expect(document.querySelectorAll(".data-part")).toHaveLength(2);
  expect(notes()).toEqual([
    "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
  ]);
});

it("does not name a withheld column whose parts would overlap", async () => {
  served.table = {
    ...answer(["category", "net_sales"], [["Footwear", 12]]),
    table_layout: {
      dataset: "shop",
      key: "products.category",
      fields: [
        { name: "products.category", alias: "category" },
        { name: "net_sales", alias: "net_sales" },
      ],
      withheld: ["customers", "rating"].map((name) => ({
        dataset: "shop",
        name,
        error: { status: 403, code: "masked_field_use", message: "Withheld" },
      })),
    },
  };
  served.answer = () => ({
    status: 200,
    body: answer(
      ["category", "sub_category", "net_sales"],
      [
        ["Footwear", "Sneakers", 5],
        ["Footwear", "Boots", 7],
      ],
    ),
  });
  await open("?table.0.0.open=Footwear");
  expect(document.querySelectorAll(".data-part")).toHaveLength(2);
  expect(notes()).toEqual([]);
});

it("reads no withheld column when it reads the rows again", async () => {
  served.table = {
    ...answer(["category", "net_sales"], [["Footwear", 13]]),
    table_layout: {
      dataset: "shop",
      key: "products.category",
      fields: [
        { name: "products.category", alias: "category" },
        { name: "net_sales", alias: "net_sales" },
      ],
      withheld: ["customers", "rating"].map((name) => ({
        dataset: "shop",
        name,
        error: { status: 403, code: "masked_field_use", message: "Withheld" },
      })),
    },
  };
  served.answer = () => ({
    status: 200,
    body: answer(
      ["category", "sub_category", "net_sales"],
      [["Footwear", "Boots", 7]],
    ),
  });
  await open("?table.0.0.open=Footwear");
  expect(served.rereads).toHaveLength(1);
  expect(served.rereads[0]?.aql).toContain("measures { net_sales: net_sales }");
  expect(served.rereads[0]?.aql).not.toMatch(/customers|rating/u);
  expect(notes()).toEqual([
    "Does not add up: the parts make 7 in Net sales, not 13.",
  ]);
});

it("places no part where the row key is masked to a value rows share", async () => {
  served.answer = () => ({
    status: 200,
    body: {
      ...(parts().body as object),
      masked_fields: [{ field: "category", mask: "constant", tag: "private" }],
    },
  });
  await open(OPEN);
  expect(document.querySelector(".data-part")).toBeNull();
  expect(rows()[1]?.[0]).toContain("row key is masked for you");
});

it("reads the parts under the page's filters and its entity, and names no row to the server", async () => {
  await open(`${OPEN}&country=DK`, TABLE, {
    parameter: { name: "account", dimension: "shop.id", value: "b" },
  });
  const [query] = served.queries;
  expect(query?.input.filters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: "partners.country", values: ["DK"] }),
      expect.objectContaining({ field: "shop.id", values: ["b"] }),
    ]),
  );
  expect(JSON.stringify(query)).not.toMatch(/Footwear|Bags/u);
  // The bags miss a sale, so the rows are read again, under the same limits.
  expect(served.rereads).toHaveLength(1);
  expect(served.rereads[0]?.input.filters).toEqual(query?.input.filters);
  expect(JSON.stringify(served.rereads)).not.toMatch(/Footwear|Bags/u);
});

it("holds an anonymous reader's parts to the public demo's rows", async () => {
  served.answer = ({ limit }) => ({
    status: 200,
    body: answer(
      PARTS,
      Array.from({ length: limit }, (_, at) => [
        "Footwear",
        String(at),
        1,
        1,
        1,
      ]),
    ),
  });
  await open(
    "?table.0.0.open=Footwear",
    TABLE,
    {},
    (client) => {
      client.setQueryData(meQuery.queryKey, {
        kind: "anonymous",
        id: "anonymous",
        name: "Public demo",
        email: "",
        may_admin: false,
        access_version: "v1",
        theme: "system",
      });
    },
    "anonymous",
  );
  expect(served.queries[0]?.limit).toBe(2001);
  expect(document.querySelector(".data-part")).toBeNull();
  expect(rows()[1]?.[0]).toMatch(/^There are too many parts/u);
});
