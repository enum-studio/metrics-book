// The docs for agents, after the llms.txt convention: /docs/llms.txt indexes
// every page in sidebar order, /docs/llms-full.txt holds them all, and every
// page has a Markdown copy at its address with .md on the end. The copies are
// the pages' own sources. An MDX page keeps its prose without the imports and
// components; one whose prose computes values as it builds points to the
// rendered page instead.

export interface DocsPage {
  id: string;
  title: string;
  description: string | undefined;
  body: string;
  mdx: boolean;
}

export type SidebarItem =
  | string
  | { label: string; slug: string }
  | { label: string; items: SidebarItem[] };

export interface SidebarGroup {
  label: string;
  items: SidebarItem[];
}

/** The page's own address under the docs base, such as /docs/quickstart/. */
export function pageUrl(base: string, id: string): string {
  return id === "index" ? `${base}/` : `${base}/${id}/`;
}

/** The address of a page's Markdown copy, such as /docs/quickstart.md. */
export function markdownUrl(base: string, id: string): string {
  return `${base}/${id}.md`;
}

function outsideCode(body: string): string {
  return body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
}

/** A link to an app screen (app:/goals) keeps its words: the docs have no app. */
function withoutAppLinks(body: string): string {
  return body.replace(/(?<!!)\[([^\]]+)\]\(app:[^)\s]*\)/g, "$1");
}

/** The page body an agent can read: MDX imports and components left out. */
export function markdownBody(page: DocsPage, renderedUrl: string): string {
  if (!page.mdx) return withoutAppLinks(page.body).trim();
  const prose = page.body
    .replace(/^import\s.+$/gm, "")
    .replace(/^<[A-Z][\s\S]*?\/>\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (/[{}<]/.test(outsideCode(prose)))
    return `This page computes its figures as it builds. Read it at ${renderedUrl}`;
  return prose;
}

/** One page as Markdown: its title, its description and its body. */
export function markdownCopy(page: DocsPage, renderedUrl: string): string {
  const head = [`# ${page.title}`];
  if (page.description) head.push(`> ${page.description}`);
  return `${head.join("\n\n")}\n\n${markdownBody(page, renderedUrl)}\n`;
}

function slugOf(item: string | { slug: string }): string {
  return typeof item === "string" ? item : item.slug;
}

/** A group's pages in order, with the label of the sub group each sits in. */
function leaves(
  items: readonly SidebarItem[],
  heading?: string,
): { heading?: string; slug: string }[] {
  return items.flatMap((item) =>
    typeof item !== "string" && "items" in item
      ? leaves(item.items, item.label)
      : [{ heading, slug: slugOf(item) }],
  );
}

/** /docs/llms.txt: every page by sidebar group, linked to its Markdown copy. */
export function llmsIndex(
  sidebar: readonly SidebarGroup[],
  pages: ReadonlyMap<string, DocsPage>,
  origin: string,
  base: string,
): string {
  const lines = [
    "# Metrics Book",
    "",
    "> Open-source BI that an AI agent builds, maintains and answers from, on one server. These docs are for the person who sets it up, the agent that runs it and the people who read the numbers.",
    "",
    `Every page is also Markdown at its address with .md on the end. All of them in one file: ${origin}${base}/llms-full.txt`,
  ];
  for (const group of sidebar) {
    lines.push("", `## ${group.label}`, "");
    let heading: string | undefined;
    for (const item of leaves(group.items)) {
      if (item.heading !== heading) {
        heading = item.heading;
        if (heading !== undefined) {
          if (lines.at(-1) !== "") lines.push("");
          lines.push(`### ${heading}`, "");
        }
      }
      const page = pages.get(item.slug);
      if (!page)
        throw new Error(
          `The sidebar names ${item.slug}, which is not a docs page.`,
        );
      const link = `- [${page.title}](${origin}${markdownUrl(base, page.id)})`;
      lines.push(page.description ? `${link}: ${page.description}` : link);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** /docs/llms-full.txt: every page's Markdown copy, in sidebar order. */
export function llmsFull(
  sidebar: readonly SidebarGroup[],
  pages: ReadonlyMap<string, DocsPage>,
  origin: string,
  base: string,
): string {
  return sidebar
    .flatMap((group) => leaves(group.items).map((leaf) => leaf.slug))
    .map((id) => {
      const page = pages.get(id);
      if (!page)
        throw new Error(`The sidebar names ${id}, which is not a docs page.`);
      return `<!-- ${origin}${pageUrl(base, id)} -->\n${markdownCopy(page, `${origin}${pageUrl(base, id)}`)}`;
    })
    .join("\n");
}
