import { describe, expect, it } from "vitest";
import type { Shell } from "../../pages/data";
import { listOrder } from "../nav-templates/order";
import { flat, input, SHELL } from "./fixture";
import { navObject } from "./nav-object";
import { ownParts } from "../nav-frame/fixture";
import { navChoice, ownSize } from "./choice";
import { NAV_LISTS } from "./types";

/*
 * `parts.nav` in shell.yml: what a project hides or moves, and `none`
 * (docs/specs/2026-12-23-parts-and-templates.md, D1).
 */

type Nav = NonNullable<NonNullable<Shell["parts"]>["nav"]>;
const made = (nav: Partial<Nav>, more: Parameters<typeof input>[0] = {}) =>
  navObject(
    input({
      shell: {
        ...SHELL,
        parts: { nav: { template: "side", hide: [], order: [], ...nav } },
      },
      ...more,
    }),
  );
const ids = (nav: ReturnType<typeof navObject>) =>
  flat(nav.entries).map(({ id }) => id);
const tools = (nav: ReturnType<typeof navObject>) =>
  nav.tools.map(({ id }) => id);

describe("what a project hides", () => {
  it("leaves the object as it was when nothing is chosen", () => {
    expect(made({})).toEqual(navObject(input()));
  });

  it.each([
    ["search", "search"],
    ["alerts", "alerts"],
  ])("takes %s out of the tools", (hide, tool) => {
    expect(tools(navObject(input()))).toContain(tool);
    expect(tools(made({ hide: [hide] }))).not.toContain(tool);
  });

  it("takes help out of the tools", () => {
    const at = { path: "/pages/products/shoes" };
    expect(tools(navObject(input(at)))).toContain("help");
    expect(tools(made({ hide: ["help"] }, at))).not.toContain("help");
  });

  it.each([
    ["home", "home"],
    ["resources", "core:resources"],
    ["groups", "group:Everyone"],
  ])("takes %s out of the entries", (hide, id) => {
    expect(ids(navObject(input()))).toContain(id);
    expect(ids(made({ hide: [hide] }))).not.toContain(id);
  });

  it("shows every group, a team's too, with the switcher hidden", () => {
    const nav = made({ hide: ["teams"] }, { team: "supply" });
    expect(nav.teams).toEqual([]);
    expect(nav.team).toBe("");
    expect(ids(nav)).toContain("group:Supply");
    expect(ids(nav)).toContain("group:Everyone");
  });

  it("hides the person's space, and then shows the team groups", () => {
    const nav = made({ hide: ["space"] });
    expect(nav.own_space).toBeUndefined();
    expect(flat(nav.entries).map(({ kind }) => kind)).not.toContain("space");
    expect(ids(nav)).toContain("group:Supply");
    expect(tools(nav)).not.toContain("new_section");
  });

  it("takes the pages opened last out of the entries", () => {
    const more = { recent: [{ target: "products/late", label: "Late" }] };
    expect(ids(made({}, more))).toContain("core:recent");
    expect(ids(made({ hide: ["recent"] }, more))).not.toContain("core:recent");
  });

  it("draws the brand alone for none", () => {
    const nav = made({ template: "none" }, { path: "/pages/products/stock" });
    expect([nav.entries, nav.tools, nav.teams]).toEqual([[], [], []]);
    expect(nav.brand.name).toBe("Example Shop");
    expect(nav.grouped).toBeUndefined();
  });
});

describe("the order of the lists", () => {
  it("draws them as the contract lists them when none is chosen", () => {
    expect(listOrder({})).toEqual([...NAV_LISTS]);
  });

  it("puts the chosen ones first and keeps the rest as they stand", () => {
    expect(made({ order: ["groups", "home"] }).order).toEqual([
      "groups",
      "home",
    ]);
    expect(listOrder({ order: ["groups", "home"] })).toEqual([
      "groups",
      "home",
      "search",
      "teams",
      "space",
      "recent",
      "resources",
    ]);
  });
});

describe("a project's own drawing", () => {
  const choice = (more: Parameters<typeof ownParts>[0] = {}) =>
    navChoice({ ...SHELL, parts: ownParts(more) });

  it("carries the script, its place and its size", () => {
    expect(choice().own).toMatchObject({
      template: "shell/tabs.js",
      place: "side",
      size: 300,
    });
    expect(choice().template).toBe("side");
    expect(choice({ place: "top", size: 64 })).toMatchObject({
      template: "top",
      own: { place: "top", size: 64 },
    });
    expect(choice().shows("home")).toBe(true);
    expect(choice({ hide: ["help"] }).shows("help")).toBe(false);
  });

  it("is ours when the answer carries no script", () => {
    expect(choice({ code: undefined as never })).toMatchObject({
      own: undefined,
      template: "side",
    });
    expect(navChoice(SHELL).own).toBeUndefined();
  });

  it("holds a size to its place", () => {
    expect([ownSize("side", 9), ownSize("side", 9000)]).toEqual([56, 480]);
    expect([ownSize("top", 9), ownSize("top", 9000)]).toEqual([40, 120]);
    expect([ownSize("side", "x"), ownSize("top", Number.NaN)]).toEqual([
      256, 56,
    ]);
  });

  it("never takes the entries' place with a panel of the host's", () => {
    const at = { path: "/settings", compact: true };
    expect(navObject(input(at)).panel?.replaces_entries).toBe(true);
    expect(navObject(input({ ...at, beside: true })).panel).toEqual({
      id: "settings",
      replaces_entries: false,
    });
    // A column of its own has room for the list a narrow one leaves out.
    const metrics = { path: "/catalog/metrics", compact: true };
    expect(navObject(input(metrics)).panel).toBeUndefined();
    expect(navObject(input({ ...metrics, beside: true })).panel?.id).toBe(
      "metrics",
    );
  });
});
