# Metrics Book

**The open-source BI platform built for agents**

An all-in-one BI platform your coding agent sets up and runs. Standards, templates and checks on every change keep its work right, from source to answer.

**Status: not released yet.** The stack is being built in phases, and the first release is 0.1. The design is in [docs/specs/2026-10-25-open-data-stack.md](docs/specs/2026-10-25-open-data-stack.md). Nothing in the quickstart below installs today.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-dark.png">
  <img src="docs/assets/readme/hero-light.png" width="640" alt="Four layers on one server: dlt loads your data; dbt builds models in DuckDB; anfra runs the agreed metrics; a sales report, a reorder tool and agents read those metrics; reverse ETL can send marts back out via dlt to another tool once a pinned adapter is added.">
</picture>

## Right every time, so your agent can do the work that matters

An agent that is right 9 times in 10 can draft a report, and you still check every number. The tenth one looks just like the other nine, and the decision built on it goes wrong with it. An agent that is right every time can reorder stock, price a product or close the month. Here every answer comes from one agreed definition: the same question gets the same number, or the agent says it can't answer.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/answers-dark.png">
  <img src="docs/assets/readme/answers-light.png" width="800" alt="The same 11 questions asked 20 times: raw tables gave 142 right and 78 wrong answers; the semantic layer gave 160 right and 60 refusals, with zero wrong answers.">
</picture>

**Every time, not most of the time.** dbt Labs asked two current models the same 11 business questions, 20 times each. From raw tables, 78 of the 220 answers were wrong. Through a semantic layer, none were: 160 were right, and the other 60 times it said it couldn't answer. In dbt Labs' words, it "never silently returns wrong data."[^dbt]

**Answers in seconds, not weeks.** In a survey of 801 data experts, 55% said a request takes 1 to 4 weeks.[^sigma] At Anthropic, agents on a semantic layer answer about 95% of internal analytics questions, at about 95% accuracy. Without skills, Claude's accuracy on Anthropic's evals stayed under 21%.[^anthropic]

**Hand over the work with real upside.** Because the numbers hold, your agent can run the reorder list, the refund queue and the month-end check, on the same metrics as every report. Each change is a pull request you review.

## No surprise bill at the end of the month

Agents ask far more often than people: on MotherDuck, agents ran 29 times more queries than humans.[^motherduck] A cloud warehouse bills every one. BigQuery bills at least 10 MB per table in each query,[^google] and Snowflake bills a full minute each time a warehouse starts.[^snowflake] Your server is sized for your busiest hour, and its price is fixed. Set your own data and questions below.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/bill-dark.png">
  <img src="docs/assets/readme/bill-light.png" width="800" alt="At 1 TB and 3,000 questions a day, the chart compares a month on your own server, BigQuery and Snowflake. The server bill stays flat while cloud query bills grow.">
</picture>

A cloud warehouse bills the demand side: every query it answers. Agents ask far more questions than people do, so that bill grows with them, while a server is sized for your busiest hour and costs the same however many questions fit in it. At public list prices read on 27 October 2026, on 1 TB of data, BigQuery and Snowflake cost 5 to 37 times as much as one server sized for the work at 300 questions a day, and 12 to 37 times as much at 3,000. A mistake costs time instead of money: an agent stuck in a loop for a month takes BigQuery on-demand from $853 to $37,522 on the same data, while on a server things get slow and the bill stays the same. The cases, the method and every source are in [apps/docs/src/content/docs/cost.mdx](apps/docs/src/content/docs/cost.mdx), and `pnpm --filter @metrics-book/docs costs` reruns the figures.[^cost]

## Your agent finds the insights, in numbers you trust

Ask in plain words and get an answer you can act on. "Net sales" means one thing in every chat.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/agent-dark.png">
  <img src="docs/assets/readme/agent-light.png" width="800" alt="An illustrated Claude Code chat: search finds net sales, get_metric reads what the metric is, when to use it and its formula, and query returns the sales channels with your access and an audit record.">
</picture>

## Why Agent First BI

BI is moving from something people build and read to something agents maintain and read. Agents such as Claude Code now work through data well enough to find the insights, with a person steering. A few reports still show where you stand at a glance; the deeper questions go to the agent.

