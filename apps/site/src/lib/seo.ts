// What a page tells search engines beyond its text: the title that fits a
// result, the picture a shared link shows, and the schema.org data of what the
// page visibly shows. Nothing here claims a rating, a review or a person.
import { existsSync } from "node:fs";
import { GITHUB, LINKS, repositoryLink } from "../links";
import { jsonLd } from "./articles";

const NAME = "Metrics Book";
const SUFFIX = ` | ${NAME}`;

/** A result cuts a title off past 60 characters: the name goes first. */
export const fitTitle = (title: string): string =>
  title.length > 60 && title.endsWith(SUFFIX)
    ? title.slice(0, -SUFFIX.length)
    : title;

/** The page's own picture in public/og/, or the site's. The build's folder is apps/site. */
export const socialImage = (path: string): string => {
  const own = `/og${path.slice(0, -1)}.png`;
  return path !== "/" && existsSync(`public${own}`) ? own : "/og.png";
};

// Each page's name, as the header's menu has it.
const NAMES: Record<string, string> = {
  [LINKS.build]: "Build",
  [LINKS.buildFormat]: "Project format",
  [LINKS.buildStandards]: "Standards",
  [LINKS.buildTemplates]: "Templates and skills",
  [LINKS.buildChecks]: "Checks",
  [LINKS.buildReview]: "Branches and review",
  [LINKS.read]: "Read",
  [LINKS.dataApps]: "Data apps",
  [LINKS.goals]: "Goals",
  [LINKS.catalog]: "Metric catalog",
  [LINKS.guides]: "Guides",
  [LINKS.ask]: "Ask",
  [LINKS.askMcp]: "MCP connector",
  [LINKS.askCli]: "CLI",
  [LINKS.askApi]: "API",
  [LINKS.askFrontend]: "Your own UI",
  [LINKS.askSyncs]: "Syncs",
  [LINKS.govern]: "Govern",
  [LINKS.governAccess]: "Access",
  [LINKS.governAudit]: "Audit log",
  [LINKS.governMasking]: "Masking",
  [LINKS.governServer]: "Your server",
  [LINKS.plan]: "Plan",
  [LINKS.budgets]: "Budgets",
  [LINKS.notes]: "Notes",
  [LINKS.integrations]: "Integrations",
  [LINKS.pricing]: "Pricing",
  [LINKS.manifesto]: "Manifesto",
  [LINKS.privacy]: "Privacy",
  [LINKS.compare]: "Compare",
  [LINKS.blog]: "Blog",
  [LINKS.glossary]: "Glossary",
  [LINKS.news]: "What's new",
};

/** The way from the front page to this one, or nothing for the front page and the 404. */
export function breadcrumbs(
  path: string,
  name: string | undefined,
  site: URL,
): string | undefined {
  const parts = path.split("/").filter(Boolean);
  const leaf = name ?? NAMES[path];
  if (parts.length === 0 || !leaf) return undefined;
  const above = parts
    .slice(0, -1)
    .map((_, i) => `/${parts.slice(0, i + 1).join("/")}/`);
  const trail: [string, string | undefined][] = [
    ["/", NAME],
    ...above.map((up): [string, string | undefined] => [up, NAMES[up]]),
    [path, leaf],
  ];
  return jsonLd({
    "@type": "BreadcrumbList",
    itemListElement: trail.map(([to, label], i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: label,
      item: new URL(to, site),
    })),
  });
}

/** The front page: who makes it, the site, and the software, free under Apache 2.0. */
export function home(description: string, site: URL): string {
  const id = (name: string) => new URL(`/#${name}`, site).href;
  const publisher = { "@id": id("organization") };
  const repository = repositoryLink();
  return jsonLd({
    "@graph": [
      {
        "@type": "Organization",
        "@id": id("organization"),
        name: NAME,
        url: site,
        logo: new URL("/apple-touch-icon.png", site),
        ...(repository ? { sameAs: [GITHUB] } : {}),
      },
      {
        "@type": "WebSite",
        "@id": id("website"),
        name: NAME,
        url: site,
        publisher,
      },
      {
        "@type": "SoftwareApplication",
        name: NAME,
        description,
        url: site,
        applicationCategory: "BusinessApplication",
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: 0, priceCurrency: "USD" },
        publisher,
      },
    ],
  });
}
