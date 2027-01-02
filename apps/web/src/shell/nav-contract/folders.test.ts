import { describe, expect, it } from "vitest";
import { count, FOLDERED, input, page, SPACE } from "./fixture";
import { folderId } from "./folders";
import { navObject, type NavInput } from "./nav-object";

/* Folders in a menu group, and the pages the person opened last. */

const ORDERS = folderId("Supply", "Orders");
const SUPPLIERS = folderId("Supply", "Suppliers");
const made = (more: Partial<NavInput> = {}) =>
  navObject(input({ shell: FOLDERED, team: "supply", ...more }));
const supply = (more: Partial<NavInput> = {}) => {
  const group = made(more).entries.find(({ id }) => id === "group:Supply");
  if (group === undefined) throw new Error("No group");
  return group;
};
const folder = (id: string, more: Partial<NavInput> = {}) =>
  supply(more).folders?.find((each) => each.id === id);
const late = { path: "/pages/orders/late" };

describe("a folder of a group", () => {
  it("is beside the entries, which list every page whether it is folded or not", () => {
    const group = supply();
    expect(group.folders?.map(({ label, open }) => [label, open])).toEqual([
      ["Orders", false],
      ["Suppliers", false],
    ]);
    expect(group.entries?.map(({ id, folder }) => [id, folder])).toEqual([
      ["page:front", undefined],
      ["page:orders/late", ORDERS],
      ["page:orders/new", ORDERS],
      ["page:products/stock", SUPPLIERS],
      ["page:products/[product]", SUPPLIERS],
      ["app:purchasing/orders", SUPPLIERS],
    ]);
  });

  it("has an id of its own in each group, which only the two names decide", () => {
    const ids = made({ team: "" }).entries.flatMap(({ folders = [] }) =>
      folders.map(({ id }) => id),
    );
    expect(ids).toEqual([folderId("Shops", "Orders")]);
    expect(folderId("Shops", "Orders")).not.toBe(ORDERS);
    expect(folderId("a/b", "c")).not.toBe(folderId("a", "b/c"));
    const moved = {
      ...FOLDERED,
      groups: FOLDERED.groups.map((group) => ({
        ...group,
        pages: group.pages
          .map((entry) =>
            entry.folder === undefined
              ? entry
              : { ...entry, folder: { ...entry.folder, icon: "coins" } },
          )
          .toReversed(),
      })),
    };
    expect(folder(ORDERS, { shell: moved })?.icon).toBe("coins");
  });

  it("draws a folder where the project names no icon, or one we lack", () => {
    expect(folder(ORDERS)?.icon).toBe("package");
    expect(folder(SUPPLIERS)?.icon).toBe("folder");
  });

  it("is open while the open page, sub page or app is in it, and shuts when left", () => {
    const open = (path: string) =>
      supply({ path }).folders?.flatMap((each) =>
        each.open ? [each.label] : [],
      );
    expect(open("/pages/orders/late")).toEqual(["Orders"]);
    expect(open("/pages/orders/new/today")).toEqual(["Orders"]);
    expect(open("/apps/purchasing/orders/17")).toEqual(["Suppliers"]);
    expect(open("/pages/front")).toEqual([]);
    expect(folder(ORDERS, late)?.current).toBe("parent");
    expect(folder(SUPPLIERS, late)?.current).toBeUndefined();
  });

  it("is as the person folded it by hand, and says that it holds the open page", () => {
    const folds = new Map([
      [SUPPLIERS, true],
      [ORDERS, false],
    ]);
    expect(folder(SUPPLIERS, { ...late, folds })?.open).toBe(true);
    expect(folder(ORDERS, { ...late, folds })).toMatchObject({
      open: false,
      current: "parent",
    });
  });

  it("is open for an entity page before the page is read, and marks its tab", () => {
    const loading = (path: string) => {
      const { entries = [], folders = [] } = supply({ path });
      const product = entries.find(
        ({ id }) => id === "page:products/[product]",
      );
      return [
        folders.flatMap(({ label, open }) => (open ? [label] : [])),
        product?.current,
        product?.entries?.map(({ href, current }) => [href, current]),
      ];
    };
    expect(loading("/pages/products/shoes")).toEqual([
      ["Suppliers"],
      "page",
      [["/pages/products/shoes/sales", undefined]],
    ]);
    // A key may hold a slash, which an address writes as %2F.
    expect(loading("/pages/products/a%2Fb/sales")).toEqual([
      ["Suppliers"],
      "parent",
      [["/pages/products/a%252Fb/sales", "page"]],
    ]);
    // A page of that very address is that page, and another shape is none.
    expect(loading("/pages/products/stock")).toEqual([
      ["Suppliers"],
      undefined,
      undefined,
    ]);
    for (const path of ["/pages/products", "/pages/shops/shoes/sales"])
      expect(loading(path)).toEqual([[], undefined, undefined]);
  });

  it("is where the page says it is, once the page is read", () => {
    // A page that no menu lists looks like a product until then.
    const path = "/pages/products/compare";
    expect(folder(SUPPLIERS, { path })?.open).toBe(true);
    expect(
      folder(SUPPLIERS, { path, entity: { path: "products/compare" } })?.open,
    ).toBe(false);
    // One that could not be read is no product: it is gone, or not theirs.
    expect(folder(SUPPLIERS, { path, entity: null })?.open).toBe(false);
    expect(JSON.stringify(supply({ path, entity: null }))).not.toContain(
      '"current":"page"',
    );
  });

  it("says with a dot and its words that something in it has a number, while folded", () => {
    const counts = { "app:purchasing/orders": count(3, "orders to approve") };
    expect(folder(SUPPLIERS, { counts })?.dot?.says).toBe("Numbers inside");
    expect(folder(ORDERS, { counts })?.dot).toBeUndefined();
    expect(
      folder(SUPPLIERS, { counts, folds: new Map([[SUPPLIERS, true]]) })?.dot,
    ).toBeUndefined();
    const none = { "app:purchasing/orders": count(0, "orders to approve") };
    expect(folder(SUPPLIERS, { counts: none })?.dot).toBeUndefined();
  });

  it("folds in the narrow column too, where a group does not", () => {
    const narrow = { compact: true, open: { "group:Supply": false } };
    expect(supply(narrow).open).toBe(true);
    expect(folder(ORDERS, narrow)?.open).toBe(false);
    expect(
      folder(ORDERS, { ...narrow, folds: new Map([[ORDERS, true]]) })?.open,
    ).toBe(true);
    // No number is read for it, so there is no dot either.
    const counts = { "app:purchasing/orders": count(3, "orders to approve") };
    expect(folder(SUPPLIERS, { ...narrow, counts })?.dot).toBeUndefined();
  });

  it("is not there when nothing in it is shown", () => {
    // With the pages off, Suppliers still has its app and Orders has nothing.
    const shell = {
      ...FOLDERED,
      ui: { enabled: true, links: {}, sections: { off: ["pages" as const] } },
    };
    expect(supply({ shell }).folders?.map(({ label }) => label)).toEqual([
      "Suppliers",
    ]);
    expect(JSON.stringify(made({ shell }))).not.toContain("Orders");
  });
});

