// The logos of the projects, products and companies the site names, by the
// name the page shows. Each file in src/assets/logos/ is vendored from an
// official source listed in its SOURCES.md, rebuilt from its path data alone;
// logos_security_test.ts refuses anything that could run or fetch. A name
// with no entry stays text: see SOURCES.md for the names left out and why.
const files: Record<string, string | undefined> = import.meta.glob<string>(
  "../assets/logos/*.svg",
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

/** The shown name, then the file in src/assets/logos/ without ".svg". */
export const LOGOS: Record<string, string | undefined> = {
  // What Metrics Book is built on, and its warehouses.
  "dbt Core": "dbt",
  anfra: "anfra",
  dlt: "dlt",
  Postgres: "postgresql",
  BigQuery: "bigquery",
  Snowflake: "snowflake",
  // Agents, clients and where the code lives.
  Claude: "claude",
  "Claude Code": "claude",
  Cursor: "cursor",
  "Any MCP client": "mcp",
  "MCP connector": "mcp",
  GitHub: "github",
  // dlt's sources and destinations.
  Shopify: "shopify",
  "Google Ads": "google-ads",
  "Facebook Ads": "facebook",
  "Google Analytics": "google-analytics",
  Matomo: "matomo",
  Stripe: "stripe",
  HubSpot: "hubspot",
  Zendesk: "zendesk",
  Airtable: "airtable",
  Asana: "asana",
  "Google Sheets": "google-sheets",
  Jira: "jira",
  Notion: "notion",
  Personio: "personio",
  Kafka: "kafka",
  MongoDB: "mongodb",
  "Postgres replication": "postgresql",
  "Chess.com": "chess-com",
  Scrapy: "scrapy",
  Strapi: "strapi",
  ClickHouse: "clickhouse",
  Databricks: "databricks",
  "SQL database via SQLAlchemy": "sqlalchemy",
  Qdrant: "qdrant",
};

/** The vendored SVG for a shown name, or undefined when the name stays text. */
export function logo(name: string): string | undefined {
  const file = LOGOS[name];
  if (file === undefined) return undefined;
  const svg = files[`../assets/logos/${file}.svg`];
  if (svg === undefined)
    throw new Error(`src/assets/logos/${file}.svg is missing for ${name}.`);
  return svg;
}

/** Each one-colour logo's brand colour, by file: from the owner's own file
 * (dbt, dlt) or the hex Simple Icons records for it at the pinned commit
 * (SOURCES.md). A file not listed carries its own colours (anfra). */
export const BRAND: Record<string, string | undefined> = {
  airtable: "#18BFFF",
  asana: "#F06A6A",
  bigquery: "#669DF6",
  "chess-com": "#81B64C",
  claude: "#D97757",
  clickhouse: "#FFCC01",
  cursor: "#000000",
  databricks: "#FF3621",
  dbt: "#FF694A",
  dlt: "#59C1D5",
  facebook: "#0866FF",
  github: "#181717",
  "google-ads": "#4285F4",
  "google-analytics": "#E37400",
  "google-sheets": "#34A853",
  hubspot: "#FF7A59",
  jira: "#0052CC",
  kafka: "#231F20",
  matomo: "#3152A0",
  mcp: "#000000",
  mongodb: "#47A248",
  notion: "#000000",
  personio: "#000000",
  postgresql: "#4169E1",
  qdrant: "#DC244C",
  scrapy: "#60A839",
  shopify: "#7AB55C",
  snowflake: "#29B5E8",
  sqlalchemy: "#D71F00",
  strapi: "#4945FF",
  stripe: "#635BFF",
  zendesk: "#03363D",
};

/** The page behind a logo in each theme: --surface in packages/tokens/tokens.css. */
export const SURFACE = { light: "#ffffff", dark: "#191e22" } as const;

/** A brand colour must stand this far off the page, or the logo takes the ink. The
 * dark page asks for more: a deep blue or red there reads as a shadow at 3.5. */
export const MIN_CONTRAST = { light: 2, dark: 4 } as const;

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast ratio of two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** The CSS colour a logo draws in: its brand colour in each theme where it
 * stands MIN_CONTRAST off the page, the ink where it would vanish (a black
 * mark in dark, a yellow one in light), as owners' one-colour versions are
 * used. Undefined when the logo is ink in both themes or has its own colours. */
export function logoColour(name: string): string | undefined {
  const file = LOGOS[name];
  const brand = file === undefined ? undefined : BRAND[file];
  if (brand === undefined) return undefined;
  const shown = (theme: keyof typeof SURFACE) =>
    contrast(brand, SURFACE[theme]) >= MIN_CONTRAST[theme]
      ? brand
      : "currentColor";
  const [light, dark] = [shown("light"), shown("dark")];
  if (light === "currentColor" && dark === "currentColor") return undefined;
  return `light-dark(${light}, ${dark})`;
}
