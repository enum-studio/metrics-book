// Writes robots.txt, sitemap.xml and llms.txt into the built site, for search
// engines and AI assistants. All three come from the built pages: a new page
// is in them without a list to keep, in its own title and description. The
// docs have their own sitemap and llms.txt under /docs, which these point to.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LINKS } from "../src/links.ts";

export const ORIGIN = "https://metricsbook.io";
// The product menu's groups, the comparisons and the blog. Any other page goes under "More".
const GROUPS = {
  Build: LINKS.build,
  Read: LINKS.read,
  Ask: LINKS.ask,
  Govern: LINKS.govern,
  Plan: LINKS.plan,
  Compare: LINKS.compare,
  Blog: LINKS.blog,
};
// The docs pages that say what it takes, what it costs and when it does not fit.
const DOCS = [
  LINKS.quickstart,
  LINKS.why,
  LINKS.cost,
  LINKS.howItWorks,
  LINKS.connectMcp,
  LINKS.openSource,
  LINKS.changelog,
];

const ENTITIES = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&#34;": '"' };
const text = (html) =>
  html.replace(/&(?:amp|quot|#39|#34);/g, (entity) => ENTITIES[entity]);

function found(source, pattern, file, what) {
  const match = pattern.exec(source);
  if (!match) throw new Error(`${file} has no ${what}.`);
  return text(match[1]);
}

/** Each page of the site but the 404, in the order src/links.ts names them. */
function sitePages(dist) {
  const order = Object.values(LINKS);
  // A page the links do not name, such as a blog post, comes last.
  const place = (path) => order.indexOf(path) + 1 || order.length + 1;
  return readdirSync(dist, { recursive: true })
    .filter((file) => /(^|\/)index\.html$/.test(file))
    .filter((file) => !file.startsWith("docs/"))
    .map((file) => {
      const html = readFileSync(join(dist, file), "utf8");
      const title = found(html, /<title>([^<]+)<\/title>/, file, "title");
      return {
        path: `/${file.slice(0, -"index.html".length)}`,
        // Only a post has a true date of its last change: its updated day,
        // else the day it came out. The image build has no git history, and
        // the build's own time would be false, so no other page says one.
        lastmod: /"@type":"BlogPosting".*?"dateModified":"([\d-]+)"/.exec(
          html,
        )?.[1],
        title: title.replace(/ \| Metrics Book$/, ""),
        description: found(
          html,
          /<meta name="description" content="([^"]+)"/,
          file,
          "description",
        ),
      };
    })
    .sort((a, b) => place(a.path) - place(b.path));
}

/**
 * A docs page as its Markdown copy opens: "# title", then "> description". It
 * links the copy, or the page itself where the copy leaves the text out
 * (markdownBody in apps/docs/src/lib/llms.ts).
 */
function docsPage(dist, path) {
  const copy = `${path.slice(0, -1)}.md`;
  const markdown = readFileSync(join(dist, copy), "utf8");
  return {
    path: markdown.includes("\nThis page computes its figures") ? path : copy,
    title: found(markdown, /^# (.+)$/m, copy, "title"),
    description: found(markdown, /^> (.+)$/m, copy, "description"),
  };
}

function llms(pages, docs) {
  const line = ({ path, title, description }) =>
    `- [${title}](${ORIGIN}${path}): ${description}`;
  const home = pages.find(({ path }) => path === "/");
  const rest = pages.filter((page) => page !== home);
  const groups = Object.entries(GROUPS).map(([label, path]) => [
    label,
    rest.filter((page) => page.path.startsWith(path)),
  ]);
  const grouped = new Set(groups.flatMap(([, members]) => members));
  groups.push(["More", rest.filter((page) => !grouped.has(page))]);
  return [
    "# Metrics Book",
    `> ${home.description}`,
    "Metrics Book is open source under Apache 2.0 and runs on one Linux server you control. dlt loads the data, dbt transforms it, DuckDB serves it and anfra holds the metric definitions. An agent works on it through files in git, the mb command line and an MCP connector.",
    "## Docs",
    [
      `- [Every docs page](${ORIGIN}/docs/llms.txt): the index of the docs, each page as Markdown.`,
      ...docs.map(line),
    ].join("\n"),
    "## Try it",
    [
      `- [Live demo](${LINKS.demo}): a sample shop on sample data, open to anyone with no sign-in.`,
      `- [Source code](${LINKS.github}): the repository on GitHub.`,
    ].join("\n"),
    ...groups.flatMap(([label, members]) =>
      members.length ? [`## ${label}`, members.map(line).join("\n")] : [],
    ),
  ]
    .join("\n\n")
    .concat("\n");
}

const robots = `# Search engines and AI assistants are welcome to read every page.
User-agent: *
Allow: /

Sitemap: ${ORIGIN}/sitemap.xml
Sitemap: ${ORIGIN}/docs/sitemap-index.xml
`;

const sitemap = (pages) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages
  .map(({ path, lastmod }) => {
    const changed = lastmod ? `<lastmod>${lastmod}</lastmod>` : "";
    return `  <url><loc>${ORIGIN}${path}</loc>${changed}</url>`;
  })
  .join("\n")}
</urlset>
`;

/**
 * Runs after the docs are copied to dist/docs: it reads their Markdown. An
 * edition has no docs of its own, so it names the site that holds them.
 */
export function writePageFiles(dist, docsIn = dist) {
  const pages = sitePages(dist);
  const docs = DOCS.map((path) => docsPage(docsIn, path));
  writeFileSync(join(dist, "robots.txt"), robots);
  writeFileSync(join(dist, "sitemap.xml"), sitemap(pages));
  writeFileSync(join(dist, "llms.txt"), llms(pages, docs));
}
