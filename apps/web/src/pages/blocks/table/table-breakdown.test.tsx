import { expect, it, vi } from "vitest";
import { close } from "../../test-open";
import { invalidateAnswers, watchVersion } from "../../../api/answer-cache";
import {
  button,
  notes,
  open,
  press,
  rows,
  settle,
  TABLE,
} from "./test-breakdown";
import { answer, parts, PARTS, served } from "./test-breakdown-client";

vi.mock("../../../api/client", async (importOriginal) =>
  (await import("./test-breakdown-client")).breakdownClient(
    await importOriginal<typeof import("../../../api/client")>(),
  ),
);

it("reads no part before a row is opened, then every row's at once", async () => {
  const { router } = await open();
  expect(rows().map(([name]) => name)).toEqual(["Footwear", "Bags"]);
  expect(served.queries).toEqual([]);

  await press("Show Footwear by sub category");
  expect(served.queries).toHaveLength(1);
  expect(served.queries[0]?.dataset).toBe("shop");
  expect(served.queries[0]?.aql).toMatch(
    /^explore \{ dimensions \{ category: products\.category, sub_category: products\.sub_category \} measures \{ net_sales: net_sales, customers: customers, rating: rating \} filters \{ orders\.ordered_at /u,
  );
  // The table opens on its first metric, largest first, and so do the parts.
  expect(rows().slice(0, 4)).toEqual([
    ["Footwear", "30", "12", "4.5"],
    ["Boots", "18", "9", "4.8"],
    ["Sneakers", "10", "6", "4.1"],
    ["No value", "2", "1", "–"],
  ]);
  const footwear = button("Hide Footwear by sub category");
  expect(footwear.ariaExpanded).toBe("true");
  expect(
    document.getElementById(footwear.getAttribute("aria-controls") ?? "")
      ?.ariaLabel,
  ).toBe("Footwear by sub category");
  expect(router.state.location.search).toMatchObject({
    "table.0.0.open": ["Footwear"],
  });

  await press("Show Bags by sub category");
  expect(served.queries).toHaveLength(1);
  await press("Hide Footwear by sub category");
  expect(rows().map(([name]) => name)).toEqual([
    "Footwear",
    "Bags",
    "Totes",
    expect.stringContaining("Does not add up"),
  ]);
});

it("reads the parts of a table with period: false without dates, as its rows", async () => {
  await open("?table.0.0.open=Footwear", { ...TABLE, period: false });
  expect(served.queries).toHaveLength(1);
  expect(served.queries[0]?.aql).toContain("products.sub_category");
  expect(served.queries[0]?.aql).not.toMatch(/filters|ordered_at/u);
});

it("says which parts overlap and which do not add up, never of a rate", async () => {
  const { router } = await open("?table.0.0.openall=1");
  expect(notes()).toEqual([
    "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
    "Does not add up: the parts make 7 in Net sales, not 8.",
  ]);
  await press("Hide Footwear by sub category");
  expect(rows().map(([name]) => name)).toEqual([
    "Footwear",
    "Bags",
    "Totes",
    expect.stringContaining("Does not add up"),
  ]);
  expect(router.state.location.search).toMatchObject({
    "table.0.0.openall": "1",
    "table.0.0.closed": ["Footwear"],
  });
  await press("Close all");
  expect(rows()).toHaveLength(2);
  expect(router.state.location.search).not.toHaveProperty(["table.0.0.closed"]);
});

it("writes an opened row's parts as its column is written", async () => {
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [["Footwear", 1_234_567, 12, 4.5]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Footwear", "Sneakers", 1_224_600, 6, 4.1],
      ["Footwear", "Boots", 9_867, 6, 4.8],
      ["Footwear", "Socks", 100, 1, 4.8],
    ]),
  });
  await open("?table.0.0.open=Footwear");
  const sales = [...document.querySelectorAll("tbody tr")].flatMap((row) => {
    const cell = row.querySelectorAll("th, td")[1];
    if (cell === undefined) return [];
    const full = cell.querySelector(".sr-only")?.textContent;
    const seen = cell.querySelector("[aria-hidden=true]") ?? cell;
    return [[seen.textContent.toLowerCase(), full]];
  });
  expect(sales).toEqual([
    ["1.23m", "1,234,567"],
    ["1.22m", "1,224,600"],
    ["9.87k", "9,867"],
    ["100", undefined],
  ]);
});

it("writes a difference the format would hide in whole digits", async () => {
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [["Footwear", "8558.004", 12, 4.5]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [
      ["Footwear", "Sneakers", "8000.001", 6, 4.1],
      ["Footwear", "Boots", "558.001", 9, 4.8],
    ]),
  });
  await open("?table.0.0.open=Footwear");
  expect(notes()).toContain(
    "Does not add up: the parts make 8558.002 in Net sales, not 8558.004.",
  );
});

