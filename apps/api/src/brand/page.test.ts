import { expect, test } from "vitest";
import { bakedProject, brandJson } from "../../test/brand.js";
import { accessPage, splitAccessPage } from "../auth/access-parts.js";
import { loadBrand } from "./load.js";
import { brandLogo, brandMark, pageBrand } from "./page.js";

const BASE = new URL("https://metrics.acme.example");
const shown = (modes: string[]) =>
  pageBrand(
    loadBrand(bakedProject({}, brandJson({ modes, default_mode: modes[0] }))),
    BASE,
  );
const page = async (modes: string[]) =>
  String(await accessPage(shown(modes), "Sign in", "Hello"));
const mark = async (modes: string[]) => String(await brandMark(shown(modes)));
const logo = async (modes: string[]) =>
  String(
    await brandLogo(
      pageBrand(
        loadBrand(
          bakedProject(
            { "logo.svg": "<svg/>", "logo-dark.svg": "<svg/>" },
            brandJson({
              modes,
              default_mode: modes[0],
              own_logo: true,
              paths: {
                ...brandJson().paths,
                logo: "/brand/logo.svg",
                logo_dark: "/brand/logo-dark.svg",
              },
            }),
          ),
        ),
        BASE,
      ),
    ),
  );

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

test("a brand of one mode shows that mode's logo in the sign-in corner alone", async () => {
  expect(await logo(["light", "dark"])).toContain(
    'srcset="/brand/logo-dark.svg"',
  );
  // A dark system setting never puts the white logo on a light only page.
  const light = await logo(["light"]);
  expect(light).not.toContain("logo-dark");
  expect(light).toContain('src="/brand/logo.svg"');
  const dark = await logo(["dark"]);
  expect(dark).not.toContain("<picture>");
  expect(dark).toContain('src="/brand/logo-dark.svg"');
});

test("under light only the sign-in page stays light and its brand panel keeps the dark roles", async () => {
  const panel = pageBrand(
    loadBrand(
      bakedProject(
        {},
        brandJson({
          modes: ["light"],
          default_mode: "light",
          components: {
            ...brandJson().components,
            sign_in: { headline: "Numbers you trust." },
          },
        }),
      ),
    ),
    BASE,
  );
  const page = String(await splitAccessPage(panel, "Sign in", "Hello"));
  // The body follows no dark system setting, but the panel is `.dark.night`:
  // palette.css holds its dark roles under `.dark` (the CLI's drawn_modes).
  expect(page).toContain('<body class="">');
  expect(page).toContain('<aside class="brand-panel dark night">');
});
