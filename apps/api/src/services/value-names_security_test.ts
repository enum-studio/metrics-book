import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { createPageService } from "./pages.js";
import { readableValueNames } from "./value-names.js";

const names = { gift_card: "Gifts & Cards" };
const pages = {
  value_names: [
    { field: "products.category", datasets: ["sales", "returns"], names },
    { field: "channels.channel", datasets: ["sales"], key: true as const },
  ],
};
const rules = (...ruled: string[]) => ({
  rowRules: (dataset: string) =>
    ruled.includes(dataset)
      ? [{ field: "countries.country", attribute: "country" }]
      : [],
});

it("sends a field's names to a reader who may query a dataset that holds it", () => {
  expect(readableValueNames(pages, rules(), new Set(["sales"]))).toEqual({
    "products.category": { names },
    "channels.channel": { key: true },
  });
  expect(readableValueNames(pages, rules(), new Set(["stock"]))).toEqual({});
});

it("keeps the names when row rules may hide one of the values", () => {
  expect(readableValueNames(pages, rules("sales"), new Set(["sales"]))).toEqual(
    { "channels.channel": { key: true } },
  );
  // Another dataset shows every value of the field, but only to its readers.
  expect(
    readableValueNames(pages, rules("sales"), new Set(["sales", "returns"])),
  ).toHaveProperty(["products.category", "names"], names);
});

it("sends a field's order and tones only where its names would be sent", () => {
  const order = ["tv", "gift_card"];
  const tones = { tv: "bad" as const };
  const ordered = {
    value_names: [
      {
        field: "products.category",
        datasets: ["sales", "returns"],
        order,
        tones,
      },
    ],
  };
  const sent = { "products.category": { order, tones } };
  expect(readableValueNames(ordered, rules(), new Set(["sales"]))).toEqual(
    sent,
  );
  expect(readableValueNames(ordered, rules(), new Set(["stock"]))).toEqual({});
  expect(
    readableValueNames(ordered, rules("sales"), new Set(["sales"])),
  ).toEqual({});
});

it("asks who may query, not who may describe, before the shell carries a name", async () => {
  const shellFor = async (allowed: Record<string, string[]>) => {
    const service = createPageService({
      pages: {
        shell: { groups: [], filters: [], exports: [], csv: true },
        pages: [],
        actions: [],
        value_names: [
          { field: "products.category", datasets: ["sales"], names },
        ],
      },
      pool: { query: () => Promise.reject(new Error("no query expected")) },
      authorizer: {
        authorize: (
          _who: Principal,
          action: string,
          resources: { id: string }[],
        ) =>
          Promise.resolve(
            resources.map(({ id }) => allowed[action]?.includes(id) ?? false),
          ),
      },
      catalog: {
        names: () => ["sales"],
        attributes: () => Promise.resolve({}),
        ...rules(),
      },
      catalogService: {},
      audit: { record: () => Promise.resolve() },
    } as unknown as Parameters<typeof createPageService>[0]);
    const { value_names } = await service.getShell({
      kind: "person",
      id: "u1",
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    });
    return value_names;
  };
  expect(await shellFor({ describe: ["sales"] })).toBeUndefined();
  expect(await shellFor({ describe: ["sales"], query: ["sales"] })).toEqual({
    "products.category": { names },
  });
});

it("sends a field's other words only where its names would be sent", () => {
  const also_called = { gift_card: ["Voucher"] };
  const worded = {
    value_names: [
      {
        field: "products.category",
        datasets: ["sales"],
        names,
        also_called,
      },
    ],
  };
  expect(readableValueNames(worded, rules(), new Set(["sales"]))).toEqual({
    "products.category": { names, also_called },
  });
  expect(readableValueNames(worded, rules(), new Set(["stock"]))).toEqual({});
  expect(
    readableValueNames(worded, rules("sales"), new Set(["sales"])),
  ).toEqual({});
});

it("sends a field's descriptions only where its names would be sent", () => {
  const descriptions = { gift_card: "A card that buys anything in the shop." };
  const described = {
    value_names: [
      { field: "products.category", datasets: ["sales"], descriptions },
    ],
  };
  expect(readableValueNames(described, rules(), new Set(["sales"]))).toEqual({
    "products.category": { descriptions },
  });
  // A reader who may not query the dataset gets none.
  expect(readableValueNames(described, rules(), new Set(["stock"]))).toEqual(
    {},
  );
  // Row rules may hide one of the values, so the descriptions go with them.
  expect(
    readableValueNames(described, rules("sales"), new Set(["sales"])),
  ).toEqual({});
});