That changes the stack underneath. Cloud warehouses and BI tools charge a service margin for work built around people. An open stack on your own server has long been cheaper at scale, but it needed a skilled person to run it. Now an agent can. So Metrics Book runs four code-first tools on one virtual machine: dlt to load, DuckDB to store and query, dbt to transform, and anfra for the semantic layer, with an MCP connector in front.

It fits a company with up to tens of terabytes of data. With petabytes, or hundreds of thousands of users, build it another way.

## The stack

```
                      internet
                         │ 443
                 reverse proxy (Traefik under Dokploy, or Caddy)
                         │
             ┌───────────┴────────────┐
             │ api (Hono, Node 24)    │  the only public process
             │ /api/auth  Better Auth │
             │ /api/mcp   connector   │────► cerbos (decisions)
             │ /api/v1    REST        │
             │ /          React SPA   │────► postgres 18 (auth, audit, catalog
             │ /docs      Starlight   │        index, run records, job queue)
             └───────────┬────────────┘
                         │ SemanticEngine: allowlisted ops only, ANFRA_URL
             ┌───────────┴────────────┐
             │ anfra serve --no-apps  │  internal network, no published port
             └───────────┬────────────┘
                         │ reads
         ANFRA_CONFIG_URI/serve-<run>.duckdb ──► MARTS_URI/<run>/*.parquet
                                                        ▲ run data
   jobs (Python 3.13): runner ── dlt ──► build.duckdb ── dbt ──┘
                         │
     monitoring: victoriametrics, vmalert, alertmanager, node_exporter,
                 cadvisor, postgres_exporter, gatus
```

Every process is a container in `stack/compose.yml`. Only `api` is reachable from outside. The drawing shows the default `duckdb` warehouse; the warehouse is a choice in config, and Postgres is tested as the second one.

## Built on

Metrics Book is built on these open-source projects, and they deserve the credit. What each does here, and why we chose it:

