---
title: Integrations
description: Metrics Book is built from open-source tools, each picked for one job. Here is what loads, models, stores and serves your data, and what reaches it.
---

Every integration, with its own page, is on [metricsbook.io/integrations](https://metricsbook.io/integrations/).

## Load from any source dlt supports

dlt loads your data, so its sources are yours: shops, ads, CRMs, databases and any REST API. A source is a pipeline package in your project.

- [Integrations on metricsbook.io](https://metricsbook.io/integrations/)

## Model with dbt

dbt turns raw rows into tested tables. Nothing publishes when a load or an error-level test fails.

- [Project conventions](/docs/guides/conventions/)

## Store in DuckDB or Postgres

DuckDB is the default, on your server, and Postgres is supported. BigQuery and Snowflake are early access: built, and not yet run against a real account.

- [Early access warehouses](/docs/deploy/warehouses/)
- [Warehouse settings](/docs/reference/warehouse-settings/)

## Define metrics in anfra

anfra holds the governed metrics, and the API is the only way to it. Every request is decided by Cerbos first.

- [Metrics](/docs/concepts/metrics/)
- [Built on open source](/docs/project/built-on-open-source/)

## Ask from Claude Code, Codex or Cursor

The MCP connector works with any client that speaks MCP over Streamable HTTP with OAuth.

- [Connect through MCP](/docs/guides/connecting-mcp/)

## Send marts to other tools

A sync sends a published mart to one tool's API. The core ships no adapter yet.

- [Syncs](/docs/features/syncs/)
