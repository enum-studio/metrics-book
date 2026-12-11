import { BOTTLE_ROLES } from "@metrics-book/charts";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandJson, PNG, SVG } from "./brand.js";
import { type CatalogDataset, writeProjectCatalog } from "./project-catalog.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * The project the api image's own dist/main.js starts from, mounted read-only
 * at PROJECT_ROOT: the example stack, no service accounts, no reports or pages,
 * a brand, and a catalog of these datasets. Extra files are added or replace
 * these. Readable by the image's user, whoever made the folder.
 */
export function writeApiProject(
  root: string,
  datasets: CatalogDataset[],
  extra: Record<string, string | Buffer> = {},
): void {
  writeProjectCatalog(root, { datasets });
  const files: Record<string, string | Buffer> = {
    "stack.yml": readFileSync(join(ROOT, "examples/ecommerce/stack.yml")),
    "access/service_accounts.yml": "[]",
    "catalog/reports.json": JSON.stringify({ reports: [] }),
    "catalog/pages.json": JSON.stringify({
      shell: { groups: [], filters: [], exports: [], csv: false },
      pages: [],
      actions: [],
      record_types: [],
      connections: [],
      alert_rules: [],
    }),
    "brand/brand.json": JSON.stringify(brandJson()),
    "brand/palette.css": `:root { ${Object.entries(BOTTLE_ROLES)
      .map(([role, color]) => `--mb-${role}: ${color};`)
      .join(" ")} }`,
    "brand/mark.svg": SVG,
    "brand/mark-dark.svg": SVG,
    "brand/favicon.svg": SVG,
    "brand/favicon.ico": PNG,
    "brand/icon-192.png": PNG,
    "brand/icon-512.png": PNG,
    "brand/social.png": PNG,
    ...extra,
  };
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  }
  for (const folder of [
    root,
    ...["access", "catalog", "brand"].map((name) => join(root, name)),
  ])
    chmodSync(folder, 0o755);
}
