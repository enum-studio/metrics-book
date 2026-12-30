#!/usr/bin/env node
// Builds the whole of metricsbook.io into dist/: the docs first, built for the
// public site (MB_DOCS_SITE=1), then the landing page, then the docs build
// copied to dist/docs. The copy has to come last, because the landing page's
// `astro build` empties apps/site/dist first. robots.txt, sitemap.xml and
// llms.txt are written from the built pages after it.
//
// dist/ is the site of today, in UTC, or of the day in MB_SITE_DAY. Beside it,
// editions/<day>/ gets what changes on each day to come on which a page goes
// live (editions.mjs), editions/editions.conf tells nginx which one is in force,
// and editions/editions.json names the days for the tests.
//
//   pnpm --filter @metrics-book/site build

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSchedule, refusalText } from "../src/lib/schedule.ts";
import { installDocsVersions } from "./docs-versions.mjs";
import { buildEditions, editionMap, refuseDeadLinks } from "./editions.mjs";
import { writePageFiles } from "./page-files.mjs";

const SITE = fileURLToPath(new URL("..", import.meta.url));
const DOCS = join(SITE, "../docs");
const DIST = join(SITE, "dist");
const EDITIONS = join(SITE, "editions");

const run = (command, words, env = {}) =>
  execFileSync(command, words, {
    cwd: SITE,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });

const { day, days, refusals } = readSchedule(join(SITE, "src/content"));
if (refusals.length) throw new Error(refusalText(refusals));

run("pnpm", ["--filter", "@metrics-book/docs", "build"], {
  MB_DOCS_SITE: "1",
});
run("pnpm", ["exec", "astro", "build"], { MB_SITE_DAY: day });

const from = join(DOCS, "dist");
if (!existsSync(join(from, "index.html")))
  throw new Error(`${from} holds no docs build.`);
cpSync(from, join(DIST, "docs"), { recursive: true });
writePageFiles(DIST);
await installDocsVersions({
  manifest: JSON.parse(readFileSync(join(SITE, "docs-versions.json"), "utf8")),
  distDocs: join(DIST, "docs"),
});

const goesLive = new Map(
  days.flatMap(({ day, posts, words }) =>
    [...posts, ...words].map(({ path }) => [path, day]),
  ),
);
refuseDeadLinks({ day, pages: DIST, site: [DIST], goesLive });

rmSync(EDITIONS, { recursive: true, force: true });
mkdirSync(EDITIONS);
const later = days.map(({ day }) => day);
const work = join(SITE, "node_modules/.astro/editions");
rmSync(work, { recursive: true, force: true });
await buildEditions({
  days: later,
  dist: DIST,
  editions: EDITIONS,
  work,
  goesLive,
});
writeFileSync(join(EDITIONS, "editions.conf"), editionMap(later));
writeFileSync(
  join(EDITIONS, "editions.json"),
  `${JSON.stringify({ day, editions: later }, null, 2)}\n`,
);
