# Vendored logos

The logos of the outside projects, products and companies the site names.
Each is a trademark of its owner, shown only to name that project; using it
implies no endorsement. Read 2 December 2026; colours added 3 December 2026.

How each file was made: downloaded from the source below, then rebuilt from
its path data alone into a fresh `<svg>` (no metadata, title, DTD or style),
so nothing in a download can run or fetch. `src/lib/logos_security_test.ts`
refuses a file with a `<script>`, an `on*` handler, a `<foreignObject>`, an
outside `href` or `url()`, and refuses a file missing from this list.

Colour: each logo is shown in its owner's colours, as a visitor knows it.
A one-colour file keeps `fill="currentColor"` and takes its brand colour from
`BRAND` in `src/lib/logos.ts`: the owner's own colour for dbt and dlt, and the
hex Simple Icons records for its icon at the pinned commit for the rest. Where
that colour stands less than 2:1 off the page (`--surface`, `#ffffff` light and
`#191e22` dark), the logo takes the ink instead, as the owners' one-colour
versions are meant to be used: ClickHouse's yellow on the light page, and
GitHub's, Cursor's, Notion's, Personio's, MCP's, Kafka's and Zendesk's black or
near black on the dark one. `src/lib/logos.test.ts` holds the table and the
rule. Two files carry their own colours: `anfra.svg` its two purples, and
`duckdb.svg` DuckDB's own pair, a black ring with a yellow duck on light and a
yellow ring with a black duck on dark, as DuckDB's light and dark-mode logos
draw them. On a pressed warehouse chip, whose fill is the accent, a one-colour
logo takes the chip's ink.

Nothing was redrawn or reshaped. Where a mark comes from a lockup (dbt, anfra, DuckDB)
the mark's own paths are kept unchanged and the lettering left out.

## From Simple Icons

