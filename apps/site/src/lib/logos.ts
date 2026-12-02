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
  DuckDB: "duckdb",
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
