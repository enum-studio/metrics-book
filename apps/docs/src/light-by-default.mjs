// metricsbook.io's docs open light unless the reader picks dark, as the rest
// of the site does. Only the public build: a deployment's own docs share an
// origin with the product app, which follows the system setting
// (apps/web/src/shell/theme.ts), so they keep Starlight's provider and select.
//
// Starlight writes data-theme="dark" on every page's <html> and leaves the
// real theme to its head script (src/components/ThemeProvider.astro). A
// reader without JavaScript would get the dark page, so the public build
// writes light into the built pages. It changes an attribute, not a script,
// so the api's script hashes hold.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Starlight's theme parts the build replaces: the public build's only.
 * @param {boolean} publicSite
 * @returns {Record<string, string>}
 */
export function themeComponents(publicSite) {
  return publicSite
    ? {
        ThemeProvider: "./src/components/ThemeProvider.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
      }
    : {};
}

/**
 * The integrations the public build adds after Starlight.
 * @param {boolean} publicSite
 * @returns {import("astro").AstroIntegration[]}
 */
export function themeIntegrations(publicSite) {
  return publicSite ? [lightByDefault()] : [];
}

/** @param {string} html a built page */
export function lightRoot(html) {
  return html.replace(/(<html\b[^>]*?\sdata-theme=")dark(")/, "$1light$2");
}

/** @returns {import("astro").AstroIntegration} */
export function lightByDefault() {
  return {
    name: "metrics-book:light-by-default",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const root = fileURLToPath(dir);
        for (const file of await readdir(root, { recursive: true })) {
          if (!file.endsWith(".html")) continue;
          const path = join(root, file);
          const html = await readFile(path, "utf8");
          const light = lightRoot(html);
          if (light !== html) await writeFile(path, light);
        }
      },
    },
  };
}
