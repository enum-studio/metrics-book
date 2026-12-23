import { describe, expect, it } from "vitest";
import { routeOf } from "./nav-host";
import type { NavEntry } from "./nav-contract/types";

const entry = (kind: NavEntry["kind"], href: string): NavEntry => ({
  id: href,
  kind,
  label: "x",
  href,
});

describe("the route an entry opens", () => {
  it("gives the router a page's path as written, not as encoded", () => {
    expect(routeOf(entry("page", "/pages/partners/Kim%20%26%20Co"))).toEqual({
      to: "/pages/$",
      params: { _splat: "partners/Kim & Co" },
    });
  });

  it("asks nothing of an app before it opens", () => {
    expect(routeOf(entry("app", "/apps/purchasing/orders/open"))).toEqual({
      to: "/apps/$app/$",
      params: { app: "purchasing", _splat: "orders/open" },
      preload: false,
    });
  });

  it("opens a folder of the person's space by its id", () => {
    expect(routeOf(entry("item", "/saved?folder=a%26b"))).toEqual({
      to: "/saved",
      search: { folder: "a&b" },
    });
  });

  it("opens the home from the brand", () => {
    expect(routeOf("home")).toEqual({ to: "/" });
  });
});
