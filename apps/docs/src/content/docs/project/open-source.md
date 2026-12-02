---
title: Open source
description: The licence, the one part that is not open, and who maintains Metrics Book.
---

Metrics Book is open source under the [Apache License 2.0](https://github.com/enum-studio/metrics-book/blob/main/LICENSE), copyright 2026 Enum Studio ApS. That covers everything in the repository: the API, the CLI, the job runner, the templates, the stack definition and these docs.

There is no paid tier and no hosted version. You run Metrics Book on your own server, and you own the data and the definitions in it.

## The one part that is not open

The semantic layer runs on anfra, from Holistics. anfra's compiler and query runner are closed binaries. The rest of anfra's tooling, and everything Metrics Book adds around it, is open.

The stack reaches anfra through one module, `SemanticEngine`, and only through an allowlist of operations. If anfra stops being the right choice, replacing it means changing that one module, not the whole stack.

## The open-source tools inside

| Tool | What it does here |
| --- | --- |
| [dlt](https://dlthub.com) | loads data from your sources |
| [dbt](https://www.getdbt.com) | transforms it into marts |
| [DuckDB](https://duckdb.org) | stores it, by default |
| [Postgres](https://www.postgresql.org) | holds sign-in, audit and the catalog, and can be the warehouse |
| [Cerbos](https://www.cerbos.dev) | decides who may see what |
| [Better Auth](https://www.better-auth.com) | signs people, agents and service accounts in |
| [Hono](https://hono.dev) | serves the API and the connector |

## Who maintains it

Metrics Book is built and maintained by [enumstudio](https://enumstudio.com). Enum Studio ApS is the company behind it and holds the copyright, as the [NOTICE](https://github.com/enum-studio/metrics-book/blob/main/NOTICE) file says. Martin Brummerstedt decides what goes into the core. Contributions are welcome: [Contributing](/docs/project/contributing/) says how.

Report a vulnerability privately, as the [security policy](https://github.com/enum-studio/metrics-book/blob/main/SECURITY.md) describes.
