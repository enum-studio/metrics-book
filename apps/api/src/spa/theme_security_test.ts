import pg from "pg";
import { roleUrl } from "../../test/database.js";
import { indexWithTheme, personIndex } from "./spa.js";
import { expect, it } from "vitest";
import {
  build,
  from,
  signIn,
  pool,
  migrator,
} from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { bakedProject, brandJson } from "../../test/brand.js";
import { loadBrand } from "../brand/load.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";

const built = build([]);
const html =
  '<!doctype html><html lang="en"><head></head><body>App</body></html>';
const app = createApp({
  pool,
  auth: built.auth,
  gitSha: "theme",
  logger,
  spa: { index: new TextEncoder().encode(html), assets: new Map() },
});

it("serves a session's stored theme on the HTML before any script, without caching another person's choice", async () => {
  for (const theme of ["dark", "light", "system"]) {
    const cookie = await signIn(built, ["viewer"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (session === null) throw new Error("No test session");
    await migrator.query('update "user" set theme = $1 where id = $2', [
      theme,
      session.user.id,
    ]);
    const response = await from(app, "/catalog", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const content = await response.text();
    expect(content).toContain(
      theme === "system" ? '<html lang="en">' : `<html data-theme="${theme}"`,
    );
    expect(content.includes('class="dark"')).toBe(theme === "dark");
  }
});

it("uses only fixed attribute strings for any stored value, including prototype names and markup", () => {
  const index = new TextEncoder().encode(html);
  for (const value of [
    "system",
    "sepia",
    "__proto__",
    "constructor",
    'dark" onload="alert(1)',
    "<script>alert(1)</script>",
    null,
    {},
    ["dark"],
  ]) {
    expect(new TextDecoder().decode(indexWithTheme(index, value))).toBe(html);
  }
  expect(new TextDecoder().decode(indexWithTheme(index, "dark"))).toBe(
    html.replace("<html", '<html data-theme="dark" class="dark"'),
  );
  expect(new TextDecoder().decode(indexWithTheme(index, "light"))).toBe(
    html.replace("<html", '<html data-theme="light"'),
  );
});

it("paints the one mode a brand offers whatever a person stored, so a light only app never starts dark", async () => {
  const lightOnly = createApp({
    pool,
    auth: built.auth,
    gitSha: "theme",
    logger,
    spa: { index: new TextEncoder().encode(html), assets: new Map() },
    brand: loadBrand(
      bakedProject({}, brandJson({ modes: ["light"], default_mode: "light" })),
    ),
  });
  for (const theme of ["dark", "light", "system"]) {
    const cookie = await signIn(built, ["viewer"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (session === null) throw new Error("No test session");
    await migrator.query('update "user" set theme = $1 where id = $2', [
      theme,
      session.user.id,
    ]);
    const content = await (
      await from(lightOnly, "/catalog", { headers: { cookie } })
    ).text();
    expect(content).toContain('<html data-theme="light" lang="en">');
    expect(content).not.toContain('class="dark"');
  }
  for (const value of ["dark", 'dark" onload="alert(1)', null, {}]) {
    expect(
      new TextDecoder().decode(indexWithTheme(index(), value, ["light"])),
    ).toBe(html.replace("<html", '<html data-theme="light"'));
    expect(
      new TextDecoder().decode(indexWithTheme(index(), value, ["dark"])),
    ).toBe(html.replace("<html", '<html data-theme="dark" class="dark"'));
  }
});

it("paints the anonymous index in the one mode a brand offers, with a dark rail too", async () => {
  for (const [modes, rail] of [
    [["light"], "dark"],
    [["light"], "light"],
    [["dark"], "dark"],
  ] as const) {
    const open = createApp({
      pool,
      auth: {
        ...built.auth,
        anonymous: { version: 1, roles: ["viewer"] },
        anonymousLimits: createAnonymousLimits(undefined, () =>
          Promise.resolve({ bavail: 500, blocks: 1000 }),
        ),
      },
      gitSha: "theme",
      logger,
      spa: { index: new TextEncoder().encode(html), assets: new Map() },
      brand: loadBrand(
        bakedProject(
          {},
          brandJson({
            modes: [...modes],
            default_mode: modes[0],
            components: { ...brandJson().components, rail: { style: rail } },
          }),
        ),
      ),
    });
    const response = await from(open, "/catalog");
    expect(response.status).toBe(200);
    const content = await response.text();
    expect(content).toContain(
      modes[0] === "light"
        ? '<html data-theme="light" lang="en">'
        : '<html data-theme="dark" class="dark" lang="en">',
    );
    expect(content.includes('class="dark"')).toBe(modes[0] === "dark");
  }
});

const index = () => new TextEncoder().encode(html);

it("serves the unadorned index when the real database role cannot read a theme", async () => {
  const denied = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  try {
    expect(
      new TextDecoder().decode(
        await personIndex(
          new TextEncoder().encode(html),
          "absent",
          denied,
          logger,
        ),
      ),
    ).toBe(html);
  } finally {
    await denied.end();
  }
});