describe("the pages opened last", () => {
  const recent = [
    "orders/late",
    "products/stock",
    "orders/new",
    "a",
    "b",
    "c",
    "d",
  ].map((target) => ({ target, label: target }));
  const shown = (more: Partial<NavInput> = {}) =>
    navObject(input({ shell: FOLDERED, recent, ...more }))
      .entries.find(({ id }) => id === "core:recent")
      ?.entries?.map(({ label }) => label);

  it("are the newest five that the person's own space does not draw", () => {
    // products/stock is saved in the fixture's space.
    expect(shown()).toEqual(["orders/late", "orders/new", "a", "b", "c"]);
  });

  it.each([
    ["with a team chosen", { team: "supply" }],
    [
      "in a section inside another, which the navigation draws as a row",
      {
        space: {
          ...SPACE,
          items: SPACE.items.map((item) => ({ ...item, folder_id: "f2" })),
        },
      },
    ],
    ["in a folded section", { open: { "space:f1": false } }],
    [
      "where the project hides the space",
      {
        shell: {
          ...FOLDERED,
          parts: {
            nav: { template: "side", hide: ["space"], order: [] },
          },
        },
      },
    ],
  ] satisfies [string, Partial<NavInput>][])(
    "list a saved page too %s, where nothing else draws it",
    (_, more) => {
      expect(shown(more)?.slice(0, 2)).toEqual([
        "orders/late",
        "products/stock",
      ]);
    },
  );

  it("leave out the open page, so nothing in them is marked", () => {
    const path = "/pages/orders/late";
    expect(shown({ path })).toEqual(["orders/new", "a", "b", "c", "d"]);
    const entries = navObject(
      input({ shell: FOLDERED, recent, path, team: "supply" }),
    ).entries;
    const section = entries.find(({ id }) => id === "core:recent");
    expect(section?.current).toBeUndefined();
    expect(JSON.stringify(section)).not.toContain("current");
    expect(section?.entries?.[0]?.href).toBe("/pages/products/stock");
  });

  it("stand after the person's space and before the groups", () => {
    const ids = navObject(input({ shell: FOLDERED, recent })).entries.map(
      ({ id }) => id,
    );
    const at = ids.indexOf("core:recent");
    expect(ids[at - 1]).toBe("core:loose");
    expect(ids[at + 1]).toMatch(/^group:/u);
  });

  it.each([
    ["a visitor", { person: "anonymous" }],
    ["an administrator viewing as someone", { viewing: true }],
    ["nobody known yet", { person: undefined }],
    ["the narrow column", { compact: true }],
    ["a person whose space is not read yet", { space: undefined }],
    ["a person who opened none", { recent: [] }],
    [
      "a project with its pages off",
      {
        shell: {
          ...FOLDERED,
          ui: { enabled: true, links: {}, sections: { off: ["pages"] } },
        },
      },
    ],
  ] satisfies [string, Partial<NavInput>][])(
    "are not there for %s",
    (_, more) => {
      expect(shown(more)).toBeUndefined();
    },
  );

  it("have the icon the page has in its group", () => {
    const shell = {
      ...FOLDERED,
      groups: [
        {
          name: "All",
          pages: [page("orders/late", "Late", { icon: "coins" })],
        },
      ],
    };
    const section = navObject(input({ shell, recent })).entries.find(
      ({ id }) => id === "core:recent",
    );
    expect(section?.entries?.map(({ icon }) => icon).slice(0, 2)).toEqual([
      "coins",
      "layout-dashboard",
    ]);
  });
});
