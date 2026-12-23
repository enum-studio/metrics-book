import { describe, expect, it } from "vitest";
import type { Shell } from "../../pages/data";
import { listOrder } from "../nav-templates/order";
import { flat, input, SHELL } from "./fixture";
import { navObject } from "./nav-object";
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
      "resources",
    ]);
  });
});
