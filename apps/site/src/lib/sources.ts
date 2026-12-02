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
