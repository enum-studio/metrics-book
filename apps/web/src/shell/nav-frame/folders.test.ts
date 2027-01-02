import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { FOLDERED, input } from "../nav-contract/fixture";
import { folderId } from "../nav-contract/folders";
import { navObject } from "../nav-contract/nav-object";
import { framed } from "./fixture";
import { actOf } from "./mount";

/*
 * Folders in a drawing of the project's own. One made before there were folders
 * lists every page, folded or not; the copy of ours folds them. The scripts run
 * here as they stand, without the frame (shipped-browser.test.ts has that).
 */

const root = resolve(import.meta.dirname, "../../../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const rules = parse(read("packages/parts/nav.yml")) as {
  example: string;
  top_example: string;
};
const SHIPPED = "apps/cli/src/metrics_book/assets/shell";

const given = (more: Parameters<typeof input>[0] = {}) =>
  framed(navObject(input({ shell: FOLDERED, team: "supply", ...more })));
const SUPPLIERS = folderId("Supply", "Suppliers");

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
});

function draw(script: string, nav: ReturnType<typeof given>) {
  const fold = vi.fn();
  const mb = {
    onNav: (drawn: (nav: unknown) => void) => {
      drawn(nav);
    },
    icon: () => document.createElementNS("http://www.w3.org/2000/svg", "svg"),
    fold,
  };
  const run = runInThisContext(`(function (Anfra, mb) {${script}\n})`) as (
    anfra: object,
    mb: object,
  ) => void;
  run({ nav }, mb);
  return {
    fold,
    entries: () =>
      [...document.querySelectorAll<HTMLElement>("[data-mb-entry]")].map(
        (link) => link.dataset["mbEntry"],
      ),
  };
}

const PAGES = [
  "page:front",
  "page:orders/late",
  "page:orders/new",
  "page:products/stock",
  "page:products/[product]",
  "app:purchasing/orders",
];

describe("a drawing that knows no folders", () => {
  it.each([
    ["the new one mb writes", read(`${SHIPPED}/new.js`)],
    ["the example", rules.example],
    ["the example of a bar", rules.top_example],
  ])("lists every page of a group: %s", (_, script) => {
    for (const compact of [false, true]) {
      const nav = given({ compact });
      const supply = nav.entries.find(({ id }) => id === "group:Supply");
      expect(supply?.folders?.every(({ open }) => !open)).toBe(true);
      expect(draw(script, nav).entries()).toEqual(
        expect.arrayContaining(PAGES),
      );
      document.body.replaceChildren();
    }
  });
});

describe("the copy of ours", () => {
  const side = read(`${SHIPPED}/side.js`);
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((each) =>
      each.textContent.startsWith(name),
    );

  it.each([false, true])(
    "folds a folder and asks for it by id, narrow: %s",
    (compact) => {
      const path = "/pages/orders/late";
      const { entries, fold } = draw(side, given({ path, compact }));
      expect(entries()).toContain("page:orders/new");
      expect(entries()).not.toContain("page:products/stock");
      expect(button("Orders")?.getAttribute("aria-expanded")).toBe("true");
      expect(button("Orders")?.getAttribute("aria-current")).toBe("true");
      expect(button("Suppliers")?.getAttribute("aria-expanded")).toBe("false");
      button("Suppliers")?.click();
      expect(fold).toHaveBeenCalledWith(SUPPLIERS, true);
    },
  );

  it("draws what was opened last once, apart from the person's space", () => {
    const { entries } = draw(
      side,
      given({ team: "", recent: [{ target: "orders/new", label: "New" }] }),
    );
    expect(entries().filter((id) => id === "recent:orders/new")).toHaveLength(
      1,
    );
  });
});

it("folds a folder the object has, and no other", () => {
  const nav = given();
  const ask = (id: string) => actOf(nav, { do: "fold", id, open: true });
  expect(ask(SUPPLIERS)).toEqual({ do: "fold", id: SUPPLIERS, open: true });
  expect(ask(folderId("Supply", "Takeover plans"))).toBeUndefined();
  // A folder is no place, so nothing opens by its id.
  expect(actOf(nav, { do: "go", id: SUPPLIERS })).toBeUndefined();
});