Simple Icons pinned at commit `94f1d4f0b5290f62551268b1283b5a120c135763`
(https://github.com/simple-icons/simple-icons). Its drawings are CC0-1.0
except where the row says otherwise; the marks stay their owners'.

| File | Mark | Source | Licence and terms | Guideline followed |
|---|---|---|---|---|
| `airtable.svg` | Airtable | [simple-icons `icons/airtable.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/airtable.svg); Simple Icons' source: https://airtable.com/newsroom | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `asana.svg` | Asana | [simple-icons `icons/asana.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/asana.svg); Simple Icons' source: https://asana.com/brand | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://asana.com/brand) |
| `bigquery.svg` | Google BigQuery | [simple-icons `icons/googlebigquery.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/googlebigquery.svg); Simple Icons' source: https://cloud.google.com/icons | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://about.google/brand-resource-center) |
| `chess-com.svg` | Chess.com | [simple-icons `icons/chessdotcom.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/chessdotcom.svg); Simple Icons' source: https://www.chess.com/article/view/chess-com-brand-resources | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://www.chess.com/article/view/chess-com-brand-resources) |
| `claude.svg` | Claude | [simple-icons `icons/claude.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/claude.svg); Simple Icons' source: https://claude.ai | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `clickhouse.svg` | ClickHouse | [simple-icons `icons/clickhouse.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/clickhouse.svg); Simple Icons' source: https://github.com/ClickHouse/ClickHouse/blob/12bd453a43819176d25ecf247033f6cb1af54beb/website/images/logo-clickhouse.svg | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `cursor.svg` | Cursor | [simple-icons `icons/cursor.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/cursor.svg); Simple Icons' source: https://cursor.com/brand | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `databricks.svg` | Databricks | [simple-icons `icons/databricks.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/databricks.svg); Simple Icons' source: https://www.databricks.com | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://brand.databricks.com/Styleguide/Guide/) |
| `facebook.svg` | Facebook | [simple-icons `icons/facebook.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/facebook.svg); Simple Icons' source: https://about.meta.com/brand/resources/facebook/logo | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://about.meta.com/brand/resources/facebook/logo) |
| `github.svg` | GitHub | [simple-icons `icons/github.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/github.svg); Simple Icons' source: https://github.com/logos | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://github.com/logos) |
| `google-ads.svg` | Google Ads | [simple-icons `icons/googleads.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/googleads.svg); Simple Icons' source: https://ads.google.com/home/ | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `google-analytics.svg` | Google Analytics | [simple-icons `icons/googleanalytics.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/googleanalytics.svg); Simple Icons' source: https://marketingplatform.google.com/intl/en_uk/about/analytics/ | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `google-sheets.svg` | Google Sheets | [simple-icons `icons/googlesheets.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/googlesheets.svg); Simple Icons' source: https://sheets.google.com | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `hubspot.svg` | HubSpot | [simple-icons `icons/hubspot.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/hubspot.svg); Simple Icons' source: https://www.hubspot.com/style-guide | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://www.hubspot.com/style-guide) |
| `jira.svg` | Jira | [simple-icons `icons/jira.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/jira.svg); Simple Icons' source: https://atlassian.design/resources/logo-library | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://atlassian.design/foundations/logos/) |
| `kafka.svg` | Apache Kafka | [simple-icons `icons/apachekafka.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/apachekafka.svg); Simple Icons' source: https://apache.org/logos | drawing Apache-2.0 (as Simple Icons records it); the mark is its owner's trademark | [owner guidelines](https://www.apache.org/foundation/marks) |
| `matomo.svg` | Matomo | [simple-icons `icons/matomo.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/matomo.svg); Simple Icons' source: https://matomo.org/media/ | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `mcp.svg` | Model Context Protocol | [simple-icons `icons/modelcontextprotocol.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/modelcontextprotocol.svg); Simple Icons' source: https://github.com/modelcontextprotocol/docs/blob/573dc60c2e7aab2605b29d0bf27194aa7b02e4fb/logo/light.svg | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `mongodb.svg` | MongoDB | [simple-icons `icons/mongodb.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/mongodb.svg); Simple Icons' source: https://www.mongodb.com/pressroom | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `notion.svg` | Notion | [simple-icons `icons/notion.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/notion.svg); Simple Icons' source: https://www.notion.so | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `personio.svg` | Personio | [simple-icons `icons/personio.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/personio.svg); Simple Icons' source: https://www.personio.com | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `postgresql.svg` | PostgreSQL | [simple-icons `icons/postgresql.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/postgresql.svg); Simple Icons' source: https://wiki.postgresql.org/wiki/Logo | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://www.postgresql.org/about/policies/trademarks/) |
| `qdrant.svg` | Qdrant | [simple-icons `icons/qdrant.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/qdrant.svg); Simple Icons' source: https://qdrant.tech/img/brand-resources-logos/qdrant-brandmark-white.svg | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://qdrant.tech/brand-resources/) |
| `scrapy.svg` | Scrapy | [simple-icons `icons/scrapy.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/scrapy.svg); Simple Icons' source: https://github.com/scrapy/scrapy.org/blob/d8e296f68c30664ffee3d142dd5d4c288d1e77c6/_brand/Scrapy%20Logo.eps | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `shopify.svg` | Shopify | [simple-icons `icons/shopify.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/shopify.svg); Simple Icons' source: https://www.shopify.com/brand-assets | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://www.shopify.com/brand-assets) |
| `snowflake.svg` | Snowflake | [simple-icons `icons/snowflake.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/snowflake.svg); Simple Icons' source: https://www.snowflake.com/brand-guidelines/ | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://www.snowflake.com/brand-guidelines/) |
| `sqlalchemy.svg` | SQLAlchemy | [simple-icons `icons/sqlalchemy.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/sqlalchemy.svg); Simple Icons' source: https://commons.wikimedia.org/wiki/File:SQLAlchemy.svg | drawing MIT (as Simple Icons records it); the mark is its owner's trademark | none recorded by Simple Icons |
| `strapi.svg` | Strapi | [simple-icons `icons/strapi.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/strapi.svg); Simple Icons' source: https://handbook.strapi.io/strapi-brand-book-2022/strapi-logo | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://handbook.strapi.io/strapi-brand-book-2022) |
| `stripe.svg` | Stripe | [simple-icons `icons/stripe.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/stripe.svg); Simple Icons' source: https://stripe.com/newsroom/information | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | none recorded by Simple Icons |
| `zendesk.svg` | Zendesk | [simple-icons `icons/zendesk.svg`](https://github.com/simple-icons/simple-icons/blob/94f1d4f0b5290f62551268b1283b5a120c135763/icons/zendesk.svg); Simple Icons' source: https://brandland.zendesk.com | drawing CC0-1.0 (Simple Icons); the mark is its owner's trademark | [owner guidelines](https://brandland.zendesk.com) |

## From the project's own repository

| File | Mark | Source | Licence and terms | Guideline followed |
|---|---|---|---|---|
| `dbt.svg` | dbt | the orange mark path of [`etc/dbt-core.svg`](https://github.com/dbt-labs/dbt/blob/3b5cec6cc6acdebe7ab9c2f2f2119e3aa368abeb/etc/dbt-core.svg) in dbt Labs' repository, lettering left out | dbt Labs' trademark; repository Apache-2.0 | [dbt brand guidelines](https://www.getdbt.com/brand-guidelines), read 2 December 2026: "All dbt logos can be shown in either black or white logotype." Shown in its orange, `#FF694A`, the mark's fill in that file. |
| `anfra.svg` | anfra | the symbol of [`docs/images/logo-wordmark-light.svg`](https://github.com/holistics/anfra/blob/aece3b23cc639de046117bf1a2ab0babffd176c6/docs/images/logo-wordmark-light.svg) in Holistics' anfra repository, lettering left out | Holistics' trademark; repository Apache-2.0 | No brand page found. Kept in its own colours (`#AD6BFF`, `#8A51D4`); the symbol is the same in the light and dark wordmarks. |
| `dlt.svg` | dlt | the four cyan letter paths "dlt" of dltHub's own site icon, [`https://dlthub.com/images/dlthub-logo-box.svg`](https://dlthub.com/images/dlthub-logo-box.svg) (the `rel="icon"` of dlthub.com), read 2 December 2026; the square, the "Hub" letters and the dot are left out and the viewBox cropped to the "dlt" letters, every path unchanged | dltHub's trademark; dlt is Apache-2.0, which grants no trademark licence. dltHub publishes no brand page or logo terms (`/brand` is a 404; `/terms` has none), so the mark is shown only to name dlt | none published. Shown in the letters' own cyan, `#59C1D5`, from the same file. |
| `duckdb.svg` | DuckDB | the icon's three paths (ring, bill and head) of [`logo/DuckDB_Logo-horizontal.svg`](https://github.com/duckdb/duckdb/blob/9f03cc7576b4bf09d2ad927a5c0039b41c75f872/logo/DuckDB_Logo-horizontal.svg) in DuckDB's repository, wordmark left out and the viewBox cropped to the ring, every path unchanged; the dark colours from [`logo/DuckDB_Logo-horizontal-dark-mode.svg`](https://github.com/duckdb/duckdb/blob/9f03cc7576b4bf09d2ad927a5c0039b41c75f872/logo/DuckDB_Logo-horizontal-dark-mode.svg) at the same commit, read 3 December 2026 | the DuckDB Foundation's trademark; repository MIT | [DuckDB trademark guidelines](https://duckdb.org/trademark_guidelines) |

## Left as text

Names the site shows with no logo, because no official SVG was found in a
pinned public source, or the owner withdrew it from Simple Icons:

- Cerbos: its logo (a dog in a yellow tile, `cerbos.dev/assets/features-benefits-use-cases/ai-security/v2/cerbos-logo.svg`) is official, but its trademark guidelines (https://cerbos.dev/trademark-guidelines, read 2 December 2026) say "You may use the word marks, but not the logos, to truthfully describe the relationship between your software and ours ... If you wish to use our logos, please contact us to discuss license terms." No logo is vendored until Cerbos agrees; the first-letter tile stays.
- Codex (OpenAI): Codex has no mark of its own in a public source: openai/codex ships no logo file, and developers.openai.com/codex and openai.com/codex show only OpenAI's Blossom and wordmark. The OpenAI brand page (https://openai.com/brand, read 2 December 2026) says to use the logo only under OpenAI's marks usage terms, not "without permission", and forbids altering it; the Blossom is OpenAI's mark, not Codex's. The first-letter tile stays.
- Freshdesk, Pipedrive, Salesforce, Slack, Workable, Mux, Microsoft Bing,
  Amazon Kinesis, Athena and Redshift, Microsoft Fabric, SQL Server and
  Synapse, Dremio, MotherDuck, Lance, LanceDB and Weaviate: not in Simple
  Icons at the pinned commit. Their cards keep the first-letter tile.
- Generic entries (30+ SQL databases, REST APIs, Inbox, Unstructured data,
  Cloud storage, DuckLake, custom destination) and Metrics Book's own CLI,
  API and data apps name no outside mark.
