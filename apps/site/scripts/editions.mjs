// The editions: the site as it will be on each day to come on which a post or a
// word goes live. An edition holds only the files that differ from today's site
// in dist/, and nginx looks there first once its day has begun. So one image
// publishes by itself, with no build on the day.

import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SWITCH_HOUR } from "../src/lib/schedule.ts";
import { ORIGIN, writePageFiles } from "./page-files.mjs";

const AT_ONCE = 3;
const HOUR = String(SWITCH_HOUR).padStart(2, "0");
// Where the image keeps today's site and the editions (Dockerfile).
const TODAY = "/usr/share/nginx/html";
const EDITIONS = "/usr/share/nginx/editions";

/**
 * A pattern that finds this time or any later one at the start of an ISO time.
 * Both have the same shape, so a later one has a larger digit at the first
 * place where they differ.
 */
function fromThenOn(time) {
  const later = [...time].flatMap((digit, i) =>
    /[0-8]/.test(digit) ? [`${time.slice(0, i)}[${Number(digit) + 1}-9]`] : [],
  );
  return `^(?:${[...later, time].join("|")})`;
}

/** nginx's map from its clock, in UTC, to the folder of the edition in force. */
export function editionMap(days) {
  // The first pattern that fits wins, so the newest edition stands first.
  const lines = days
    .toSorted()
    .reverse()
    .map((day) => `    "~${fromThenOn(`${day}T${HOUR}`)}" ${EDITIONS}/${day};`);
  return [
    "# Written by apps/site/scripts/editions.mjs: the site in force at this hour.",
    "map $time_iso8601 $edition {",
    `    default ${TODAY};`,
    ...lines,
    "}\n",
  ].join("\n");
}

/** Every file of a folder, as a path from it. */
const filesOf = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name).slice(folder.length + 1),
    );

/**
 * Copies the files that are new or changed since today's site into the edition.
 * Each carries the edition's own hour as its time, which nginx makes its ETag
 * and Last-Modified from: a browser that holds the page of another edition gets
 * the new one, also when both were built in one second and are equally long.
 */
export function keepChanges({ built, today, edition, day }) {
  const time = new Date(`${day}T${HOUR}:00:00Z`);
  const changed = filesOf(built).filter((file) => {
    const old = join(today, file);
    return (
      !existsSync(old) ||
      !readFileSync(join(built, file)).equals(readFileSync(old))
    );
  });
  for (const file of changed) {
    mkdirSync(dirname(join(edition, file)), { recursive: true });
    copyFileSync(join(built, file), join(edition, file));
    utimesSync(join(edition, file), time, time);
  }
  return changed;
}

const LINK = /<[a-z][^>]*?\s(?:href|src)="([^"]*)"/g;
const SCRIPT = /<script\b([^>]*)>[\s\S]*?<\/script>/g;

/**
 * The internal links of a folder's pages that lead nowhere on that day, as
 * lines that name the day, the page and the link. `site` lists the folders the
 * day's site is served from, `goesLive` the day of each page to come. The docs
 * of a release are left out: they were built with it.
 */
export function deadLinks({ day, pages, site, goesLive }) {
  const known = new Map();
  const exists = (path) => {
    if (!known.has(path))
      known.set(
        path,
        site.some((folder) =>
          path.endsWith("/")
            ? existsSync(join(folder, path, "index.html"))
            : existsSync(join(folder, path)),
        ),
      );
    return known.get(path);
  };
  return filesOf(pages)
    .filter((file) => file.endsWith(".html") && !/^docs\/\d/.test(file))
    .flatMap((file) => {
      const path = `/${file.replace(/(^|\/)index\.html$/, "$1")}`;
      const html = readFileSync(join(pages, file), "utf8");
      const links = html
        .replace(SCRIPT, "<script$1></script>")
        .matchAll(LINK)
        .map(([, link]) => link.replaceAll("&amp;", "&"));
      return [...new Set(links)].flatMap((link) => {
        if (/^(?:[a-z][a-z+.-]*:|\/\/)/i.test(link) && !link.startsWith(ORIGIN))
          return [];
        const { pathname } = new URL(link, `${ORIGIN}${path}`);
        const to = decodeURIComponent(pathname);
        if (exists(to)) return [];
        const later = goesLive.get(to.replace(/\/?$/, "/"));
        const why = later
          ? `goes live on ${later}. Only \`related\` may name a later page`
          : "is no page or file";
        return [`${day}: ${path} links ${link}, which ${why}.`];
      });
    });
}

/** Stops the build when a page of that day links to one that isn't there. */
export function refuseDeadLinks(options) {
  const dead = deadLinks(options);
  if (dead.length) throw new Error(`Dead links:\n${dead.join("\n")}`);
}

const buildOne = (work, day) =>
  new Promise((resolve, reject) => {
    const script = fileURLToPath(new URL("edition.mjs", import.meta.url));
    spawn(process.execPath, [script, work], {
      stdio: "inherit",
      env: { ...process.env, MB_SITE_DAY: day },
    })
      .on("error", reject)
      .on("exit", (code) =>
        code === 0
          ? resolve()
          : reject(new Error(`The site of ${day} did not build.`)),
      );
  });

/**
 * Builds the site of each day beside today's in `dist`, a few at once, and
 * keeps what differs in `editions/<day>/`.
 */
export async function buildEditions({ days, dist, editions, work, goesLive }) {
  const left = [...days];
  const next = async () => {
    for (let day = left.shift(); day; day = left.shift()) {
      const folder = join(work, day);
      const built = join(folder, "dist");
      const edition = join(editions, day);
      await buildOne(folder, day);
      writePageFiles(built, dist);
      const changed = keepChanges({ built, today: dist, edition, day });
      rmSync(folder, { recursive: true });
      const site = [edition, dist];
      refuseDeadLinks({ day, pages: edition, site, goesLive });
      console.log(`Edition ${day}: ${changed.length} files differ.`);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
}
