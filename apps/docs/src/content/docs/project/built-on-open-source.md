---
title: Built on open source
description: The open-source projects Metrics Book runs on, what each does here, why we chose it, and its licence.
---

Metrics Book is built on other people's open-source work, and we want everyone to know whose. Each project below does one job in the stack. Here is what it does, why we chose it, and its licence, read from its own repository on 27 October 2026. If Metrics Book is useful to you, support these projects too.

[Why these tools](/docs/project/why-these-tools/) compares each part of the data stack with its main open-source alternatives, and says why we chose ours.

## The data stack

### dlt, by dltHub

**What it does:** loads your sources into the warehouse, in Python.

**Why:** it is code first, so an agent can write and change a pipeline like any other code. Its connectors are maintained, and you can write your own source when there is none. A project's agent starts from dlt's [verified sources](https://dlthub.com/docs/dlt-ecosystem/verified-sources/) ([code](https://github.com/dlt-hub/verified-sources), Apache-2.0), such as Shopify. Metrics Book ships no connector of its own.

[dlthub.com](https://dlthub.com/docs) · [Apache-2.0](https://github.com/dlt-hub/dlt/blob/devel/LICENSE.txt)

### DuckDB, by the DuckDB Foundation and DuckDB Labs

**What it does:** stores and queries the data on the server's own disk and memory. It is the default warehouse.

**Why:** it gives one VM the analytical speed of a warehouse, with no service margin and no bill per query. Postgres is tested as the second warehouse from day one, so moving off DuckDB is a setting, not a rewrite.

[duckdb.org](https://duckdb.org) · [MIT](https://github.com/duckdb/duckdb/blob/main/LICENSE)

### dbt Core, by dbt Labs

**What it does:** turns raw data into the models the metrics read.

**Why:** it is the most used tool for the job, and agents write it well. We use dbt Core 1.x; the 2.x engine is not used, because its DuckDB support is incomplete and its default binary is not open source.

[getdbt.com](https://www.getdbt.com) · [Apache-2.0](https://github.com/dbt-labs/dbt/blob/1.latest/LICENSE)

### anfra, by Holistics

**What it does:** holds the datasets and metrics as code, compiles them to SQL, and runs the reports.

**Why:** it is a code-first semantic layer with Data Apps on top, so every chart and every agent uses the same definition of a metric. It also serves MCP, so agents can read the models.

For the language references, see [Holistics' AMQL docs](https://amql.org/docs).

[anfra.ai](https://anfra.ai) · [Apache-2.0](https://github.com/holistics/anfra/blob/main/LICENSE)

anfra's compiler and query runner ship as binaries built from Holistics' private repositories, as anfra's own `DEVELOPMENT.md` says. Metrics Book reaches anfra through one module, so a replacement would change one place.

### sqlglot, by Toby Mao and contributors

**What it does:** reads the SQL behind each dbt model.

**Why:** it parses SQL in every dialect we support, so lineage reaches from a metric back to the source columns.

[sqlglot.com](https://sqlglot.com) · [MIT](https://github.com/tobymao/sqlglot/blob/main/LICENSE)

## The API, sign-in and access

### PostgreSQL and pgvector

**What they do:** Postgres is the app database: people, access, the catalog and the audit log. pgvector adds search by meaning across metrics, terms and reports.

**Why:** one database holds it all, and search runs as one query, by meaning and by words, with the access filter in the same query.

[postgresql.org](https://www.postgresql.org) · [PostgreSQL licence](https://github.com/postgres/postgres/blob/master/COPYRIGHT) · [pgvector](https://github.com/pgvector/pgvector) under the [same licence](https://github.com/pgvector/pgvector/blob/master/LICENSE)

### Hono

**What it does:** the web framework the API and the MCP connector run on.

**Why:** it is small, built on web standards, and easy to test. Better Auth mounts on it without an adapter, and Holistics' reference host for anfra uses it too.

[hono.dev](https://hono.dev) · [MIT](https://github.com/honojs/hono/blob/main/LICENSE)

### Better Auth

**What it does:** sign-in, sessions, API keys, and the OAuth server agents sign in through.

**Why:** it was the only candidate that covers Claude's connector sign-in and service accounts inside the API, with no extra container.

[better-auth.com](https://better-auth.com) · [MIT](https://github.com/better-auth/better-auth/blob/main/LICENSE.md)

### Cerbos

**What it does:** decides every data request: which datasets each person may read, and so which metrics they see.

**Why:** its policies are YAML files in git that an agent can maintain, with tests of their own, and it keeps no state.

[cerbos.dev](https://www.cerbos.dev) · [Apache-2.0](https://github.com/cerbos/cerbos/blob/main/LICENSE)

## The web app

### React Flow, by xyflow

**What it does:** draws the interactive lineage graph and its compact embed.

**Why:** its node cards, path selection and zoom controls make the catalog's dependencies explorable.

[reactflow.dev](https://reactflow.dev) · [MIT](https://github.com/xyflow/xyflow/blob/main/LICENSE)

### MapLibre, OpenStreetMap and Protomaps

**What they do:** MapLibre GL JS draws the street map of a page's `map` block. The streets, coastlines and names are OpenStreetMap's, read from the world file Protomaps builds every day.

**Why:** a deployment keeps the tiles of its own places and serves them itself, so a map needs no account, no key and no call to another site.

[maplibre.org](https://maplibre.org) · [BSD-3-Clause](https://github.com/maplibre/maplibre-gl-js/blob/main/LICENSE.txt) · [OpenStreetMap](https://www.openstreetmap.org/copyright) data under the Open Database License · [Protomaps](https://protomaps.com)

### dagre, by Chris Pettitt and contributors

**What it does:** places lineage nodes from left to right before React Flow draws them.

**Why:** it lays out directed dependencies in the browser without another service.

[dagre](https://github.com/dagrejs/dagre) · [MIT](https://github.com/dagrejs/dagre/blob/master/LICENSE)

## This site

### Astro and Starlight, by the Astro contributors

**What they do:** Astro builds metricsbook.io, and Starlight is these docs.

**Why:** Astro is built for content sites, and Starlight is the best tool we found for docs.

[astro.build](https://astro.build) · [MIT](https://github.com/withastro/astro/blob/main/LICENSE) · [starlight.astro.build](https://starlight.astro.build) · [MIT](https://github.com/withastro/starlight/blob/main/LICENSE)
