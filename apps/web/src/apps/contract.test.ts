import { expect, it } from "vitest";
import { appAt, appHref, entryCurrent, pagesOf } from "./contract";

const ORDERS = { app: "purchasing", path: "/orders" };
const SCREENS = [{ path: "/" }, { path: "/orders" }, { path: "/orders/late" }];

it("marks the screen that is open, and the nearest one above an address below it", () => {
  const at = (path: string, address: string) =>
    entryCurrent({ app: "purchasing", path }, SCREENS, address);
  expect(at("/orders", "/apps/purchasing/orders")).toBe("page");
  expect(at("/orders", "/apps/purchasing/orders/17")).toBe("section");
  expect(at("/orders", "/apps/purchasing/orders/late")).toBeUndefined();
  expect(at("/orders/late", "/apps/purchasing/orders/late")).toBe("page");
  expect(at("/", "/apps/purchasing")).toBe("page");
  expect(at("/", "/apps/purchasing/suppliers")).toBe("section");
  expect(at("/", "/apps/purchasing/orders")).toBeUndefined();
  for (const other of [
    "/apps/purchasing/orders_old",
    "/apps/other/orders",
    "/",
  ])
    expect(entryCurrent(ORDERS, SCREENS, other)).toBeUndefined();
});

it("addresses an app's first path without a slash at the end", () => {
  expect(appHref("purchasing", "/")).toBe("/apps/purchasing");
  expect(appHref("purchasing", "/orders")).toBe("/apps/purchasing/orders");
});

it("finds the app an address opens by its whole name", () => {
  const apps = [
    {
      name: "purchasing",
      label: "Purchasing",
      origin: "https://purchasing.example.com",
      version: "v1",
      screens: [],
      permissions: [],
      labels: {},
      actions: [],
      records: [],
      pages: [],
      opens: {},
    },
  ];
  expect(appAt(apps, "/apps/purchasing/orders")?.name).toBe("purchasing");
  expect(appAt(apps, "/apps/purchasing")?.name).toBe("purchasing");
  expect(appAt(apps, "/apps/purchasing_old")).toBeUndefined();
  expect(appAt(apps, "/pages/apps/purchasing")).toBeUndefined();
});

it("leaves an app's screens out of a list of pages", () => {
  const page = { path: "stock", title: "Stock" };
  expect(
    pagesOf([
      page,
      { ...ORDERS, screen: "orders", label: "Orders", icon: null },
      { ...ORDERS, screen: null, label: "Orders", icon: null },
    ]),
  ).toEqual([page]);
});
