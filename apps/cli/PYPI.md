<!-- Generated from README.md for the PyPI page. Edit README.md, then run:
uv run python apps/cli/scripts/sync_pypi_readme.py -->

# Metrics Book

**The open-source BI platform built for agents**

Everything from source to answer on one server you own: data loading, warehouse, metrics, reports, internal apps and an MCP connector. Your coding agent sets it up and runs it, and checks on every change keep its work right.

**[Open the live demo](https://demo.metricsbook.io/)** · [Website](https://metricsbook.io/) · [Docs](https://metricsbook.io/docs/) · [Pricing](https://metricsbook.io/pricing/)

**Status: early.** The first release, 0.1.0, came out in December 2026. The [changelog](https://github.com/enum-studio/metrics-book/blob/v0.6.0/apps/docs/src/content/docs/changelog.md) lists what each release includes and its known limits. The live demo runs the sample project on sample data, open to anyone with no sign-in. A clone of this repository runs the same stack on your machine: see [Run it from a clone](https://github.com/enum-studio/metrics-book/blob/v0.6.0/README.md#run-it-from-a-clone).

<a href="https://demo.metricsbook.io/"><img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.0/apps/site/public/shots/overview-1280.webp" width="800" alt="The Management overview page in the live demo: four headline numbers, period and comparison filters, and monthly net sales against the prior year."></a>

Works with Claude Code, Codex, Cursor and any MCP client.

## Give your agent a platform, not a blank repository

Left alone, an agent decides names, layers and tests again in every session. Metrics Book gives it a project format, written standards, templates and checks, so every change lands the same way. [See what your agent builds](https://metricsbook.io/build/).

- **Project format.** `mb init` makes the project: a folder for each layer, the settings in `stack.yml` and an `AGENTS.md` that Claude Code, Codex and Cursor all read.
- **Standards.** Naming, SQL, modelling and pipeline standards come with the project, at the version it runs. Your house style is one file, `conventions.yml`.
- **Templates and skills.** The e-commerce template is a working slice from source to page, labelled and removable. Skills take the agent through each job, from a new source to a tested metric.
- **Checks.** `mb check` runs the checks a change calls for: schemas, naming, lint, types and tests. A refusal names the field, the rule and a value that would pass.
- **Branches and review.** A change lives on a branch, and nothing goes live until a person merges its pull request.

```console
$ mb brand name "Northwind Outdoor Group Sales and Margin Review" --json
{
  "command": "brand name",
  "ok": false,
  "refusals": [{
    "code": "name_length",
    "field": "brand.name",
    "value": "47 characters",
    "rule": "1 to 40 characters",
    "suggestion": "Northwind Outdoor Group Sales and Margin"
  }],
  ...
}
```

The command exits 1, and the agent reads the suggestion and tries again.

## Read the numbers your team runs on

What your agent builds, your team opens: [data apps](https://metricsbook.io/read/data-apps/), [goals](https://metricsbook.io/read/goals/), a [metric catalog](https://metricsbook.io/read/catalog/) and [guides](https://metricsbook.io/read/guides/), all reading the same governed metrics. Each is a file in your project. An alert tells a metric's owner when it moves, and every page exports to PDF, PowerPoint and Markdown, with its tables as CSV. [See what your team reads](https://metricsbook.io/read/).

## Ask over MCP, the CLI or the API

The [MCP connector](https://metricsbook.io/ask/mcp/), the [`mb` CLI](https://metricsbook.io/ask/cli/), the [REST API](https://metricsbook.io/ask/api/) and [your own UI](https://metricsbook.io/ask/frontend/) ask one query service, so every tool gets the same number. Each asks as you, so your agent sees only what you may see. The agent reads a metric's definition before it queries:

```text
search      { "query": "net sales" }
get_metric  { "name": "total_net_sales_excl_vat" }
query       ecommerce_sales by sales_channel
```

[Syncs](https://metricsbook.io/ask/syncs/) will send published marts to another tool's API, reviewed in git. No adapter ships yet. [See every way to ask](https://metricsbook.io/ask/).

## Plan with budgets and notes beside every metric

The team a metric names sets its [budget](https://metricsbook.io/plan/budgets/) for each month, quarter or year, and every reader gets that plan. [Notes](https://metricsbook.io/plan/notes/) say why a number moved: they are marked on the metric's chart, and agents read them with its values. [See how planning works](https://metricsbook.io/plan/).

## Govern what your agent reads

An agent works fast, so the guard rails are built in. People sign in as themselves, and an agent asks as the person using it. [See how access is governed](https://metricsbook.io/govern/).

- **[Access](https://metricsbook.io/govern/access/).** Cerbos decides who may read each dataset on every request, from policies in git.
- **[Audit log](https://metricsbook.io/govern/audit/).** Every request, allowed or refused, is on record before an answer goes out.
- **[Masking](https://metricsbook.io/govern/masking/).** Personal columns come back hashed unless a policy lets the reader see them.
- **[Your server](https://metricsbook.io/govern/server/).** The whole stack runs on one Linux VM, with only the API facing the internet.

No screen or tool writes a metric, a policy or a pipeline. Each change is a pull request a person merges.

## Your agent is smart enough. It needs numbers it can trust.

An agent that is right 9 times in 10 can draft a report, and you still check every number. The tenth one looks just like the other nine, and the decision built on it goes wrong with it. An agent that is right every time can reorder stock, price a product or close the month. Here every answer comes from one agreed definition: the same question gets the same number, or the agent says it can't answer.

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.0/docs/assets/readme/answers-light.png" width="800" alt="The same 11 questions asked 20 times: raw tables gave 142 right and 78 wrong answers; the semantic layer gave 160 right and 60 refusals, with zero wrong answers.">

**Every time, not most of the time.** dbt Labs asked two current models the same 11 business questions, 20 times each. From raw tables, 78 of the 220 answers were wrong. Through a semantic layer, none were: 160 were right, and the other 60 times it said it couldn't answer. In dbt Labs' words, it "never silently returns wrong data."[^dbt]

**Answers in seconds, not weeks.** In a survey of 801 data experts, 55% said a request takes 1 to 4 weeks.[^sigma] At Anthropic, agents on a semantic layer answer about 95% of internal analytics questions, at about 95% accuracy. Without skills, Claude's accuracy on Anthropic's evals stayed under 21%.[^anthropic]

## Pay for one server, not for every question

Agents ask far more often than people: on MotherDuck, agents ran 29 times more queries than humans.[^motherduck] A cloud warehouse bills every one. BigQuery bills at least 10 MB per table in each query,[^google] and Snowflake bills a full minute each time a warehouse starts.[^snowflake] Your server is sized for your busiest hour, and its price is fixed.

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.0/docs/assets/readme/bill-light.png" width="800" alt="At 1 TB and 3,000 questions a day, the chart compares a month on your own server, BigQuery and Snowflake. The server bill stays flat while cloud query bills grow.">

A cloud warehouse bills the demand side: every query it answers. Agents ask far more questions than people do, so that bill grows with them, while a server is sized for your busiest hour and costs the same however many questions fit in it. At public list prices read on 27 October 2026, on 1 TB of data, BigQuery and Snowflake cost 5 to 37 times as much as one server sized for the work at 300 questions a day, and 12 to 37 times as much at 3,000. A mistake costs time instead of money: an agent stuck in a loop for a month takes BigQuery on-demand from $853 to $37,522 on the same data, while on a server things get slow and the bill stays the same. The cases, the method and every source are on [What it costs](https://metricsbook.io/docs/cost/), and `pnpm --filter @metrics-book/docs costs` reruns the figures.[^cost]

## Built on the best open-source tool for each job

We chose each part because it does its job best in a stack an agent runs from files in git, on one server. All of it is open source, apart from anfra's compiler and query runner. These projects deserve the credit:

- **[dlt](https://github.com/dlt-hub/dlt)** by dltHub (Apache-2.0) loads your sources. A pipeline is plain Python, its sources are maintained, Shopify among them, and you can write your own. Every source dlt can load is on [Integrations](https://metricsbook.io/integrations/).
- **[dbt Core](https://github.com/dbt-labs/dbt)** by dbt Labs (Apache-2.0) turns raw data into the tables your metrics read. Models are SQL files with tests of their own, in a form agents write well.
- **[DuckDB](https://github.com/duckdb/duckdb)** by the DuckDB Foundation and DuckDB Labs (MIT) stores and queries the data. A warehouse's speed on one VM, with no bill per query.
- **[anfra](https://github.com/holistics/anfra)** by Holistics (Apache-2.0) holds the metrics as code and runs the reports. One definition for every chart and every agent. Its compiler and query runner ship as binaries from Holistics' private repositories.[^closed]
- **[PostgreSQL](https://www.postgresql.org)** with **[pgvector](https://github.com/pgvector/pgvector)** (PostgreSQL licence) is the app database and search, in one query with the access filter.
- **[sqlglot](https://sqlglot.com)** by Toby Mao (MIT) reads the SQL behind each model for column lineage.
- **[Hono](https://hono.dev)** (MIT), **[Better Auth](https://better-auth.com)** (MIT) and **[Cerbos](https://www.cerbos.dev)** (Apache-2.0) are the API, sign-in for people and agents, and access per dataset.
- **[Astro](https://astro.build)** and **[Starlight](https://starlight.astro.build)** (MIT) build the website and the docs.

DuckDB serves every project, and Postgres is the app database. BigQuery can do the building instead, for data your server cannot transform, and DuckDB still answers every question. Snowflake is planned. The full list, with the reasons in more detail, is on [Built on open source](https://metricsbook.io/docs/project/built-on-open-source/), and [Why these tools](https://metricsbook.io/docs/project/why-these-tools/) compares each one with its open-source alternatives.

## Run the whole stack on one server

<img src="https://raw.githubusercontent.com/enum-studio/metrics-book/v0.6.0/docs/assets/readme/hero-light.png" width="640" alt="Four layers on one server: dlt loads your data; dbt builds models in DuckDB; anfra runs the agreed metrics; a sales report, a reorder tool and agents read those metrics; reverse ETL can send marts back out via dlt to another tool once a pinned adapter is added.">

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
         MARTS_URI/<run>/.serve/serve.duckdb ◄── MARTS_URI/<run>/*.parquet
                                                        ▲ run data
   jobs (Python 3.13): runner ── dlt ──► build.duckdb ── dbt ──┘
                         │
     monitoring: victoriametrics, vmalert, alertmanager, node_exporter,
                 cadvisor, postgres_exporter, gatus
```

Every process is a container in `stack/compose.yml`. Only `api` is reachable from outside. DuckDB serves the marts in every project.

It fits a company with up to tens of terabytes of data. With petabytes, or hundreds of thousands of users, build it another way. [Why agent-first BI](https://metricsbook.io/docs/why/) says when it fits and when it does not.

anfra's compiler and query runner are closed binaries from Holistics.[^closed] Everything in this repository is Apache-2.0, and the stack reaches anfra through one module, so a replacement touches one place.

## Run it from a clone

You need [uv](https://docs.astral.sh/uv/), git and Docker Engine 28 or newer.

```bash
git clone https://github.com/enum-studio/metrics-book.git
cd metrics-book
uv sync
uv run mb dev up
```

`uv sync` installs the `mb` CLI into the checkout's `.venv`. `mb dev up` builds the images from your checkout and runs the sample project in `examples/ecommerce/`, with sample data and a development sign-in. It prints the URL of the web app and of the MCP connector. Watch the sample data load with `uv run mb dev logs jobs`, and stop the stack with `uv run mb dev down`.

## Start your own project

You need [uv](https://docs.astral.sh/uv/) and Docker Engine 28 or newer.

```bash
uv tool install metrics-book        # the CLI, command mb
mb init <name>                      # a new project repository, pinned to this core version
cd <name>
mb templates install ecommerce      # the e-commerce template, with sample data
mb dev up                           # the whole stack in Docker; prints the preview URL
```

The template's data is sample data, labelled as such everywhere and removable with `mb templates remove ecommerce`. The [quickstart](https://metricsbook.io/docs/quickstart/) walks through each step.

This repository is the core: the api, the web app, the docs, the runner, the CLI, the templates and the stack definition. It is released as versioned images and the `metrics-book` package. Each organisation keeps its own setup in a project repository made by `mb init`: its sources, models, metrics, reports and access policy. A project is pinned to a core version and upgrades with `mb upgrade`, without merging code. The two never share a git history. [Core and projects](https://metricsbook.io/docs/concepts/core-and-projects/) explains the split.

## Run it yourself for free, or have it set up

Metrics Book is free under Apache-2.0, with every feature and no paid tier. It runs on a server you own, with your data on it, and costs only the server, plus embeddings if you turn them on. If you want it running on your data without doing it yourself, [Enum Studio](https://enumstudio.com), the company that builds Metrics Book, sets it up. See [Pricing](https://metricsbook.io/pricing/).

## Read the docs

The docs are at [metricsbook.io/docs](https://metricsbook.io/docs/), and a running stack serves the same docs at `/docs`. Start with:

- [Quickstart](https://metricsbook.io/docs/quickstart/): a project on your machine.
- [Why agent-first BI](https://metricsbook.io/docs/why/): and when it does not fit.
- [What it costs](https://metricsbook.io/docs/cost/): one server against a warehouse bill.
- [Security model](https://metricsbook.io/docs/concepts/security/): how data and access are kept.
- [Changelog](https://metricsbook.io/docs/changelog/): what is built so far.

In this repository:

- [AGENTS.md](https://github.com/enum-studio/metrics-book/blob/v0.6.0/AGENTS.md): the rules, the layout and how to check a change, for agents and people.
- [docs/specs/2026-10-25-open-data-stack.md](https://github.com/enum-studio/metrics-book/blob/v0.6.0/docs/specs/2026-10-25-open-data-stack.md): the design, with the reasons.
- [docs/standards/](https://github.com/enum-studio/metrics-book/blob/v0.6.0/docs/standards/): naming, dbt, dlt, formatting, linting, types and tests.
- [docs/security/](https://github.com/enum-studio/metrics-book/blob/v0.6.0/docs/security/): the threat model and the rules agents keep.
- [docs/decisions/](https://github.com/enum-studio/metrics-book/blob/v0.6.0/docs/decisions/): one file per part, with each decision and when it stops being right.
- [DEPLOY.md](https://github.com/enum-studio/metrics-book/blob/v0.6.0/DEPLOY.md): deployment targets and their guides.
- [apps/site/](https://github.com/enum-studio/metrics-book/blob/v0.6.0/apps/site/) and [apps/docs/](https://github.com/enum-studio/metrics-book/blob/v0.6.0/apps/docs/): the source of metricsbook.io and its docs.

## Contribute

Read [CONTRIBUTING.md](https://github.com/enum-studio/metrics-book/blob/v0.6.0/CONTRIBUTING.md) before you open a pull request. Ask questions in [GitHub Discussions](https://github.com/enum-studio/metrics-book/discussions). Report a vulnerability privately, as [SECURITY.md](https://github.com/enum-studio/metrics-book/blob/v0.6.0/SECURITY.md) describes. Everyone taking part follows the [Code of Conduct](https://github.com/enum-studio/metrics-book/blob/v0.6.0/CODE_OF_CONDUCT.md).

## Use it under Apache-2.0

Built and maintained by [Enum Studio](https://enumstudio.com). Enum Studio ApS is the company behind Metrics Book and holds the copyright. Metrics Book is Apache-2.0: see [LICENSE](https://github.com/enum-studio/metrics-book/blob/v0.6.0/LICENSE) and [NOTICE](https://github.com/enum-studio/metrics-book/blob/v0.6.0/NOTICE).

Every number in this README has a footnote below with its source, sample and caveat.

[^dbt]: dbt Labs. [Semantic Layer vs. Text-to-SQL: 2026 Benchmark Update](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026). 7 April 2026. 11 questions from the ACME Insurance benchmark, each asked 20 times, with Claude Sonnet 4.6 and GPT-5.3 Codex. Run by dbt Labs, which makes a semantic layer. The counts on this page apply its overall scores, 64.5% and 72.7%, to the 220 answers.

[^sigma]: Sigma Computing. [New Research from Sigma Computing Reveals Frustration, Embarrassment, and Insecurity Dominate the Data Conversation](https://www.sigmacomputing.com/resources/announcements/new-research-reveals-frustration-embarrassment-insecurity-dominate-the-data-conversation). 16 June 2020. Survey by Atomik Research of 801 data experts and 800 business staff at US companies with 201 to 10,000 employees, March 2020. Commissioned by Sigma.

[^anthropic]: Anthropic. [How Anthropic enables self-service data analytics with Claude](https://claude.com/resources/articles/how-anthropic-enables-self-service-data-analytics-with-claude). 3 June 2026. Anthropic's own report on its internal analytics.

[^motherduck]: MotherDuck. [Agents Don't Query Like Humans Do](https://motherduck.com/blog/agents-dont-query-like-humans-do/). 2 September 2026. Queries from MotherDuck's MCP server compared with its web interface over two weeks. MotherDuck's own usage data.

[^google]: Google Cloud. [BigQuery pricing](https://cloud.google.com/bigquery/pricing). Read 29 October 2026. List price: at least 10 MB processed per table referenced in each query.

[^snowflake]: Snowflake. [Overview of warehouses](https://docs.snowflake.com/en/user-guide/warehouses-overview). Read 29 October 2026. Documentation: a 60-second minimum each time a warehouse starts.

[^cost]: Metrics Book. [What it costs](https://github.com/enum-studio/metrics-book/blob/v0.6.0/apps/docs/src/content/docs/cost.mdx). Prices read 27 October 2026. Our own calculation from list prices for Hetzner, Google Cloud and Snowflake, in EU regions before VAT, with the server sized from our TPC-H measurement. Every input and the method are on the cost page. Rerun it with `pnpm --filter @metrics-book/docs costs`.

[^closed]: Holistics. [anfra DEVELOPMENT.md](https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md). Read 29 October 2026. anfra's own development guide: its compiler and query runner come from holistics/holistics-core and holistics/canal, whose releases are private.
