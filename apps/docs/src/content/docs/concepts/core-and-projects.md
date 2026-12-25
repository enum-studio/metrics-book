---
title: Core and projects
description: Why Metrics Book and your setup live in two repositories, and how a project upgrades without merging code.
---

The core is the software. A project is your organisation's setup on top of it. They are two repositories that never share a git history. You do not fork the core, and the core never holds your work.

## Two kinds of repository

|             | The core                                                                                                                             | A project (one per organisation)                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Holds       | the api, the web app, the docs, the runner, the CLI, templates, our own skills, the stack definition                                 | `pipelines/`, `transform/`, `semantic/`, `terms/`, `access/`, `perf/`, `secrets.yml`, `stack.yml`, its own `AGENTS.md` additions |
| Changed by  | pull requests to the core                                                                                                            | your own pull requests                                                                                                           |
| Released as | versioned images (`ghcr.io/enum-studio/metrics-book-{api,jobs}:<version>`), the `metrics-book` package, the docs at a versioned path | your own deployment                                                                                                              |
| Licence     | Apache-2.0                                                                                                                           | yours                                                                                                                            |

Versioned docs live at `https://metricsbook.io/docs/<version>/`; `/docs/` follows main.
The release workflow builds these artifacts and publishes them on a version tag. See [Upgrading versions](/docs/guides/upgrading/) for the artifacts.

## Making a project

You make a project with the CLI:

```bash
mb init <name>
```

`mb init` creates a repository with the project layout, a `stack.yml`, a generated `compose.yml`, an `AGENTS.md` for your agent, and a `.metrics_book/` folder the CLI manages. Then `mb templates install ecommerce` starts you from the e-commerce template.

`stack.yml` pins the core version, for example `core: 0.1.0`. `mb build` builds the project's images with your files, tagged with your commit. Before images are published, use `--core /absolute/path/to/metrics-book` to build from a core checkout. Commit first: `mb build` refuses a project file that would go into an image and is not as the commit has it. `mb dev up` runs your files as they are, for trying a change locally.

Set `source_repository: owner/repository` in `stack.yml` to let signed-in readers
open a project-owned dbt model's source on GitHub. The link uses the deployed
commit and appears only when the reader can describe every dataset attached
to the model. GitHub checks the reader's repository access. Commit and push
your model changes before building so the linked source is available.

Set `publish_model_sql: true` in `stack.yml` to show model source in the model's
SQL tab. Readers need describe permission for every contributing dataset,
and source is withheld if any contributor has row rules. For private projects,
the catalog must also verify the model and its dependencies against declared
dbt sources and references. Review the source in git before opting in.

To publish compiled SQL too, set `publish_compiled_model_sql: true` and add
`config.meta.publish_compiled_sql: true` to each reviewed dbt model. The catalog
publishes compiled text only when it can verify that compilation substituted
literal `ref()` and `source()` calls and the query reads only those declared
relations. Models whose compilation depends on other Jinja, macros or
environment expansion can still be opened through the repository link.

A project deploys like any compose application: a VM with Docker, Dokploy or Coolify.

## Where you add your own

| To add                            | Where                      | How it reaches the stack                                   |
| --------------------------------- | -------------------------- | ---------------------------------------------------------- |
| a source                          | `pipelines/` (Python, dlt) | the jobs image, scheduled in `stack.yml`                   |
| models                            | `transform/` (dbt)         | the jobs image                                             |
| metrics, dimensions, datasets     | `semantic/` ([AML](https://amql.org/docs/reference/aml)) | anfra                                                      |
| reports and custom visualisations | `semantic/apps/`           | the report host and definition routes |
| Pages and their custom blocks     | `pages/`, `blocks/`, `shell.yml` | the Pages host and page catalog |
| actions and record types          | `actions/`, `records/`     | the authorized action and records services |
| terms                             | `terms/`                   | the catalog                                                |
| access policies and service accounts | `access/` | Cerbos and service-account authentication |
| your own jobs                     | `jobs/`                    | the runner, scheduled in `stack.yml`                       |
| an app outside the stack          | anywhere                   | `/api/v1` with a service account                           |

Changing the core itself means a pull request to the core. An organisation's definitions stay in its project.

## What a Page writes

A partner note is stored in Metrics Book's operational PostgreSQL database with the partner's warehouse key. A metric annotation is stored with its metric and date so it can appear on the trend. Both work with either supported warehouse.

For a larger edit, use the tool that owns the business data. For example, a Page can show an **Add note** action beside a **Create CRM task** action. Metrics Book stores the note. The second action calls the organisation's tool, which writes the task to its CRM.

## The project format is a public interface

Everything the core reads from a project is the project format: the folder layout, `stack.yml`, `secrets.yml`, `service_accounts.yml`, term frontmatter and the shape of a metric description. It has a version (`format: 5` in `stack.yml`) and a JSON Schema per file. `mb check` validates every file against its schema.

Core versions follow semver. A change that an existing project would fail is a major version, or below 1.0 a minor one, such as 0.1 to 0.2.

## Upgrading without merging code

`mb upgrade <version>` refreshes managed files, applies shipped format migrations and runs `mb check --all`. Install mb at the target version and start with a clean project git tree. Preview with `--dry-run --json`, read `details.changelog`, `details.migrations` and `details.kept`, then apply and fix any failed checks before the pull request.
The managed lock lets upgrade preserve edited agent configs; projects made before that lock keep their configs too. See [Upgrading versions](/docs/guides/upgrading/) for failure recovery and release artifacts.

The project keeps what you own apart from what the CLI manages:

- `AGENTS.md` has one block between `<!-- metrics-book:begin -->` and `<!-- metrics-book:end -->`. The CLI rewrites that block. The rest is yours.
- Files under `.metrics_book/` are never edited by hand.
- Standards are on by default. You may turn off a named check in `stack.yml`, for example `checks: { off: [semantic_rules] }`.

See the [CLI commands](/docs/reference/cli/commands/) for the full list, and [Contributing](/docs/project/contributing/) if you want to change the core.
