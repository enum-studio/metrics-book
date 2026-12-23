import { beforeEach, expect, it, vi } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { DimensionTags } from "./query-masking.js";
import {
  appliedFields,
  readableFigures,
  wholeFigures,
} from "./page-figures.js";

// The tags each dimension carries, as the catalog tables would answer. The
// same decision on real Postgres, Cerbos and anfra: page-read_security_test.ts.
const tags = new Map<string, DimensionTags>();
const ruled = new Set<string>();
const read = vi.fn(() => Promise.resolve({ tags, ruled }));
beforeEach(() => {
  tags.clear();
  ruled.clear();
  read.mockClear();
});
const viewer: Principal = {
  kind: "person",
  id: "person",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const carries = (names: string[], more: object = {}): DimensionTags => ({
  tags: names,
  unfit: [],
  type: "text",
  ...more,
});

const whole = { dataset: "shop", metric: "sales" };
const by = (field: string, label: string) => ({
  ...whole,
  label,
  where: [{ field, label: "Field", values: ["x"] }],
});
const open = by("orders.channel", "Web");
const closed = by("customers.email", "One customer");
const sections: CatalogPage["sections"] = [
  {
    blocks: [
      { kpi_tiles: { metrics: [whole, open, closed] } },
      {
        table: {
          rows: "orders.channel",
          columns: [whole, closed],
          sort: "One customer",
          direction: "asc",
        },
      },
      { trend: { metrics: [closed] } },
    ],
  },
  {
    title: "One customer",
    blocks: [{ table: { rows: "orders.id", columns: [closed] } }],
  },
];

const decide = (allowed: boolean) => {
  const authorize = vi.fn((_: unknown, __: unknown, asked: unknown[]) =>
    Promise.resolve(asked.map(() => allowed)),
  );
  return { authorize } as unknown as Authorizer;
};
const unread = () => Promise.reject(new Error("not read"));
const pool = { connect: unread, query: unread };
const catalog = {
  names: () => [],
  attributes: () => Promise.resolve(null),
};
const readAs = async (
  allowed: boolean,
  of: CatalogPage["sections"] = sections,
) => {
  const { pages, masking } = await readableFigures(
    { pool, authorizer: decide(allowed), catalog },
    viewer,
    [of],
    read,
  );
  return { sections: pages[0], ...(masking && { masking }) };
};

it("leaves out each figure limited by a field masked for the reader, with its label, and never shows the whole metric instead", async () => {
  tags.set("customers.email", carries(["pii"]));
  tags.set("orders.channel", carries([]));
  const { sections: shown, masking } = await readAs(false);
  expect(shown).toEqual([
    {
      blocks: [
        { kpi_tiles: { metrics: [whole, open] } },
        { table: { rows: "orders.channel", columns: [whole] } },
      ],
    },
  ]);
  expect(masking).toEqual({ unmasked: [], masked: ["pii"] });
  expect((await readAs(true)).sections).toEqual(sections);
});

it("leaves out a field the catalog cannot place, one its lineage flags and one whose mask does not fit", async () => {
  const left = async () =>
    JSON.stringify((await readAs(false)).sections).includes("customers.email");
  tags.set("orders.channel", carries([]));
  expect(await left()).toBe(false);
  tags.set("customers.email", carries([], { lineage: { tags: ["pii"] } }));
  expect(await left()).toBe(false);
  tags.set("customers.email", carries([], { unfit: ["pii"] }));
  expect(await left()).toBe(false);
  tags.set("customers.email", carries([]));
  expect(await left()).toBe(true);
});

it("keeps a table's sort by a column that stays", async () => {
  tags.set("customers.email", carries(["pii"]));
  const table = {
    rows: "orders.channel",
    columns: [whole, closed],
    sort: "sales",
    direction: "asc" as const,
  };
  const { sections: shown } = await readAs(false, [{ blocks: [{ table }] }]);
  expect(shown).toEqual([
    { blocks: [{ table: { ...table, columns: [whole] } }] },
  ]);
});

it("leaves out every limited figure over a dataset with a row rule, whose whole metric stays", async () => {
  tags.set("orders.channel", carries([]));
  tags.set("customers.email", carries([]));
  ruled.add("shop.sales");
  const other = { ...open, dataset: "site" };
  const tiles = { kpi_tiles: { metrics: [whole, open, other] } };
  const { sections: shown } = await readAs(true, [
    ...sections,
    { blocks: [tiles] },
  ]);
  expect(shown).toEqual([
    {
      blocks: [
        { kpi_tiles: { metrics: [whole] } },
        { table: { rows: "orders.channel", columns: [whole] } },
      ],
    },
    { blocks: [{ kpi_tiles: { metrics: [whole, other] } }] },
  ]);
});

it("reads the tags of many pages at once and asks for them in one decision", async () => {
  tags.set("customers.email", carries(["pii"]));
  tags.set("orders.channel", carries(["internal"]));
  const authorizer = decide(false);
  const one = (figure: object): CatalogPage["sections"] => [
    { blocks: [{ kpi_tiles: { metrics: [whole, figure as typeof open] } }] },
  ];
  const { pages } = await readableFigures(
    { pool, authorizer, catalog },
    viewer,
    [one(open), one(closed), one(open)],
    read,
  );
  expect(pages).toEqual(
    Array.from({ length: 3 }, () => [
      { blocks: [{ kpi_tiles: { metrics: [whole] } }] },
    ]),
  );
  expect(read).toHaveBeenCalledExactlyOnceWith(
    ["orders.channel", "customers.email"],
    new Map([["shop.sales", "shop"]]),
  );
  // eslint-disable-next-line @typescript-eslint/unbound-method -- a mock, only counted
  expect(authorizer.authorize).toHaveBeenCalledTimes(1);
});

it("reads no tags for a page without a limited figure", async () => {
  const plain = [{ blocks: [{ kpi_tiles: { metrics: [whole] } }] }];
  expect(await readAs(false, plain)).toEqual({ sections: plain });
  expect(read).not.toHaveBeenCalled();
});

it("refuses the page when the decision cannot be made", async () => {
  tags.set("customers.email", carries(["pii"]));
  const authorizer = {
    authorize: () => Promise.reject(new Error("no answer")),
  } as unknown as Authorizer;
  await expect(
    readableFigures({ pool, authorizer, catalog }, viewer, [sections], read),
  ).rejects.toMatchObject({ status: 503 });
});

it("keeps only the whole metrics of a page whose limited figures cannot be decided", () => {
  expect(wholeFigures([sections])).toEqual([
    [
      {
        blocks: [
          { kpi_tiles: { metrics: [whole] } },
          { table: { rows: "orders.channel", columns: [whole] } },
        ],
      },
    ],
  ]);
});

it("withholds a whole waterfall when one summed term filters a protected dimension", async () => {
  const block = {
    waterfall: {
      count: whole,
      steps: [{ label: "Shipments", terms: [whole, closed] }],
    },
  };
  const pages = [{ blocks: [block] }];
  tags.set("customers.email", carries(["pii"]));
  expect((await readAs(false, pages)).sections).toEqual([]);
  expect((await readAs(true, pages)).sections).toEqual(pages);
  expect(wholeFigures([pages])).toEqual([[]]);
});

it("drops an invalid waterfall even when it is the only block with a protected filter", async () => {
  const block = {
    waterfall: {
      count: whole,
      steps: [{ label: "Orders", terms: [closed, { ...whole, metric: " " }] }],
    },
  };
  const pages = [{ blocks: [block] }];
  expect((await readAs(false, pages)).sections).toEqual([]);
  expect(wholeFigures([pages])).toEqual([[]]);
  expect(read).not.toHaveBeenCalled();
  tags.set("orders.channel", carries([]));
  const allowed = { kpi_tiles: { metrics: [open] } };
  expect((await readAs(true, [{ blocks: [block, allowed] }])).sections).toEqual(
    [{ blocks: [allowed] }],
  );
});

it("leaves out a tile's link to a page the reader may not open, and every link when it cannot ask", async () => {
  tags.set("orders.channel", carries([]));
  const link = {
    page: "sales/orders",
    title: "Orders",
    filters: { channel: ["x"], period: [] },
  };
  const linked = [
    { blocks: [{ kpi_tiles: { metrics: [{ ...open, link }, whole] } }] },
  ];
  const unlinked = [{ blocks: [{ kpi_tiles: { metrics: [open, whole] } }] }];
  const as = async (
    mayOpen?: (paths: readonly string[]) => Promise<ReadonlySet<string>>,
  ) =>
    (
      await readableFigures(
        {
          pool,
          authorizer: decide(true),
          catalog,
          ...(mayOpen && { mayOpen }),
        },
        viewer,
        [linked],
        read,
      )
    ).pages[0];
  const asked = vi.fn((paths: readonly string[]) =>
    Promise.resolve(new Set(paths.filter((path) => path !== "sales/orders"))),
  );
  expect(await as(asked)).toEqual(unlinked);
  expect(asked).toHaveBeenCalledExactlyOnceWith(["sales/orders"]);
  expect(await as(() => Promise.resolve(new Set(["sales/orders"])))).toEqual(
    linked,
  );
  expect(await as()).toEqual(unlinked);
});

it("leaves out a masked tile with its link", async () => {
  tags.set("customers.email", carries(["pii"]));
  const link = { page: "sales/orders", title: "Orders", filters: {} };
  const { pages } = await readableFigures(
    {
      pool,
      authorizer: decide(false),
      catalog,
      mayOpen: () => Promise.resolve(new Set(["sales/orders"])),
    },
    viewer,
    [[{ blocks: [{ kpi_tiles: { metrics: [whole, { ...closed, link }] } }] }]],
    read,
  );
  expect(JSON.stringify(pages)).not.toContain("sales/orders");
});

const applying = (field: string, values: (string | boolean)[]) => ({
  ...whole,
  applies_when: { field, values, source: "stores" },
});
const tilesOf = (...metrics: (typeof whole)[]): CatalogPage["sections"] => [
  { blocks: [{ kpi_tiles: { metrics } }] },
];

it("keeps a tile and sends nothing of what it applies to where that field is masked for the reader", async () => {
  tags.set("stores.kind", carries(["internal"]));
  tags.set("stores.has_parking", carries([]));
  const parking = applying("stores.has_parking", [true]);
  const page = tilesOf(applying("stores.kind", ["outlet"]), parking);
  const { sections: shown = [], masking } = await readAs(false, page);
  expect(shown).toEqual(tilesOf(whole, parking));
  expect(appliedFields(shown)).toEqual(["stores.has_parking"]);
  expect(masking).toEqual({ unmasked: [], masked: ["internal"] });
  expect((await readAs(true, page)).sections).toEqual(page);
});

it("sends no value from git that a row rule on the field's dataset may keep from the reader", async () => {
  tags.set("stores.kind", carries([]));
  tags.set("stores.has_parking", carries([]));
  // True and false name no value, so they stay.
  const parking = applying("stores.has_parking", [true]);
  const page = tilesOf(applying("stores.kind", ["outlet"]), parking);
  ruled.add("stores");
  expect((await readAs(true, page)).sections).toEqual(tilesOf(whole, parking));
  expect(read).toHaveBeenLastCalledWith(
    ["stores.kind", "stores.has_parking"],
    new Map([["stores", "stores"]]),
  );
});

it("sends nothing of what a tile applies to when it cannot be decided", () => {
  expect(
    wholeFigures([tilesOf(applying("stores.has_parking", [true]))]),
  ).toEqual([tilesOf(whole)]);
});
