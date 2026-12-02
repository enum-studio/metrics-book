---
title: Quickstart
description: Make a project, install the e-commerce template and run the whole stack on your machine.
---

:::caution[Not released yet]
These are the commands as they will work at 0.1. The `metrics-book` package is not on PyPI yet, and the images `mb dev up` runs are not published.
:::

You need [uv](https://docs.astral.sh/uv/) and Docker Engine 28 or newer.

## 1. Install the CLI

```sh
uv tool install metrics-book
```

This installs `mb`. Every command takes `--json`, and `mb --help --json` lists every command, flag and refusal code.

## 2. Make a project

```sh
mb init acme_metrics
cd acme_metrics
```

`mb init` makes a new project repository: its folders, `stack.yml`, `compose.yml` and `AGENTS.md`. `stack.yml` pins the project to this version of the core, with the `duckdb` warehouse and the `sops` secrets provider. The folder becomes a Git repository with the project as its first commit.

For the early access Snowflake setup, do not create `MARTS` by hand; the runner creates it.

Add `--dry-run --json` to see every file it would write, as a diff, before it writes anything.

## 3. Start from the e-commerce template

```sh
mb templates install ecommerce
```

This copies the e-commerce template into the project: a sample data source in `pipelines/`, the dbt models, the metrics and the Pages. The data is sample data, labelled as such everywhere it is copied. `templates.lock.yml` records the hash of every file, and `mb templates remove ecommerce` takes it all out again. `mb page list --json` lists the installed Pages and their resolved export formats.

## 4. Run the stack

```sh
mb dev up
```

This starts the whole stack in Docker on your machine, with sample data and a development sign-in. It prints two URLs: the preview of the web app and the MCP connector. Put the connector's port in `.mcp.json` for Claude Code, `.codex/config.toml` for Codex or `.cursor/mcp.json` for Cursor, and your agent can query the metrics.

On the first start, `mb dev up` requests one `chain` run to load the sample data.
It returns while the data loads. Watch progress with `mb dev logs jobs`.
Starting again keeps the data and retries a failed or killed first chain unless a run has passed, is still alive or a request is untaken.
When `report_preview` and a dev admin are declared, the dev stack saves a throwaway preview key privately under `.metrics_book/state/dev/` and gives it only to jobs.
If bootstrap refuses, the stack starts with previews off and prints the reason and recovery suggestion.
The chain renders page and report thumbnails with that key.
An `admin` who holds no audience role can open the report and sees its name on the tile without a picture; an admin changes audience roles through People or `mb access`.
Development startup runs `mb access bootstrap --if-needed` locally under both dev sign-in locks. The development sign-in proves ownership of that pending admin claim.

Stop the stack with `mb dev down`. `mb dev reset` also throws the data away.

## Next steps

- [Core and projects](/docs/concepts/core-and-projects/) explains what lives in your project and what comes from the core.
- [Metrics](/docs/concepts/metrics/) shows how a metric is defined and described.
- [How to deploy](/docs/deploy/) says where to run it and which servers we recommend.
- [Commands](/docs/reference/cli/commands/) lists everything `mb` does today.
