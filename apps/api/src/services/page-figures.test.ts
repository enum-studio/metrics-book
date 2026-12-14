import { beforeEach, expect, it, vi } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { DimensionTags } from "./query-masking.js";
import { readableFigures } from "./page-figures.js";

// The tags each dimension carries, as the catalog tables would answer. The
// same decision on real Postgres, Cerbos and anfra: page-read_security_test.ts.
const tags = new Map<string, DimensionTags>();
const read = vi.fn(() => Promise.resolve(tags));
beforeEach(() => {
  tags.clear();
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
const pool = { connect: () => Promise.reject(new Error("not read")) };
const readAs = (allowed: boolean, of: CatalogPage["sections"] = sections) =>
  readableFigures({ pool, authorizer: decide(allowed) }, viewer, of, read);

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
    readableFigures({ pool, authorizer }, viewer, sections, read),
  ).rejects.toMatchObject({ status: 503 });
});
