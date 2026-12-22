---
title: Start on one VM
description: Make a project with sample data, then take it to a Linux VM.
---

Start with a project and the e-commerce template, then deploy its containers on one Linux VM. This guide builds the CLI and images from a checkout of the core version you intend to run; the [quickstart](/docs/quickstart/) uses the released CLI instead. The [VM deployment guide](/docs/deploy/vm/) owns the server setup.

You need Python 3.13, uv, Docker Engine 28 or newer with Compose, and a checkout of the core version you intend to run. Project checks also need Node 24 and pnpm 11.

## Install from source

```sh
uv tool install /absolute/path/to/metrics-book/apps/cli
```

This builds the CLI package locally with its template library. Keep that core checkout for building the images below. An editable install reads the templates from its own checkout instead.

## Make the project

With `mb` installed from a local build of this core version, including its bundled templates:

```sh
mb init acme_metrics --code-owner @your-org/data-team --json
cd acme_metrics
mb templates install ecommerce --json
```

Replace `@your-org/data-team` with the GitHub handle or team that reviews the project's sensitive paths; `mb build` refuses the default `@your-github-handle`.

`stack.yml` pins the core version and selects the warehouse. The default is DuckDB. The template brings sample data, models, metrics, terms and Pages. It needs no source-system account.

Read the new project's `AGENTS.md` with your agent. Keep your organisation's definitions in this project, separate from the core.

## Try it before deployment

```sh
mb dev up --core /absolute/path/to/metrics-book --json
```

This builds from the core checkout and starts an isolated development stack. The result includes the preview and connector URLs. Development sign-in is for this stack only. [Connect an MCP client](/docs/guides/connecting-mcp/) using the connector URL it returns.

```sh
mb dev down --json
```

Stopping keeps the database and data.

## Take it to the VM

Use the [VM guide](/docs/deploy/vm/) for Docker, TLS, the domain, credentials and backups. Expose only the API through the TLS proxy. Keep anfra, Cerbos and Postgres internal.

Before building a deployment, run `mb check --all --json` in the project and commit the reviewed definitions. `mb build --core /absolute/path/to/metrics-book --json` builds the project's four images from that checkout and returns the image settings Compose needs. It refuses project files that are not as that commit has them (`build.uncommitted_files`) and names them.

The release workflow builds signed images, SBOM attestations, a CLI wheel and versioned docs. See [Upgrading versions](/docs/guides/upgrading/) for the version pin and [CLI commands](/docs/reference/cli/commands/) for the current interface.
