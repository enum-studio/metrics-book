import { expect, test } from "vitest";
import { bakedProject, brandJson } from "../../test/brand.js";
import { accessPage } from "../auth/access-parts.js";
import { loadBrand } from "./load.js";
import { brandMark, pageBrand } from "./page.js";

const BASE = new URL("https://metrics.acme.example");
const shown = (modes: string[]) =>
  pageBrand(
    loadBrand(bakedProject({}, brandJson({ modes, default_mode: modes[0] }))),
    BASE,
  );
const page = async (modes: string[]) =>
  String(await accessPage(shown(modes), "Sign in", "Hello"));
const mark = async (modes: string[]) => String(await brandMark(shown(modes)));

test("an access page follows a dark system setting only when the brand offers dark", async () => {
  expect(await page(["light", "dark"])).toContain('<body class="dark">');
  expect(await page(["dark"])).toContain('<body class="dark">');
  // Light only: palette.css's .dark is a dark rail's, never the page's.
  expect(await page(["light"])).toContain('<body class="">');
});

test("a brand of one mode shows that mode's mark alone", async () => {
  expect(await mark(["light", "dark"])).toContain(
    'srcset="/brand/mark-dark.svg"',
  );
  const light = await mark(["light"]);
  expect(light).not.toContain("mark-dark");
  expect(light).toContain('src="/brand/mark.svg"');
  const dark = await mark(["dark"]);
  expect(dark).not.toContain("<picture>");
  expect(dark).toContain('src="/brand/mark-dark.svg"');
});
