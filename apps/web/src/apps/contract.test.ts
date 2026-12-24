import { expect, it } from "vitest";
import {
  appAt,
  appHref,
  currentEntry,
  pagesOf,
  type ShellApp,
} from "./contract";

const ORDERS = { app: "purchasing", path: "/orders" };
const app = (screens: string[]): ShellApp => ({
  name: "purchasing",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  version: "v1",
  screens: screens.map((path) => ({
    name: path,
    label: path,
    icon: null,
    path,
  })),
  permissions: [],
  labels: {},
  actions: [],
  reads: [],
  metrics: [],
  records: [],
  pages: [],
  opens: {},
});
const APPS = [app(["/", "/orders", "/orders/late"])];
const entry = (
  path: string,
  screen: string | null = path,
  of = "purchasing",
) => ({ app: of, screen, label: path, icon: null, path });

it("marks the screen that is open, and the nearest one above an address below it", () => {
  const at = (path: string, address: string) =>
    currentEntry([entry(path)], APPS, address)?.as;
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
    expect(at("/orders", other)).toBeUndefined();
});

it("marks one entry of all that lead to the open screen, the one that names it", () => {
  const whole = entry("/orders", null);
  const named = entry("/orders", "orders");
  const again = entry("/orders", "orders");
  const open = (...entries: ReturnType<typeof entry>[]) =>
    currentEntry(entries, APPS, "/apps/purchasing/orders/17")?.entry;
  expect(open(whole, named, again)).toBe(named);
  expect(open(entry("/", "all"), whole)).toBe(whole);
  expect(open(entry("/orders", "orders", "other"))).toBeUndefined();
});

it("addresses an app's first path without a slash at the end", () => {
  expect(appHref("purchasing", "/")).toBe("/apps/purchasing");
  expect(appHref("purchasing", "/orders")).toBe("/apps/purchasing/orders");
});

it("finds the app an address opens by its whole name", () => {
  const apps = [app([])];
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