- **[dlt](https://dlthub.com/docs)** by dltHub (Apache-2.0) loads your sources. Code first, with maintained connectors and room for your own.
- **[DuckDB](https://duckdb.org)** by the DuckDB Foundation and DuckDB Labs (MIT) stores and queries the data. A warehouse's speed on one VM, with no bill per query.
- **[dbt Core](https://www.getdbt.com)** by dbt Labs (Apache-2.0) transforms it into models. The most used tool for the job, and agents write it well.
- **[anfra](https://anfra.ai)** by Holistics (Apache-2.0) holds the metrics as code and runs the reports. One definition for every chart and every agent. Its compiler and query runner ship as binaries from Holistics' private repositories.[^closed]
- **[PostgreSQL](https://www.postgresql.org)** with **[pgvector](https://github.com/pgvector/pgvector)** (PostgreSQL licence) is the app database and search, in one query with the access filter.
- **[sqlglot](https://sqlglot.com)** by Toby Mao (MIT) reads the SQL behind each model for column lineage.
- **[Hono](https://hono.dev)** (MIT), **[Better Auth](https://better-auth.com)** (MIT) and **[Cerbos](https://www.cerbos.dev)** (Apache-2.0) are the API, sign-in for people and agents, and access per dataset.
- **[Astro](https://astro.build)** and **[Starlight](https://starlight.astro.build)** (MIT) build the website and the docs.

The full list, with sources and the reasons in more detail: [apps/docs/src/content/docs/project/built-on-open-source.md](apps/docs/src/content/docs/project/built-on-open-source.md).

## Who it is for

- **Teams that want governed metrics in git.** One definition per metric, with a description an agent can read, instead of the same number defined again in each dashboard.
- **People who direct an agent and know the outcome, not dbt.** The agent asks in business words ("Are cancelled orders an order?") and takes the technical decisions to the standards in [docs/standards/](docs/standards/).
- **Teams that want Claude connected to their data.** Access is decided per dataset, metric and report, and every query is audited.

Each deployment serves one organisation. Dataset owners can [bind rows to values assigned to a user or service account](docs/decisions/row_permissions.md). Definitions live in git. Scheduled report delivery remains outside v1.

anfra's compiler and query runner are closed binaries from Holistics.[^closed] Everything in this repository is Apache-2.0, and the stack reaches anfra through one module, so a replacement touches one place.

## Quickstart

**Not released yet.** `metrics-book` is not on PyPI and the images are not published. These are the commands as they will work at 0.1. You need [uv](https://docs.astral.sh/uv/) and Docker.

```bash
uv tool install metrics-book        # the CLI, command mb
mb init <name>                      # a new project repository, pinned to this core version
cd <name>
mb templates install ecommerce      # the e-commerce template, with sample data
mb dev up                           # the whole stack in Docker; prints the preview URL
```

The template's data is sample data, labelled as such everywhere and removable with `mb templates remove ecommerce`.

## Core and projects

This repository is the core: the api, the web app, the docs, the runner, the CLI, the templates and the stack definition. It is released as versioned images and the `metrics-book` package.

Each organisation keeps its own setup in a project repository made by `mb init`: its sources, models, metrics, reports and access policy. A project is pinned to a core version and upgrades with `mb upgrade`, without merging code. The two never share a git history.

## Documentation

- [docs/specs/2026-10-25-open-data-stack.md](docs/specs/2026-10-25-open-data-stack.md): the design, with the reasons.
- [docs/standards/](docs/standards/): naming, dbt, dlt, formatting, linting, types and tests.
- [docs/security/](docs/security/): the threat model and the rules agents keep.
- [AGENTS.md](AGENTS.md): the rules, the layout and how to check a change, for agents and people.
- `docs/decisions/`: one file per part, with each decision and when it stops being right.
- [apps/site/](apps/site/) and [apps/docs/](apps/docs/): metricsbook.io, the landing page and the docs (Starlight), in the look shared with Power BI Metrics Book ([packages/tokens/](packages/tokens/)). A running stack will serve the same docs at `/docs`. See [DEPLOY.md](DEPLOY.md) for deployment targets and their guides.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

Built and maintained by [enumstudio](https://enumstudio.com). Enum Studio ApS is the company behind Metrics Book and holds the copyright.

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Every number in this README has a footnote below with its source, sample and caveat.

[^dbt]: dbt Labs. [Semantic Layer vs. Text-to-SQL: 2026 Benchmark Update](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026). 7 April 2026. 11 questions from the ACME Insurance benchmark, each asked 20 times, with Claude Sonnet 4.6 and GPT-5.3 Codex. Run by dbt Labs, which makes a semantic layer. The counts on this page apply its overall scores, 64.5% and 72.7%, to the 220 answers.

[^sigma]: Sigma Computing. [New Research from Sigma Computing Reveals Frustration, Embarrassment, and Insecurity Dominate the Data Conversation](https://www.sigmacomputing.com/resources/announcements/new-research-reveals-frustration-embarrassment-insecurity-dominate-the-data-conversation). 16 June 2020. Survey by Atomik Research of 801 data experts and 800 business staff at US companies with 201 to 10,000 employees, March 2020. Commissioned by Sigma.

[^anthropic]: Anthropic. [How Anthropic enables self-service data analytics with Claude](https://claude.com/resources/articles/how-anthropic-enables-self-service-data-analytics-with-claude). 3 June 2026. Anthropic's own report on its internal analytics.

[^motherduck]: MotherDuck. [Agents Don't Query Like Humans Do](https://motherduck.com/blog/agents-dont-query-like-humans-do/). 2 September 2026. Queries from MotherDuck's MCP server compared with its web interface over two weeks. MotherDuck's own usage data.

[^google]: Google Cloud. [BigQuery pricing](https://cloud.google.com/bigquery/pricing). Read 29 October 2026. List price: at least 10 MB processed per table referenced in each query.

[^snowflake]: Snowflake. [Overview of warehouses](https://docs.snowflake.com/en/user-guide/warehouses-overview). Read 29 October 2026. Documentation: a 60-second minimum each time a warehouse starts.

[^cost]: Metrics Book. [What it costs](apps/docs/src/content/docs/cost.mdx). Prices read 27 October 2026. Our own calculation from list prices for Hetzner, Google Cloud and Snowflake, in EU regions before VAT, with the server sized from our TPC-H measurement. Every input and the method are on the cost page. Rerun it with `pnpm --filter @metrics-book/docs costs`.

[^closed]: Holistics. [anfra DEVELOPMENT.md](https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md). Read 29 October 2026. anfra's own development guide: its compiler and query runner come from holistics/holistics-core and holistics/canal, whose releases are private.