it("reads the rows again before it says a difference, and says none after a publish", async () => {
  await open("?table.0.0.openall=1");
  expect(served.rereads).toHaveLength(1);
  expect(served.rereads[0]?.aql).toMatch(
    /^explore \{ dimensions \{ category: products\.category \} measures \{ net_sales: net_sales \} /u,
  );
  expect(notes()).toContain(
    "Does not add up: the parts make 7 in Net sales, not 8.",
  );
  close();

  // One sale was voided between the page's read and the opened row's.
  served.again = [
    ["Footwear", 30],
    ["Bags", 7],
  ];
  await open("?table.0.0.openall=1");
  expect(notes()).toEqual([
    "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
  ]);
  expect(document.querySelectorAll(".data-part")).toHaveLength(4);
});

it("asks for the version after such a publish, and not after a real difference", async () => {
  let stop: () => void = () => undefined;
  const watched = (search: string) =>
    open(search, TABLE, {}, (client) => {
      stop = watchVersion(client, "v1");
    });
  await watched("?table.0.0.open=Bags");
  const asked = served.versions;
  expect(notes()).toHaveLength(1);
  stop();
  close();

  served.versions = 0;
  served.again = [["Bags", 7]];
  await watched("?table.0.0.open=Bags");
  expect(notes()).toEqual([]);
  expect(served.versions).toBe(asked + 1);
  stop();
});

it("keeps the last parts while newer ones are read, and claims no difference", async () => {
  let reread = () => Promise.resolve();
  await open("?table.0.0.open=Bags", TABLE, {}, (client) => {
    reread = () => invalidateAnswers(client);
  });
  expect(notes()).toEqual([
    "Does not add up: the parts make 7 in Net sales, not 8.",
  ]);
  let arrive: (value: ReturnType<typeof parts>) => void = () => undefined;
  served.answer = () =>
    new Promise((resolve) => {
      arrive = resolve;
    });
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [["Bags", 9, 5, 4]],
  );
  void reread();
  await settle();
  expect(rows()).toEqual([
    ["Bags", "9", "5", "4"],
    ["Totes", "7", "5", "4"],
  ]);
  arrive({
    status: 200,
    body: answer(PARTS, [["Bags", "Totes", 9, 5, 4]]),
  });
  await settle();
  expect(rows().at(-1)).toEqual(["Totes", "9", "5", "4"]);
  expect(notes()).toEqual([]);
});

it("shows no parts where two rows have one key", async () => {
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [
      ["Footwear", 10, 6, 4.1],
      ["Footwear", 20, 9, 4.8],
    ],
  );
  await open("?table.0.0.openall=1");
  expect(served.queries).toEqual([]);
  expect(document.querySelector(".data-part")).toBeNull();
  expect(rows()[1]?.[0]).toMatch(/^Several rows have the same key/u);
});

it("keeps the address short enough to send, the row opened last in it", async () => {
  const names = Array.from(
    { length: 12 },
    (_, at) => `${"\u0421".repeat(30)} ${String(at)}`,
  );
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    names.map((name) => [name, 1, 1, 4]),
  );
  const { router } = await open();
  for (const name of names) await press(`Show ${name} by sub category`);
  const { href, search } = router.state.location;
  expect(href.length).toBeLessThanOrEqual(1800);
  const kept = (search as Record<string, string[]>)["table.0.0.open"];
  expect(kept?.at(-1)).toBe(names.at(-1));
  expect(kept?.length).toBeGreaterThan(5);
});

it("says that a row with a number and no parts does not add up", async () => {
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [["Footwear", "Boots", 30, 12, 4.5]]),
  });
  await open("?table.0.0.open=Bags");
  expect(rows().map(([name]) => name)).toEqual([
    "Footwear",
    "Bags",
    "Does not add up: the parts make 0 in Net sales, not 8.",
    "Does not add up: the parts make 0 in Customers, not 5.",
  ]);
  close();

  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [["Bags", null, null, null]],
  );
  await open("?table.0.0.open=Bags");
  expect(rows()[1]).toEqual(["No parts by sub category in this period."]);
  close();
  await open("?table.0.0.open=Bags", { ...TABLE, period: false });
  expect(rows()[1]).toEqual(["No parts by sub category across all dates."]);
});

it("shows 50 parts and how many more, and adds up all of them", async () => {
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [["Footwear", 62, 1, 4]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(
      PARTS,
      Array.from({ length: 62 }, (_, at) => [
        "Footwear",
        `Style ${String(at)}`,
        1,
        1,
        4,
      ]),
    ),
  });
  await open("?table.0.0.open=Footwear");
  expect(document.querySelectorAll(".data-part")).toHaveLength(50);
  expect(document.querySelector("[data-parts-more]")?.textContent).toBe(
    "and 12 more",
  );
  expect(notes()).toEqual([
    "Parts by sub category overlap in Customers: they can add up to more than Footwear.",
  ]);
  expect(served.rereads).toEqual([]);
});

