// What Metrics Book is built on and the warehouses it runs on, in one place:
// the front page's #oss (OpenSource.astro and WarehousePlay.astro) and
// /integrations/ both read these lists.
import { LINKS } from "../links";

/**
 * Each warehouse says whether its module is built and run: DuckDB and
 * Postgres are supported; BigQuery and Snowflake are early access, and
 * src/pages/test_warehouse_status.py refuses `built: true` for either without
 * a recorded real-account run in docs/decisions/warehouses.md.
 */
export const WAREHOUSES = [
  {
    type: "duckdb",
    name: "DuckDB",
    label: "Default",
    status: "Built. The default, on your server.",
    line: "The default: your warehouse on the server's own disk.",
    href: LINKS.howItWorks,
    built: true,
  },
  {
    type: "postgres",
    name: "Postgres",
    label: "Supported",
    status: "Built. Warehouse end-to-end tests cover it alongside DuckDB.",
    line: "Warehouse end-to-end tests run on it alongside DuckDB.",
    href: LINKS.deployWarehouses,
    built: true,
  },
  {
    type: "bigquery",
    name: "BigQuery",
    label: "Early access",
    status:
      "Early access: built, and not yet run against a real account. We set up the first projects with you.",
    line: "Built, not yet run against a real account. We set up the first projects with you.",
    href: LINKS.deployWarehouses,
    built: false,
  },
  {
    type: "snowflake",
    name: "Snowflake",
    label: "Early access",
    status:
      "Early access: built, and not yet run against a real account. We set up the first projects with you.",
    line: "Built, not yet run against a real account. We set up the first projects with you.",
    href: LINKS.deployWarehouses,
    built: false,
  },
];

/** The open-source projects underneath, each with its repository and licence. */
export const TOOLS = [
  {
    name: "dlt",
    repo: "dlt-hub/dlt",
    by: "dltHub",
    licence: "Apache-2.0",
    licenceHref: LINKS.dltLicence,
    does: "Loads your sources into the warehouse.",
    why: "The best loader for an agent to maintain: a pipeline is plain Python in your repository, with no connector server to run. Verified sources, Shopify among them, give your agent a start.",
    warehouse: false,
    closed: false,
  },
  {
    name: "dbt Core",
    repo: "dbt-labs/dbt",
    by: "dbt Labs",
    licence: "Apache-2.0",
    licenceHref: LINKS.dbtLicence,
    does: "Turns raw data into the tables your metrics read.",
    why: "The transformation tool agents are best equipped for: models are SQL files with tests beside them, and dbt Labs publishes skills that teach agents to write them.",
    warehouse: false,
    closed: false,
  },
  {
    name: "DuckDB",
    repo: "duckdb/duckdb",
    by: "DuckDB Foundation and DuckDB Labs",
    licence: "MIT",
    licenceHref: LINKS.duckdbLicence,
    does: "Stores and queries your data on the server's own disk and memory.",
    why: "The best warehouse for one server: it runs inside the process, so there is no database server to run, no password to keep and no bill per query.",
    warehouse: true,
    closed: false,
  },
  {
    name: "anfra",
    repo: "holistics/anfra",
    by: "Holistics",
    licence: "Apache-2.0",
    licenceHref: LINKS.anfraLicence,
    does: "Holds your datasets and metrics as code, compiles them to SQL and runs the reports.",
    why: "The semantic layer that also runs your reports: metrics, HTML reports and agents share one definition in code, and its MCP server lets agents read the models.",
    warehouse: false,
    closed: true,
  },
  {
    name: "Cerbos",
    repo: "cerbos/cerbos",
    by: "Cerbos",
    licence: "Apache-2.0",
    licenceHref: LINKS.cerbosLicence,
    does: "Decides every data request: who may read which dataset.",
    why: "The best fit for access rules an agent maintains: policies are YAML files with tests beside them, mb check runs the tests, and Cerbos keeps no database.",
    warehouse: false,
    closed: false,
  },
];
