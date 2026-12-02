---
title: Set up Metrics Book
description: For the person who installs Metrics Book and runs it. Make a project, run it on one server, connect your data and give your team access.
---

:::caution[Not released yet]
The first release, 0.1, is not out. The [changelog](/docs/changelog/) lists what is built today.
:::

## Start from a working project

`mb init` makes a project repository, and the e-commerce template fills it with sample data, models, metrics and pages. The [quickstart](/docs/quickstart/) runs the whole stack on your machine.

- [Quickstart](/docs/quickstart/)
- [Use a template](/docs/guides/templates/)

## Run it on one server

The whole stack runs on one Linux VM with Docker Engine 28 or newer. [What it costs](/docs/cost/) sizes the server from a measurement.

- [Start on one VM](/docs/guides/one-vm/)
- [How to deploy](/docs/deploy/)

## Connect your data

dlt loads your sources, dbt models them, and DuckDB or Postgres stores them. Your agent adds a source as a pipeline in the project.

- [Integrations by kind](/docs/integrations/)
- [Project conventions](/docs/guides/conventions/)

## Give your team access

People sign in as themselves. An admin assigns roles in People or with `mb access`, and policies in git decide what each role may read.

- [Access policies](/docs/guides/access-policies/)
- [Service accounts](/docs/guides/service-accounts/)

## Keep it running

- [Operating the stack](/docs/guides/operating/)
- [Upgrading versions](/docs/guides/upgrading/)