it("opens the row with no value on the screen alone, and closes it with the split", async () => {
  served.table = answer(
    ["category", "net_sales", "customers", "rating"],
    [[null, 2, 1, 4]],
  );
  served.answer = () => ({
    status: 200,
    body: answer(PARTS, [[null, "Sneakers", 2, 1, 4]]),
  });
  const split = {
    rows: "products.category",
    button: "Category",
    dataset: "shop",
  };
  const { router } = await open("", {
    ...TABLE,
    splits: [
      { ...split, breakdown: TABLE.breakdown },
      {
        rows: "products.sub_category",
        button: "Sub category",
        dataset: "shop",
        breakdown: { by: "products.category", kind: "one" },
      },
    ],
  });
  await press("Show No value by sub category");
  expect(rows().map(([name]) => name)).toEqual(["No value", "Sneakers"]);
  expect(router.state.location.search).toEqual({});
  await press("Sub category");
  expect(document.querySelector(".data-parts")).toBeNull();
  expect(served.queries).toHaveLength(1);
});

it("never adds up parts where a row has several values", async () => {
  await open("?table.0.0.open=Footwear&table.0.0.open=Bags", {
    ...TABLE,
    breakdown: { by: "products.sub_category", kind: "several" },
  });
  expect(notes()).toEqual([
    "Parts by sub category overlap: they can add up to more than Footwear.",
  ]);
});

it("shows a part's change, and keeps a part that fell to nothing", async () => {
  served.answer = ({ aql }) => ({
    status: 200,
    // The comparison reads the changing metric alone.
    body: aql.includes("customers")
      ? parts().body
      : answer(
          ["category", "sub_category", "net_sales"],
          [
            ["Footwear", "Sneakers", 5],
            ["Footwear", "Boots", 20],
            ["Footwear", "Sandals", 4],
            ["Bags", "Totes", 7],
          ],
        ),
  });
  served.comparison = [
    ["Footwear", 29],
    ["Bags", 7],
  ];
  await open("?table.0.0.open=Footwear", {
    ...TABLE,
    columns: [
      { metric: "net_sales", dataset: "shop", change: "number" },
      { metric: "customers", dataset: "shop" },
    ],
  });
  expect(served.queries).toHaveLength(2);
  const shown = rows().map((cells) => cells.map((cell) => cell.trim()));
  const part = (name: string) => shown.find(([first]) => first === name);
  expect(part("Sneakers")?.[2]).toContain("5");
  expect(part("Boots")?.[2]).toContain("2");
  expect(part("Sandals")?.[1]).toBe("0");
});

it("says why when the parts are more than one read holds, or did not come", async () => {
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
  await open("?table.0.0.openall=1");
  expect(rows()[1]?.[0]).toBe(
    "There are too many parts by sub category to read at once. Narrow the period or a filter.",
  );
  // One read serves the table, so with every row open it is said once.
  expect(rows()).toHaveLength(3);
  // No button names parts that are not on the page.
  for (const each of document.querySelectorAll("[aria-controls]"))
    expect(
      document.getElementById(each.getAttribute("aria-controls") ?? ""),
    ).not.toBeNull();
  expect(document.querySelector(".data-part")).toBeNull();
  close();

  await open("?table.0.0.openall=1", { ...TABLE, period: false });
  expect(rows()[1]?.[0]).toBe(
    "There are too many parts by sub category to read at once. Narrow a filter.",
  );
  close();

  served.answer = () => ({
    status: 503,
    body: { error: "busy", message: "Busy" },
  });
  await open("?table.0.0.open=Footwear");
  expect(rows()[1]?.[0]).toContain("These parts are not available right now.");
  served.answer = undefined;
  await press("Try again");
  expect(rows()[1]?.[0]).toBe("Boots");
  close();

  served.answer = () => {
    throw new TypeError("Failed to fetch");
  };
  await open("?table.0.0.open=Footwear");
  expect(rows()[1]?.[0]).toContain("These parts are not available right now.");
  served.answer = undefined;
  await press("Try again");
  expect(rows()[1]?.[0]).toBe("Boots");
});

it("a table without a breakdown has no button to open a row", async () => {
  await open("?table.0.0.open=Footwear&table.0.0.openall=1", {
    ...TABLE,
    breakdown: undefined,
  });
  expect(document.querySelector(".data-fold")).toBeNull();
  expect(rows()).toHaveLength(2);
  expect(document.querySelectorAll("tbody")).toHaveLength(1);
  expect(served.queries).toEqual([]);
});

it("marks a part whose value is a state", async () => {
  await open("", TABLE, {
    value_names: { "products.sub_category": { tones: { Boots: "watch" } } },
  });
  await press("Show Footwear by sub category");
  const marked = [...document.querySelectorAll(".data-part .value-tone")];
  expect(
    marked.map((each) => [each.textContent, each.getAttribute("data-tone")]),
  ).toEqual([["Boots", "watch"]]);
});

it("draws a part's name as something to read when its value has a description", async () => {
  await open("", TABLE, {
    value_names: {
      "products.sub_category": { descriptions: { Boots: "Ankle-high shoes." } },
    },
  });
  await press("Show Footwear by sub category");
  const described = [...document.querySelectorAll(".data-part .explained")];
  expect(described.map((each) => each.textContent)).toEqual(["Boots"]);
});
