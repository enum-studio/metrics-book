---
title: Why these tools
description: Each part of the stack compared with its main open-source alternatives, and why we chose the one we did.
---

Each tool in Metrics Book is the one we judge best for its job in this product. That is a narrower test than "best overall". Metrics Book is a whole data stack on one server. An AI agent sets it up, changes it and uses it, through files in git. Every data request is authorized and audited. Several alternatives below beat our choice on their own ground, and we say where.

What each project does here, and its licence, is on [Built on open source](/docs/project/built-on-open-source/). Licences and ownership on this page were read from each project's own repository or announcement on 3 December 2026.

## What we look for

- **An agent can change it safely.** The definition is a file in git that an agent can read, change and test, and a person can review in a pull request.
- **It runs on one server.** It sits beside the rest of the stack, with no cluster or extra platform to operate.
- **It is open source, or we say where it is not.** One part is not: anfra's compiler and query runner.
- **It fits the rest.** DuckDB serves, so dlt, dbt and anfra must all support it. Every data request goes through one service layer that asks Cerbos first.

## Loading: dlt

dlt is the best loader for a stack an agent maintains, because a pipeline is ordinary code.

| Tool | Licence | What an agent edits | Where it wins | How it runs |
| --- | --- | --- | --- | --- |
| **dlt** | Apache-2.0 | A Python package per source | Code first, one library | Python library, in a job |
| Airbyte | ELv2; protocol MIT | Connections in its UI or API | 700+ connectors, a UI | Platform on Kubernetes |
| Meltano | MIT; taps vary | `meltano.yml` | The Singer ecosystem | CLI running Singer taps |
| Sling | GPL-3.0; API sources paid | A YAML replication file | Fast database and file copies | Go CLI |

**Why dlt.** Our agents maintain pipelines like any other code, so the loader that wins is the one where a pipeline is code. With dlt, a pipeline is a Python package in the project, reviewed in a pull request and run in the same container as dbt.

Airbyte has the bigger catalogue, more than 700 connectors by its own count, and a better screen for people. It is also a platform of its own: it runs on Kubernetes, locally as a cluster that `abctl` makes in Docker, and Airbyte recommends 4 CPUs and 8 GB of memory for it. Its platform and connectors are under the Elastic License 2.0, which is source-available, not open source; only the protocol is MIT. PyAirbyte runs its connectors from Python, but under the same licence.

Meltano is MIT-licensed and the closest in spirit, and Matatika has maintained it since taking over the open-source project from Arch. Its Singer taps are separate packages with separate maintainers, while dlt keeps sources, schema handling and loading in one library an agent can read end to end.

Sling is excellent for copying databases and files, and it is GPL-3.0. Its API sources need the paid CLI Pro, as change capture does, and the template's sources (Shopify, Google Ads and Meta) are APIs.

Metrics Book ships no connector of its own: a project's agent starts from dlt's verified sources.

