// Every source the public copy cites: the front page and the README's
// footnotes (src/pages/test_readme_sync.py holds the README to these words).
// A section that cites a source folds its own sources under it
// (SourceFold.astro), so every number it shows names one of these. A command
// in a detail sits in backticks, as in the README, and renders as code.
import stars from "../data/stars.json";
import { LINKS } from "../links";
import { longDate } from "./stars";

export const SOURCES = [
  {
    key: "dbt",
    publisher: "dbt Labs",
    title: "Semantic Layer vs. Text-to-SQL: 2026 Benchmark Update",
    href: LINKS.dbtSemanticLayerBenchmark,
    date: "7 April 2026",
    detail:
      "11 questions from the ACME Insurance benchmark, each asked 20 times, with Claude Sonnet 4.6 and GPT-5.3 Codex. Run by dbt Labs, which makes a semantic layer. The counts on this page apply its overall scores, 64.5% and 72.7%, to the 220 answers.",
  },
  {
    key: "stars",
    publisher: "GitHub",
    title: "REST API endpoints for repositories",
    href: LINKS.githubRepositoryApi,
    date: `Read ${longDate(stars.read)}`,
    detail:
      "Each project's stargazers_count, read by apps/site/scripts/stars.mjs. A star is a bookmark on GitHub, not a measure of use.",
  },
  {
    key: "cost",
    publisher: "Metrics Book",
    title: "What it costs",
    href: LINKS.cost,
    date: "Prices read 27 October 2026",
    detail:
      "Our own calculation from list prices for Hetzner, Google Cloud and Snowflake, in EU regions before VAT, with the server sized from our TPC-H measurement. Every input and the method are on the cost page. Rerun it with `pnpm --filter @metrics-book/docs costs`.",
  },
  {
    key: "sigma",
    publisher: "Sigma Computing",
    title:
      "New Research from Sigma Computing Reveals Frustration, Embarrassment, and Insecurity Dominate the Data Conversation",
    href: LINKS.sigmaDataSurvey,
    date: "16 June 2020",
    detail:
      "Survey by Atomik Research of 801 data experts and 800 business staff at US companies with 201 to 10,000 employees, March 2020. Commissioned by Sigma.",
  },
  {
    key: "anthropic",
    publisher: "Anthropic",
    title: "How Anthropic enables self-service data analytics with Claude",
    href: LINKS.anthropicSelfServiceAnalytics,
    date: "3 June 2026",
    detail: "Anthropic's own report on its internal analytics.",
  },
  {
    key: "motherduck",
    publisher: "MotherDuck",
    title: "Agents Don't Query Like Humans Do",
    href: LINKS.motherduckAgentQueries,
    date: "2 September 2026",
    detail:
      "Queries from MotherDuck's MCP server compared with its web interface over two weeks. MotherDuck's own usage data.",
  },
  {
    key: "google",
    publisher: "Google Cloud",
    title: "BigQuery pricing",
    href: LINKS.bigQueryPricing,
    date: "Read 29 October 2026",
    detail:
      "List price: at least 10 MB processed per table referenced in each query.",
  },
  {
    key: "snowflake",
    publisher: "Snowflake",
    title: "Overview of warehouses",
    href: LINKS.snowflakeWarehouses,
    date: "Read 29 October 2026",
    detail: "Documentation: a 60-second minimum each time a warehouse starts.",
  },
  {
    key: "powerbi",
    publisher: "Microsoft",
    title: "Power BI pricing",
    href: LINKS.powerBiPricing,
    date: "Read 26 December 2026",
    detail:
      "List price in USD: Power BI Pro at $14.00 per user a month, paid yearly, and Premium Per User at $24.00. Sharing reports needs Pro or Premium; publishing to a Fabric capacity needs a Pro licence too.",
  },
  {
    key: "tableau",
    publisher: "Tableau",
    title: "Tableau Pricing for Teams & Organizations",
    href: LINKS.tableauPricing,
    date: "Read 26 December 2026",
    detail:
      "List price in USD, per user a month, billed annually. Standard edition: Creator $75, Explorer $42 and Viewer $15. Enterprise edition: Creator $115, Explorer $70 and Viewer $35. Every contract needs a Creator. Tableau+ is the premium package for AI-powered analytics, through sales.",
  },
  {
    key: "powerbifeatures",
    publisher: "Microsoft",
    title: "Power BI features by licence type",
    href: LINKS.powerBiFeatures,
    date: "Read 26 December 2026",
    detail:
      "Microsoft's documentation: with Pro a model holds up to 1 GB and refreshes eight times a day. Premium and Fabric allow more. On a capacity of F64 or larger, people who only read need no Pro licence.",
  },
  {
    key: "fabric",
    publisher: "Microsoft",
    title: "Microsoft Fabric licences",
    href: LINKS.fabricLicences,
    date: "Read 26 December 2026",
    detail:
      "The prices are from Microsoft's Azure price list for West Europe: $0.22 per capacity unit an hour, for a month of 30 days running day and night. Storage is extra. A year paid ahead costs less, and a capacity can be paused.",
  },
  {
    key: "fivetran",
    publisher: "Fivetran",
    title: "Pricing",
    href: LINKS.fivetranPricing,
    date: "Read 26 December 2026",
    detail:
      "Fivetran's own example for a company of 1 to 200 people: Facebook Ads, Google Analytics 4, Marketo and Google Ads at median use. It is not sized to 1 TB, and small volumes are free.",
  },
  {
    key: "dbtprice",
    publisher: "dbt Labs",
    title: "Pricing",
    href: LINKS.dbtPricing,
    date: "Read 26 December 2026",
    detail:
      "The Starter plan at $100 per user a month. dbt Core is free, and Metrics Book uses that.",
  },
  {
    key: "retool",
    publisher: "Retool",
    title: "Pricing",
    href: LINKS.retoolPricing,
    date: "Read 26 December 2026",
    detail:
      "Business plan, paid yearly: EUR 46 for each builder and EUR 14 for each internal user a month. The page lists single sign-on and git source control as not included in Business.",
  },
  {
    key: "looker",
    publisher: "Google Cloud",
    title: "Looker pricing",
    href: LINKS.lookerPricing,
    date: "Read 10 December 2026",
    detail:
      "A platform fee and named user licences, each through sales on an annual commitment. From 1 February 2027, conversational analytics beyond each instance's monthly token pool is billed per token: $3.00 per million input and $20.00 per million output.",
  },
  {
    key: "dlt",
    publisher: "dltHub",
    title: "Getting started",
    href: LINKS.dltGettingStarted,
    date: "Read 3 December 2026",
    detail:
      "dltHub's own docs: dlt is an open-source Python library that runs wherever Python runs. Shopify is one of dltHub's verified sources. There is no connector server because Metrics Book runs each pipeline as a step of a job.",
  },
  {
    key: "dbtskills",
    publisher: "dbt Labs",
    title: "dbt-agent-skills",
    href: LINKS.dbtAgentSkills,
    date: "Read 3 December 2026",
    detail:
      "dbt Labs' own agent skills for dbt, under Apache-2.0. Metrics Book installs six of them at the commit pinned in skills.lock.yml. That this makes dbt the best equipped is our judgement.",
  },
  {
    key: "duckdb",
    publisher: "DuckDB",
    title: "Why DuckDB",
    href: LINKS.duckdbWhy,
    date: "Read 3 December 2026",
    detail:
      "DuckDB's own description: it runs embedded in the host process, with no database server to install, update or maintain. The server it runs on still costs money; the cost page has the numbers.",
  },
  {
    key: "anfra",
    publisher: "Holistics",
    title: "anfra README",
    href: LINKS.anfraReadme,
    date: "Read 3 December 2026",
    detail:
      "Holistics' own description: models, datasets and metrics live as code, apps use the same definitions through anfra's SDK, and an MCP server lets an agent read the models and metrics.",
  },
  {
    key: "cerbos",
    publisher: "Cerbos",
    title: "Validating and testing policies",
    href: LINKS.cerbosCompile,
    date: "Read 3 December 2026",
    detail:
      "Cerbos' docs: `cerbos compile` checks the policies and runs the test suites beside them. Metrics Book runs it in `mb check` whenever a project's access rules change.",
  },
  {
    key: "closed",
    publisher: "Holistics",
    title: "anfra DEVELOPMENT.md",
    href: LINKS.anfraDevelopment,
    date: "Read 29 October 2026",
    detail:
      "anfra's own development guide: its compiler and query runner come from holistics/holistics-core and holistics/canal, whose releases are private.",
  },
] as const;

export type SourceKey = (typeof SOURCES)[number]["key"];

/** A detail in parts: plain text, and each `command` as code. */
export function detailParts(detail: string): { text: string; code: boolean }[] {
  return detail
    .split("`")
    .map((text, at) => ({ text, code: at % 2 === 1 }))
    .filter((part) => part.text !== "");
}

/** The sources a section cites, in the order it cites them. */
export function citedSources(keys: readonly SourceKey[]) {
  if (new Set(keys).size !== keys.length)
    throw new Error(`A section lists a source twice: ${keys.join(", ")}.`);
  return keys.map((key) => {
    const source = SOURCES.find((s) => s.key === key);
    if (!source) throw new Error(`No source ${key}.`);
    return source;
  });
}
