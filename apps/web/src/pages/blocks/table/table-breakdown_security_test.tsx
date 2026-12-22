import { act, useEffect } from "react";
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

/** What a drawn table hands its script, each time it draws. */
const drawn = vi.hoisted(() => ({
  given: [] as Record<string, unknown>[],
  quiet: false,
}));
type Drawing = Record<string, unknown> & {
  script: string;
  onListening: (listens: boolean) => void;
};
vi.mock("../drawn-marks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../drawn-marks")>()),
  // Says what the frame says of its script, unless the test says it itself.
  DrawnMarks(props: Drawing) {
    drawn.given.push(props);
    const { script, onListening } = props;
    useEffect(() => {
      if (!drawn.quiet) onListening(script.includes("mb.onData"));
    }, [script, onListening]);
    return <div data-drawn />;
  },
}));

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

/** The table's answer for a reader who may not see net sales. */
const WITHHELD = {
  ...answer(
    ["category", "customers", "rating"],
    [
      ["Footwear", 12, 4.5],
      ["Bags", 5, 4],
    ],
  ),
  table_layout: {
    dataset: "shop",
    key: "products.category",
    fields: [
      { name: "products.category", alias: "category" },
      { name: "customers", alias: "customers" },
      { name: "rating", alias: "rating" },
    ],
    withheld: [
      {
        dataset: "shop",
        name: "net_sales",
        error: {
          status: 403,
          code: "masked_field_use",
          message: "Withheld",
          value: "supplier_terms",
        },
      },
    ],
  },
};

it("hands a drawing no value withheld from the reader: not in its rows, totals, parts, CSV or sort", async () => {
  drawn.given.length = 0;
  // Sent beside what was asked, as a careless server might.
  const SECRET = 987654;
  served.table = WITHHELD;
  served.total = answer(
    ["customers", "rating", "net_sales"],
    [[17, 4.3, SECRET]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Footwear", "Sneakers", SECRET, 6, 4.1],
      ["Footwear", "Boots", SECRET, 9, 4.8],
    ]),
  });
  const told = (label: string) => ({ label, text: `What ${label} counts.` });
  await open(
    "?table.0.0.open=Footwear&table.0.0.sort=net_sales",
    {
      ...TABLE,
      totals: true,
      draw: "bars",
      code: { text: "draw(Anfra.block); mb.onData(draw);" },
    },
    {
      descriptions: {
        viewer: "person:viewer",
        metrics: {
          "shop.net_sales": told("Net sales"),
          "shop.customers": told("Customers"),
        },
        dimensions: {},
      },
    },
  );
  type Given = {
    data: {
      rows: Record<string, unknown>[];
      totals: Record<string, unknown>;
      parts: Record<string, Record<string, unknown>[]>;
      columns: { name: string }[];
      withheld: unknown;
      csv: string;
      formats: object;
      types: object;
      tags: object;
    };
    chosen: Record<string, unknown>;
    choices: Record<string, { options: { value: string }[] }>;
    figures: { formats: object; meanings: object };
    choose: (name: string, value: unknown) => string | undefined;
  };
  const { data, chosen, choices, figures, choose } = drawn.given.at(
    -1,
  ) as unknown as Given;
  expect(data.rows).toHaveLength(2);
  expect(data.totals).toMatchObject({ customers: 17 });
  expect(data.parts.Footwear).toHaveLength(2);
  for (const held of [
    ...data.rows,
    data.totals,
    ...(data.parts.Footwear ?? []),
  ])
    expect(held).not.toHaveProperty("net_sales");
  expect(data.columns.map(({ name }) => name)).not.toContain("net_sales");
  // Nor how its numbers are written, what kind they are or what it means.
  expect(Object.keys(data.formats)).toEqual(["customers", "rating"]);
  expect(Object.keys(data.tags)).toEqual(["customers", "rating"]);
  expect(data.types).toHaveProperty("customers");
  expect(data.types).not.toHaveProperty("net_sales");
  expect(Object.keys(figures.formats)).toEqual(["customers", "rating"]);
  expect(Object.keys(figures.meanings)).toEqual(["customers"]);
  // Named, so the script never takes what is left for the whole.
  expect(data.withheld).toEqual([{ name: "net_sales", heading: "Net sales" }]);
  // Its column stays in the file, empty.
  const file = decodeURIComponent(data.csv);
  expect(file).toContain("category,net_sales,customers,rating");
  expect(file).toContain("Footwear,,12,4.5");
  expect(JSON.stringify(drawn.given)).not.toContain(String(SECRET));
  // The order of the rows would tell which is the larger.
  expect(chosen.sort).not.toBe("net_sales");
  expect(choices.sort?.options.map(({ value }) => value)).toEqual([
    "products.category",
    "customers",
    "rating",
  ]);
  expect(choose("sort", "net_sales")).toBe(
    '"net_sales" is not one of the values sort takes.',
  );
  expect(served.queries.every(({ aql }) => !aql.includes("net_sales"))).toBe(
    true,
  );
});

it("refuses a script that does not listen a table with a withheld number, as it knows nothing of one", async () => {
  drawn.given.length = 0;
  served.table = WITHHELD;
  const table = (text: string) => ({
    ...TABLE,
    draw: "bars",
    code: { text },
  });
  const refused = () =>
    document.querySelector("[data-block=table] [data-refusal]");
  await open("", table("draw(Anfra.block);"));
  // Not run at all, and an export fails on it.
  expect(drawn.given).toEqual([]);
  expect(refused()?.textContent).toContain(
    "This drawing needs a number you may not see.",
  );
  expect(refused()?.closest("[data-custom-settled=failed]")).not.toBeNull();
  close();

  // One that names mb.onData runs out of sight until its frame says so.
  drawn.quiet = true;
  try {
    await open("", table("draw(Anfra.block); mb.onData(draw);"));
    const drawing = () => document.querySelector("[data-drawn]");
    const unseen = () => drawing()?.closest(".invisible");
    expect(unseen()).not.toBeNull();
    expect(refused()).toBeNull();
    const { onListening } = drawn.given.at(-1) as Drawing;
    act(() => {
      onListening(false);
    });
    expect(refused()).not.toBeNull();
    expect(unseen()).not.toBeNull();
    act(() => {
      onListening(true);
    });
    expect(refused()).toBeNull();
    expect(unseen()).toBeNull();
    expect(
      document.querySelector("[data-drawn-withheld]")?.textContent,
    ).toContain("Net sales");
  } finally {
    drawn.quiet = false;
  }
});
