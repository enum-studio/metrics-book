import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { count, input, SPACE } from "../nav-contract/fixture";
import { navObject } from "../nav-contract/nav-object";
import type { NavEntry } from "../nav-contract/types";
import { framed } from "./fixture";
import { withNavFrame } from "./frame-browser";

/*
 * The two scripts mb copies into a project (`mb shell template new` and `copy
 * side`) draw every entry they are given, each as a link, with its words.
 */

const script = (name: string) =>
  readFileSync(
    resolve(
      import.meta.dirname,
      "../../../../cli/src/metrics_book/assets/shell",
      `${name}.js`,
    ),
    "utf8",
  );
/** The entries a person sees: what an entry holds only while it is unfolded. */
const visible = (entries: readonly NavEntry[]): NavEntry[] =>
  entries.flatMap((entry) => [
    entry,
    ...(entry.open === true ? visible(entry.entries ?? []) : []),
  ]);
const nav = framed(
  navObject(
    input({
      path: "/pages/products/stock/late",
      team: "supply",
      open: { "page:products/stock": true },
      counts: { "page:products/stock": count(12, "products low on stock") },
    }),
  ),
);

describe.each(["new", "side"])("%s.js", (name) => {
  it.each(["side", "top", "menu"] as const)(
    "draws every entry it is given in the place %s",
    async (place) => {
      await withNavFrame(
        script(name),
        { nav: { ...nav, place }, icons: {} },
        async ({ drawing, asked }) => {
          await expect.poll(asked).toContainEqual(["drawn", true]);
          const links = await drawing.evaluate(() =>
            [...document.querySelectorAll("[data-mb-entry]")].map((link) => [
              link.getAttribute("data-mb-entry"),
              link.getAttribute("href"),
              link.getAttribute("aria-current"),
            ]),
          );
          const drawn = new Map(links.map(([id, ...rest]) => [id, rest]));
          const shown = visible(nav.entries).filter(
            ({ id, href }) => href !== undefined && id !== "home",
          );
          expect(shown.map(({ id }) => id)).toContain(
            "page:products/stock/late",
          );
          for (const { id, href, current } of shown)
            expect(drawn.get(id), id).toEqual([
              href,
              current === undefined
                ? null
                : current === "parent"
                  ? "true"
                  : "page",
            ]);
          expect(await drawing.locator("body").textContent()).toContain(
            "products low on stock",
          );
          expect(await asked()).not.toContainEqual(["failed"]);
        },
      );
    },
    60_000,
  );

  it("names every icon of a narrow column", async () => {
    await withNavFrame(
      script(name),
      {
        nav: framed(navObject(input({ compact: true, space: SPACE }))),
        icons: {},
      },
      async ({ drawing, asked }) => {
        await expect.poll(asked).toContainEqual(["drawn", true]);
        const unnamed = await drawing.evaluate(
          () =>
            [...document.querySelectorAll("a, button")].filter(
              (each) =>
                each.textContent.trim() === "" &&
                !each.hasAttribute("aria-label") &&
                each.querySelector("img[alt]") === null,
            ).length,
        );
        expect(unnamed).toBe(0);
      },
    );
  }, 60_000);
});
