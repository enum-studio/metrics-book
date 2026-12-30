// Every address the site links to, in one place. The docs paths are
// the public docs build's, which scripts/build.mjs puts under /docs.
export const GITHUB = "https://github.com/enum-studio/metrics-book";

// The repository has been public since 2 December 2026, so the site and the
// docs link to it: the header, the footer, the closing panel, and the docs'
// GitHub icon and edit links. False unlinks it everywhere again;
// src/links.test.ts covers both states.
export const REPOSITORY_PUBLIC = true;

/** The repository's address when it is public; otherwise none. */
export function repositoryLink(
  isPublic: boolean = REPOSITORY_PUBLIC,
): string | undefined {
  return isPublic ? GITHUB : undefined;
}

// The visitor counter: Umami on our own server, without cookies. Every page of
// the site and of its docs carries this inline script, which loads the counter
// on metricsbook.io only, so a local build, a preview and a test call nothing.
// The docs of a deployment never carry it. The id names the site in Umami and is
// no secret. /privacy/ says what is counted; data-umami-event names a click.
export const COUNTER = `if (location.hostname === "metricsbook.io") {
  const counter = document.createElement("script");
  counter.src = "https://stats.metricsbook.io/script.js";
  counter.dataset.websiteId = "99a23227-8504-401c-a5eb-737cf8afeaba";
  counter.dataset.excludeHash = "true";
  document.head.append(counter);
}`;

export const LINKS = {
  build: "/build/",
  buildFormat: "/build/project-format/",
  buildStandards: "/build/standards/",
  buildTemplates: "/build/templates/",
  buildChecks: "/build/checks/",
  buildReview: "/build/review/",
  read: "/read/",
  dataApps: "/read/data-apps/",
  goals: "/read/goals/",
  catalog: "/read/catalog/",
  guides: "/read/guides/",
  ask: "/ask/",
  askMcp: "/ask/mcp/",
  askCli: "/ask/cli/",
  askApi: "/ask/api/",
  askFrontend: "/ask/frontend/",
  askSyncs: "/ask/syncs/",
  govern: "/govern/",
  governAccess: "/govern/access/",
  governAudit: "/govern/audit/",
  governMasking: "/govern/masking/",
  governServer: "/govern/server/",
  plan: "/plan/",
  budgets: "/plan/budgets/",
  notes: "/plan/notes/",
  integrations: "/integrations/",
  pricing: "/pricing/",
  manifesto: "/manifesto/",
  privacy: "/privacy/",
  compare: "/compare/",
  comparePowerBi: "/compare/power-bi/",
  compareTableau: "/compare/tableau/",
  compareDataStack: "/compare/data-stack/",
  // Built once there is a post. The menus link it from then on.
  blog: "/blog/",
  glossary: "/glossary/",
  github: GITHUB,
  demo: "https://demo.metricsbook.io/",
  githubRepositoryApi:
    "https://docs.github.com/en/rest/repos/repos#get-a-repository",
  connectMcp: "/docs/guides/connecting-mcp/",
  cliCommands: "/docs/reference/cli/commands/",
  pagesGuide: "/docs/guides/pages/",
  catalogGuide: "/docs/guides/catalog/",
  apiAndMcp: "/docs/reference/api-and-mcp/",
  syncs: "/docs/reference/cli/sync/",
  buildFrontend: "/docs/guides/build-your-own-frontend/",
  accessPolicies: "/docs/guides/access-policies/",
  serviceAccounts: "/docs/guides/service-accounts/",
  auditDocs: "/docs/concepts/security/#audit",
  maskingDocs: "/docs/guides/templates/#the-samples-personal-column",
  deployVm: "/docs/deploy/vm/",
  umami: "https://umami.is",
  datatilsynet: "https://www.datatilsynet.dk/english",
  enumStudio: "https://enumstudio.com",
  enumStudioContact: "https://enumstudio.com/contact",
  dbtSemanticLayerBenchmark:
    "https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026",
  sigmaDataSurvey:
    "https://www.sigmacomputing.com/resources/announcements/new-research-reveals-frustration-embarrassment-insecurity-dominate-the-data-conversation",
  anthropicSelfServiceAnalytics:
    "https://claude.com/resources/articles/how-anthropic-enables-self-service-data-analytics-with-claude",
  motherduckAgentQueries:
    "https://motherduck.com/blog/agents-dont-query-like-humans-do/",
  bigQueryPricing: "https://cloud.google.com/bigquery/pricing",
  powerBiPricing:
    "https://www.microsoft.com/en-us/power-platform/products/power-bi/pricing",
  tableauPricing: "https://www.tableau.com/pricing/teams-orgs",
  lookerPricing: "https://cloud.google.com/looker/pricing",
  powerBiFeatures:
    "https://learn.microsoft.com/en-us/power-bi/fundamentals/service-features-license-type",
  fabricLicences:
    "https://learn.microsoft.com/en-us/fabric/enterprise/licenses",
  fivetranPricing: "https://www.fivetran.com/pricing",
  dbtPricing: "https://www.getdbt.com/pricing",
  retoolPricing: "https://retool.com/pricing",
  snowflakeWarehouses:
    "https://docs.snowflake.com/en/user-guide/warehouses-overview",
  anfraDevelopment:
    "https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md",
  dltLicence: "https://github.com/dlt-hub/dlt/blob/devel/LICENSE.txt",
  duckdbLicence: "https://github.com/duckdb/duckdb/blob/main/LICENSE",
  dbtLicence: "https://github.com/dbt-labs/dbt/blob/main/LICENSE",
  anfraLicence: "https://github.com/holistics/anfra/blob/main/LICENSE",
  cerbosLicence: "https://github.com/cerbos/cerbos/blob/main/LICENSE",
  docs: "/docs/",
  coreAndProjects: "/docs/concepts/core-and-projects/",
  builtForAgents: "/docs/concepts/built-for-agents/",
  standards: "/docs/reference/standards/",
  conventions: "/docs/guides/conventions/",
  templatesGuide: "/docs/guides/templates/",
  upgrading: "/docs/guides/upgrading/",
  cliOutput: "/docs/reference/cli/output/",
  duckdbSkills: "https://github.com/duckdb/duckdb-skills",
  dbtAgentSkills: "https://github.com/dbt-labs/dbt-agent-skills",
  why: "/docs/why/",
  cost: "/docs/cost/",
  quickstart: "/docs/quickstart/",
  deployWarehouses: "/docs/deploy/warehouses/",
  cloudWarehouse: "/docs/guides/cloud-warehouse/",
  changelog: "/docs/changelog/",
  howItWorks: "/docs/concepts/how-it-works/",
  securityModel: "/docs/concepts/security/",
  openSource: "/docs/project/open-source/",
  whyTheseTools: "/docs/project/why-these-tools/",
  dltGettingStarted: "https://dlthub.com/docs/intro",
  duckdbWhy: "https://duckdb.org/why_duckdb",
  anfraReadme: "https://github.com/holistics/anfra#readme",
  cerbosCompile: "https://docs.cerbos.dev/cerbos/latest/policies/compile",
} as const;
