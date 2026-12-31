// Builds the site of MB_SITE_DAY into <folder>/dist, with a cache of its own, so
// that editions.mjs can run a few at once. The folder must be inside apps/site:
// outside it, Astro puts every build's working files in one place. The files of
// public/ are left out: they are the same on every day, and dist/ has them.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "astro";

const [folder] = process.argv.slice(2);

await build({
  root: fileURLToPath(new URL("..", import.meta.url)),
  outDir: join(folder, "dist"),
  cacheDir: join(folder, "cache"),
  publicDir: join(folder, "no-public-files"),
  logLevel: "warn",
});