Sources, read 3 December 2026:
- dltHub: [Getting started](https://dlthub.com/docs/intro), dlt as a Python library that runs wherever Python runs, and its [verified sources](https://github.com/dlt-hub/verified-sources).
- Airbyte: [licence overview](https://docs.airbyte.com/platform/developer-guides/licenses), [the repository's LICENSE](https://github.com/airbytehq/airbyte/blob/master/LICENSE), and the [self-managed quickstart](https://docs.airbyte.com/platform/using-airbyte/getting-started/oss-quickstart) for Kubernetes and the hardware. The 700 connectors are [Airbyte's own count](https://github.com/airbytehq/airbyte).
- Meltano: [LICENSE](https://github.com/meltano/meltano/blob/main/LICENSE), [getting started](https://docs.meltano.com/getting-started/part1), and [Matatika's acquisition of the open-source project](https://meltano.com/blog/looking-for-arch), announced 1 March 2026.
- Sling: [LICENSE](https://github.com/slingdata-io/sling-cli/blob/main/LICENSE) and [CLI Pro](https://docs.slingdata.io/sling-cli/cli-pro).

## Transformation: dbt Core

dbt Core is the transformation tool agents are best equipped for, and the one the rest of the stack already reads.

| Tool | Licence | What an agent edits | Where it wins | How it runs |
| --- | --- | --- | --- | --- |
| **dbt Core 1.12** | Apache-2.0 | SQL models, YAML tests | Agent skills, our adapters | Python CLI, in a job |
| SQLMesh | Apache-2.0 | SQL or Python models | Plans, virtual environments, column lineage | Python CLI |

**Why dbt Core.** Models are SQL files with tests beside them, which is a form an agent writes and a reviewer reads. dbt Labs publishes [agent skills](https://github.com/dbt-labs/dbt-agent-skills) for that work, and Metrics Book installs six of them at a pinned commit. dbt-duckdb builds each mart as a [DuckLake](https://ducklake.select) table, full or incremental, and a run's marts are published from it as Parquet for anfra to serve. The catalog, the lineage guard and the policy tags all read dbt's `manifest.json`.

SQLMesh is in several ways the better-engineered tool. Its plans show a change's impact before it runs, its virtual data environments never build a table twice, it has column-level lineage, and it reads dbt projects. Those solve problems dbt users work around. It is built on sqlglot, the SQL parser by Toby Mao that our column lineage uses too, and we owe both a lot.

We stay with dbt because the pieces above exist, are proven here and are what agents get official help with.

dbt Labs and Fivetran completed their merger on 1 June 2026, and Fivetran gave SQLMesh to the Linux Foundation in March 2026. We stay on dbt Core 1.12, not 2.0, until 2.0 can run the stack. If we move, we move to the build made only of Apache-2.0 source, never the proprietary Fusion build. The reasons are in the [dbt version decision](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/dbt_version.md).

Sources, read 3 December 2026:
- dbt Labs: [LICENSE](https://github.com/dbt-labs/dbt/blob/main/LICENSE), [dbt Core v2 is here](https://docs.getdbt.com/blog/dbt-core-v2-is-here), and [dbt-agent-skills](https://github.com/dbt-labs/dbt-agent-skills) (Apache-2.0).
- DuckDB: [dbt-duckdb](https://github.com/duckdb/dbt-duckdb) on a [DuckLake](https://ducklake.select) catalog.
- Fivetran and dbt Labs: [merger completed](https://www.getdbt.com/blog/fivetran-dbt-labs-complete-merger-to-create-the-data-infrastructure-for-trusted-ai-agents), 1 June 2026.
- SQLMesh: [LICENSE](https://github.com/SQLMesh/sqlmesh/blob/main/LICENSE), [README](https://github.com/SQLMesh/sqlmesh) for the features, and the [Linux Foundation's announcement](https://www.linuxfoundation.org/press/linux-foundation-welcomes-sqlmesh-project), 25 March 2026.

## The warehouse: DuckDB

DuckDB is the best warehouse for one server, because there is no warehouse server at all.

| Tool | Licence | What an agent edits | Where it wins | How it runs |
| --- | --- | --- | --- | --- |
| **DuckDB** | MIT | One line in `stack.yml` | No server, Parquet in and out | In process |
| ClickHouse | Apache-2.0 | Server settings | Big data, many queries at once | Database server |
| Postgres | PostgreSQL | SQL and server settings | Transactions, already running | Database server |
| DataFusion, Polars | Apache-2.0, MIT | Code | Engines to build on | Engines in your code |

**Why DuckDB.** On one server, the best warehouse is the one that adds nothing to run. DuckDB is a library inside the processes that use it, with no server to install, update or secure, and no credential for anfra to hold. dbt writes marts into DuckLake, DuckDB's table format of Parquet files and a catalog, so a large fact refreshes only the days that changed. anfra serves a run only after its tests pass, so a run whose tests fail is never served.

Postgres wins on transactions, and it is already in the stack as the app database. It does not serve marts: DuckDB does, so one engine answers every question. For data that one server cannot transform, [BigQuery can build](/docs/guides/cloud-warehouse/), and DuckDB still answers.

ClickHouse is the better choice when many people and agents query billions of rows at once, and dlt, dbt and anfra all support it. chDB even runs its engine in process. It is also a server to run and tune, which one small server does not need.

DataFusion and Polars are excellent engines, but neither is a data source anfra connects to, so neither can serve the metrics.

Sources, read 3 December 2026:
- DuckDB: [Why DuckDB](https://duckdb.org/why_duckdb) and [LICENSE](https://github.com/duckdb/duckdb/blob/main/LICENSE).
- Holistics: anfra's [data-source types](https://github.com/holistics/anfra-skills/blob/main/plugins/anfra/skills/anfra-setup-repo/references/data-sources.md), where `duckdb` needs only a path and neither DataFusion nor Polars is listed.
- ClickHouse: [LICENSE](https://github.com/ClickHouse/ClickHouse/blob/master/LICENSE) and [chDB](https://github.com/chdb-io/chdb).
- Apache DataFusion: [repository](https://github.com/apache/datafusion). Polars: [repository](https://github.com/pola-rs/polars).
- Metrics Book: [Warehouses](/docs/deploy/warehouses/) and [What it costs](/docs/cost/).

## The semantic layer: anfra

anfra is the semantic layer that also runs the reports, and it is the one choice here with a real cost: part of it is closed.

| Tool | Licence | What an agent edits | Where it wins | How it runs |
| --- | --- | --- | --- | --- |
| **anfra** | Apache-2.0; compiler and runner closed | AML, HTML reports | Reports, SDK, MCP | Go server and binaries |
| Cube Core | Apache-2.0, some MIT | YAML or JS models | Mature, fully open, caching | API, worker, Cube Store |
| MetricFlow | Apache-2.0 | YAML in the dbt project | Fully open, beside dbt | Python library over dbt |
| Malloy | MIT | `.malloy` files | A modelling language, MCP | Language; Publisher serves it |

Newer open semantic layers exist too, such as the engine in Wren AI (Apache-2.0) and Boring Semantic Layer (MIT). We have not evaluated them in depth.

**Why anfra.** The closed part comes first. anfra's compiler and query runner ship as binaries built from Holistics' private repositories. We cannot patch, audit or rebuild them. anfra is also young: its open repository was created in July 2026, and Cube's in 2018. The open part, under Apache-2.0, is anfra's Go server, its API, its MCP server and its SDK.

We accept the closed part because anfra builds the reports on the semantic layer. A report is an HTML page whose every query goes through the same metric definitions, with interactions in anfra's SDK. So the agent that writes a metric can write the report on it, and an MCP server lets agents read the models. Cube Core is headless by design and MetricFlow is a query engine, so with either we would build that report layer ourselves.

Cube is the more mature and fully open project: in production it runs API instances, a refresh worker and a Cube Store cluster, and it serves SQL, REST and GraphQL with pre-aggregations, access policies and masking.

MetricFlow has been Apache-2.0 since version 0.209.0, released as open source on 14 October 2025, and its YAML sits in the dbt project we already have.

Malloy is a modelling language with reusable, nested queries, and its Publisher serves models over REST and MCP. Publisher is stateless and unauthenticated by design, so a gateway in front of it must enforce access.

We contain the risk. Metrics Book reaches anfra through one module, `SemanticEngine`, and an allowlist of operations, so a replacement changes one place. Our [spec](https://github.com/enum-studio/metrics-book/blob/main/docs/specs/2026-10-25-open-data-stack.md#risks) names MetricFlow as that exit. Reports and anfra's query interactions would not survive the move, and we say so.

Sources, read 3 December 2026:
- Holistics: [anfra README](https://github.com/holistics/anfra#readme), [DEVELOPMENT.md](https://github.com/holistics/anfra/blob/main/DEVELOPMENT.md) on the private compiler and query runner, and [LICENSE](https://github.com/holistics/anfra/blob/main/LICENSE).
- GitHub: each repository's creation date, from the [repository API](https://docs.github.com/en/rest/repos/repos#get-a-repository): `holistics/anfra` on 7 July 2026, `cube-js/cube` on 16 September 2018.
- Cube: [LICENSE](https://github.com/cube-js/cube/blob/master/LICENSE), [README](https://github.com/cube-js/cube#readme) on its APIs and that Core ships no UI, [Cube Core architecture](https://docs.cube.dev/cube-core/architecture) and [data access policies](https://docs.cube.dev/docs/data-modeling/data-access-policies).
- dbt Labs: [open-sourcing MetricFlow](https://www.getdbt.com/blog/dbt-labs-affirms-commitment-to-open-semantic-interchange-by-open-sourcing-metricflow), 14 October 2025, and the [MetricFlow repository](https://github.com/dbt-labs/metricflow), whose README gives the licence by version.
- Malloy: [LICENSE](https://github.com/malloydata/malloy/blob/main/LICENSE) and [Publisher](https://github.com/malloydata/publisher).
- Wren AI: [LICENSE](https://github.com/Canner/WrenAI/blob/main/LICENSE). Boring Semantic Layer: [repository](https://github.com/boringdata/boring-semantic-layer).

## Authorization: Cerbos

Cerbos is the best fit for access rules an agent maintains: the rules are YAML files with tests beside them, and Cerbos keeps no state.

| Tool | Licence | What an agent edits | Where it wins | How it runs |
| --- | --- | --- | --- | --- |
| **Cerbos PDP** | Apache-2.0 | YAML policies and tests | Policies shaped like the question | Stateless server |
| OPA | Apache-2.0 | Rego policies and tests | Most general, widest ecosystem | Stateless server or library |
| OpenFGA | Apache-2.0 | A model; tuples in its store | Relationships at scale | Server with a database |
| SpiceDB | Apache-2.0 | A schema; relationships in its store | Zanzibar-style consistency | Server with a datastore |
| Casbin | Apache-2.0 | A model and policy rows | No server at all | Library in your app |
| Oso | Apache-2.0, archived | Polar policies | Not a candidate today | Unmaintained; Oso Cloud is hosted |

**Why Cerbos.** We use the Cerbos PDP, which is Apache-2.0; Cerbos Hub is the company's paid product, and we do not use it.

Our question is narrow: may this person or service account describe or query this dataset, view this report, or unmask this column? A Cerbos resource policy is that question written down in YAML, and its tests sit beside it in the project. `mb check` compiles the policies and runs those tests whenever access rules change, in strict evaluation, so a rule with an error refuses instead of allowing. Cerbos keeps no state. People's role assignments live in Postgres, changed in the same transaction as their audit record, and Cerbos decides from the request alone.

OPA could do this job. It is a CNCF graduated project, mature, stateless and testable, with partial evaluation for data filters. In August 2025 its creators joined Apple, and its governance and licence did not change. Rego is a full policy language, though, and a YAML rule is easier for an agent to write and a person to review.

OpenFGA, a CNCF incubating project since 28 October 2025, and AuthZed's SpiceDB are built for relationships at a scale we do not have, after Google's Zanzibar, and they would keep relationships in a store of their own, beside the Postgres that holds assignments and audit. OpenFGA's memory store loses its data on restart, so in production it needs Postgres, MySQL or SQLite.

Casbin, in the Apache Incubator since 7 February 2026, runs inside the application, which is simpler, but we want one decision point with a policy format of its own and its tests in the project.

Oso's open library is archived and no longer maintained; Oso Cloud is a hosted service.

Sources, read 3 December 2026:
- Cerbos: [LICENSE](https://github.com/cerbos/cerbos/blob/main/LICENSE), [Validating and testing policies](https://docs.cerbos.dev/cerbos/latest/policies/compile), and the [API](https://docs.cerbos.dev/cerbos/latest/api/index.html) for query plans.
- Open Policy Agent: [LICENSE](https://github.com/open-policy-agent/opa/blob/main/LICENSE) and the [maintainers' note](https://openpolicyagent.org/blog/note-from-teemu-tim-and-torin-to-the-open-policy-agent-community-2dbbfe494371) of 20 August 2025: its creators joined Apple, and its governance, licence and CNCF graduated status did not change.
- OpenFGA: [LICENSE](https://github.com/openfga/openfga/blob/main/LICENSE), [configuring its datastore](https://openfga.dev/docs/getting-started/setup-openfga/configure-openfga) and its [CNCF project page](https://www.cncf.io/projects/openfga/).
- SpiceDB: [LICENSE](https://github.com/authzed/spicedb/blob/main/LICENSE).
- Casbin: [repository](https://github.com/apache/casbin) and the [Apache Incubator status page](https://incubator.apache.org/clutch/casbin.html).
- Oso: [the archived repository](https://github.com/osohq/oso).
- Metrics Book: [access decision](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/access.md) on strict evaluation and the check.
