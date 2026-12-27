<!-- Generated from README.md for the PyPI page. Edit README.md, then run:
uv run python apps/cli/scripts/sync_pypi_readme.py -->

<div align="center">

# Metrics Book

**The open-source BI platform built for agents**

Everything from source to answer on one server you own: data loading, warehouse, metrics, reports, internal apps and an MCP connector. Your coding agent sets it up and runs it, and checks on every change keep its work right.

**[Open the live demo](https://demo.metricsbook.io/)** · [Quickstart](https://metricsbook.io/docs/quickstart/) · [Docs](https://metricsbook.io/docs/) · [Compare](https://metricsbook.io/compare/) · [Website](https://metricsbook.io/)

<a href="https://demo.metricsbook.io/pages/management/areas"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/cover-light.webp" width="838" alt="A page called Where we sell, with a map and net sales for each city. On top of it, Claude Code answers which cities grew the most this year. Both give Stockholm, Aarhus and Copenhagen the same net sales."></a>

<sub>A page and an agent in the live demo, reading the same numbers on 26 December 2026. Sample data, and the answer is shortened. Map data © OpenStreetMap contributors.</sub>

</div>

## Ask the demo from your own agent

One command connects Claude Code to the live demo. There is no sign-in, and the data is a made-up shop.

```bash
claude mcp add --transport http metrics-book-demo https://demo.metricsbook.io/api/mcp
```

Then ask it why sales are up. This is what it said on 26 December 2026:

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/ask.gif" width="838" alt="Claude Code is asked why net sales are up this month. It searches, reads the metric's definition and runs two queries. It answers that sales are up 47% on November, mainly from more orders, but only 2.4% on last December, and that this isn't real growth yet because refunds are still arriving.">

<sub>The answer is word for word. Waiting time, two retried queries and other reading steps are left out. We asked for at most five lines.</sub>

It works with Codex, Cursor and any other MCP client too. [How to connect yours](https://metricsbook.io/ask/mcp/).

## Start your own project

You need [uv](https://docs.astral.sh/uv/) and Docker Engine 28 or newer.

```bash
uv tool install metrics-book        # the CLI, command mb
mb init acme_metrics                # a new project, pinned to this version
cd acme_metrics
mb templates install ecommerce      # a working shop with sample data
mb dev up                           # the whole stack in Docker; prints the URL
```

Open the folder in Claude Code, Codex or Cursor and ask for your first change. The [quickstart](https://metricsbook.io/docs/quickstart/) goes through each step, and `mb templates remove ecommerce` takes the sample shop out again.

## See what you get

<p align="center">
<a href="https://metricsbook.io/build/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-build-light.webp" width="410" alt="Your agent builds it, and checks send mistakes back: mb check fails a metric named net_sales, because a money metric's name must end in _excl_vat or _incl_vat. The agent renames it and the check passes."></a>
<a href="https://metricsbook.io/read/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-read-light.webp" width="410" alt="Your team reads it: a bar for each month's net sales in 2025, with a line for its plan. November reached its plan."></a>
<a href="https://metricsbook.io/read/data-apps/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-tools-light.webp" width="410" alt="Small tools work on the same numbers: a reorder planner says to order 5,827 units of 214 products for EUR 109,095, and lists them."></a>
<a href="https://metricsbook.io/read/goals/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-goals-light.webp" width="410" alt="Goals show what is off track, and by how much: this quarter, through 11 December 2026, contribution profit is at 77% of its budget to date."></a>
<a href="https://metricsbook.io/read/catalog/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-metric-light.webp" width="410" alt="Every number has one definition: the page of total net sales excl VAT says what it is not, its caveats and how it is computed."></a>
<a href="https://metricsbook.io/govern/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/card-access-light.webp" width="410" alt="Each person sees what they may see: the customer email is masked for this reader."></a>
</p>

- **[Build](https://metricsbook.io/build/).** Pipelines, models, metrics and pages are files in git. Naming and SQL standards, templates and skills come with the project. `mb check` tests each change, and nothing goes live until a person merges it.
- **[Read](https://metricsbook.io/read/).** Reports, small tools, goals, a metric catalog and guides. Alerts tell a metric's owner when it moves. Pages export to PDF, PowerPoint, Markdown and CSV.
- **[Act](https://metricsbook.io/docs/guides/apps-with-a-backend/).** Your own internal apps open next to the reports. They get sign-in, roles and the agreed numbers, and every action sent through Metrics Book is on record. [Try one in the demo](https://demo.metricsbook.io/apps/app_starter/orders): make an order and send it to a pretend supplier.
- **[Ask](https://metricsbook.io/ask/).** The MCP connector, the `mb` CLI, the REST API and your own screens all go through one query service, so they get the same number.
- **[Plan](https://metricsbook.io/plan/).** Budgets by month, quarter or year, and notes on the chart that say why a number moved. Agents read both.
- **[Govern](https://metricsbook.io/govern/).** An agent asks as the person using it. Rules decide each request, personal columns come back hashed, and every request is on record.

## Replace a chain of tools with one project

| The job | In Metrics Book | What teams often use |
|---|---|---|
| Load the data | [dlt](https://github.com/dlt-hub/dlt) | Fivetran, Airbyte |
| Build the tables | [dbt Core](https://github.com/dbt-labs/dbt) | dbt, on its own or hosted |
| Store and answer | [DuckDB](https://github.com/duckdb/duckdb) on your server; BigQuery can do the building | BigQuery, Snowflake |
| Agree on metrics | [anfra](https://github.com/holistics/anfra) | A semantic layer such as Cube |
| Show reports, goals and budgets | Pages in your project | Power BI, Tableau, Looker |
| Run small internal apps | Apps in your project | Retool |
| Ask from an AI assistant | One MCP connector | One connector for each tool |

See it compared with [Power BI](https://metricsbook.io/compare/power-bi/), [Tableau](https://metricsbook.io/compare/tableau/) and [separate data tools](https://metricsbook.io/compare/data-stack/), with prices and what you give up.

## Give your agent numbers it can trust

An agent that is right 9 times in 10 still leaves you checking every number. Here every answer comes from one agreed definition, so the same question gets the same number.

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/answers-light.png" width="800" alt="The same 11 questions asked 20 times: raw tables gave 142 right and 78 wrong answers; the semantic layer gave 160 right and 60 refusals, with zero wrong answers.">

dbt Labs asked two models the same 11 business questions, 20 times each. From raw tables, 78 of the 220 answers were wrong. Through a semantic layer, none were: 160 were right, and the other 60 times it said it couldn't answer.[^dbt] At Anthropic, agents on a semantic layer answer about 95% of internal analytics questions, at about 95% accuracy.[^anthropic]

## Pay for one server, not for every question

Agents ask far more often than people: on MotherDuck, they ran 29 times more queries than humans.[^motherduck] A cloud warehouse bills for each one. Your own server costs the same however many you ask, until you need a bigger one.

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/bill-light.png" width="800" alt="At 1 TB and 3,000 questions a day, the chart compares a month on your own server, BigQuery and Snowflake. The server bill stays flat while cloud query bills grow.">

A cloud warehouse bills the demand side: every query it answers. At public list prices read on 27 October 2026, on 1 TB of data, BigQuery and Snowflake cost 5 to 37 times as much as one server sized for the work at 300 questions a day, and 12 to 37 times as much at 3,000. A mistake costs time instead of money: an agent stuck in a loop for a month takes BigQuery on-demand from $853 to $37,522 and leaves your own bill as it was. [What it costs](https://metricsbook.io/docs/cost/) has the cases and the method, and `pnpm --filter @metrics-book/docs costs` reruns the figures.[^cost]

## Run it all on one server

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.1/docs/assets/readme/hero-light.png" width="640" alt="Four layers on one server: dlt loads your data; dbt builds models in DuckDB; anfra runs the agreed metrics; a sales report, a reorder tool and agents read those metrics; reverse ETL can send marts back out via dlt to another tool once a pinned adapter is added.">

Every process is a container, and only the API faces the internet. [How it works](https://metricsbook.io/docs/concepts/how-it-works/) shows each part.

**It fits** a company with up to tens of terabytes of data that wants an agent to do the building. **It doesn't fit** petabytes, hundreds of thousands of readers, or a team that wants to drag and drop its reports. [Why agent-first BI](https://metricsbook.io/docs/why/) says more about both.

**Status: early.** The first release came out in December 2026. The [changelog](https://github.com/enum-studio/metrics-book/blob/v0.6.1/apps/docs/src/content/docs/changelog.md) lists each release and its known limits.

**Price:** free under Apache-2.0, with every feature and no paid tier. You pay for the server, and for AI features if you turn them on. [Enum Studio](https://enumstudio.com), the company that builds it, can [set it up for you](https://metricsbook.io/pricing/).

## Credit the projects it is built on

- **[dlt](https://github.com/dlt-hub/dlt)** by dltHub (Apache-2.0) loads your sources, in plain Python. [Every source it can load](https://metricsbook.io/integrations/).
- **[dbt Core](https://github.com/dbt-labs/dbt)** by dbt Labs (Apache-2.0) turns raw data into tested tables.
- **[DuckDB](https://github.com/duckdb/duckdb)** by the DuckDB Foundation and DuckDB Labs (MIT) stores the data and answers every question.
- **[anfra](https://github.com/holistics/anfra)** by Holistics (Apache-2.0) holds the metrics as code. Its compiler and query runner ship as binaries from Holistics' private repositories.[^closed]
- **[PostgreSQL](https://www.postgresql.org)** with **[pgvector](https://github.com/pgvector/pgvector)** (PostgreSQL licence) is the app database and search.
- **[Hono](https://hono.dev)** (MIT), **[Better Auth](https://better-auth.com)** (MIT) and **[Cerbos](https://www.cerbos.dev)** (Apache-2.0) are the API, sign-in and access rules.
- **[sqlglot](https://sqlglot.com)** by Toby Mao (MIT) traces each column to its source. **[Astro](https://astro.build)** and **[Starlight](https://starlight.astro.build)** (MIT) build the website and the docs.

[Built on open source](https://metricsbook.io/docs/project/built-on-open-source/) has the full list, and [Why these tools](https://metricsbook.io/docs/project/why-these-tools/) compares each with its alternatives.

## Run it from a clone

This repository is the core: the API, the web app, the CLI, the templates and the docs. Your own sources, metrics and pages live in a project of their own, made by `mb init` ([how the two fit together](https://metricsbook.io/docs/concepts/core-and-projects/)). To work on the core you need [uv](https://docs.astral.sh/uv/), git and Docker Engine 28 or newer.

```bash
git clone https://github.com/enum-studio/metrics-book.git
cd metrics-book
uv sync
uv run mb dev up
```

This builds the images from your checkout and runs the sample shop. Watch its data load with `uv run mb dev logs jobs`, and stop it with `uv run mb dev down`.

- [AGENTS.md](https://github.com/enum-studio/metrics-book/blob/v0.6.1/AGENTS.md): the rules and the layout, for agents and people.
- [CONTRIBUTING.md](https://github.com/enum-studio/metrics-book/blob/v0.6.1/CONTRIBUTING.md): read it before you open a pull request.
- [docs/specs/](https://github.com/enum-studio/metrics-book/blob/v0.6.1/docs/specs/), [docs/decisions/](https://github.com/enum-studio/metrics-book/blob/v0.6.1/docs/decisions/) and [docs/standards/](https://github.com/enum-studio/metrics-book/blob/v0.6.1/docs/standards/): the design, the choices behind it and the standards.
- [SECURITY.md](https://github.com/enum-studio/metrics-book/blob/v0.6.1/SECURITY.md): report a vulnerability privately. The threat model is in [docs/security/](https://github.com/enum-studio/metrics-book/blob/v0.6.1/docs/security/).
- [DEPLOY.md](https://github.com/enum-studio/metrics-book/blob/v0.6.1/DEPLOY.md): where to run it.

Ask questions in [GitHub Discussions](https://github.com/enum-studio/metrics-book/discussions). Everyone taking part follows the [Code of Conduct](https://github.com/enum-studio/metrics-book/blob/v0.6.1/CODE_OF_CONDUCT.md).

## Use it under Apache-2.0

Enum Studio ApS builds Metrics Book and holds the copyright. See [LICENSE](https://github.com/enum-studio/metrics-book/blob/v0.6.1/LICENSE) and [NOTICE](https://github.com/enum-studio/metrics-book/blob/v0.6.1/NOTICE). The third-party figures and our own cost figures have their source, sample and caveat below.

[^dbt]: dbt Labs. [Semantic Layer vs. Text-to-SQL: 2026 Benchmark Update](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026). 7 April 2026. 11 questions from the ACME Insurance benchmark, each asked 20 times, with Claude Sonnet 4.6 and GPT-5.3 Codex. Run by dbt Labs, which makes a semantic layer. The counts on this page apply its overall scores, 64.5% and 72.7%, to the 220 answers.

[^anthropic]: Anthropic. [How Anthropic enables self-service data analytics with Claude](https://claude.com/resources/articles/how-anthropic-enables-self-service-data-analytics-with-claude). 3 June 2026. Anthropic's own report on its internal analytics.

[^motherduck]: MotherDuck. [Agents Don't Query Like Humans Do](https://motherduck.com/blog/agents-dont-query-like-humans-do/). 2 September 2026. Queries from MotherDuck's MCP server compared with its web interface over two weeks. MotherDuck's own usage data.

[^cost]: Metrics Book. [What it costs](https://github.com/enum-studio/metrics-book/blob/v0.6.1/apps/docs/src/content/docs/cost.mdx). Prices read 27 October 2026. Our own calculation from list prices for Hetzner, Google Cloud and Snowflake, in EU regions before VAT, with the server sized from our TPC-H measurement. Every input and the method are on the cost page. Rerun it with `pnpm --filter @metrics-book/docs costs`.

[^closed]: Holistics. [anfra DEVELOPMENT.md](https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md). Read 29 October 2026. anfra's own development guide: its compiler and query runner come from holistics/holistics-core and holistics/canal, whose releases are private.
