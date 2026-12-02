---
title: Standards
description: The source rules for names, models, pipelines and code, and how a project gets them.
---

The standards live in the core repository's [docs/standards](https://github.com/enum-studio/metrics-book/tree/main/docs/standards). Read the source rule for the area you change; this page links to it rather than keeping a second copy.

| Work                                 | Standard                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Names, metrics, dimensions and terms | [Naming](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/naming.md)         |
| SQL and business amounts             | [SQL](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/sql.md)               |
| dbt layers and model design          | [Modeling](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/modeling.md)     |
| dlt sources and resources            | [Pipelines](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/pipelines.md)   |
| Python                               | [Python](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/python.md)         |
| TypeScript and React                 | [TypeScript](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/typescript.md) |

`mb init` copies the pinned core's standards and schemas into `.metrics_book/`. A project's area `AGENTS.md` points to the rules its agent needs. Use those local copies for the version your project runs; the links above follow core development.

In a project, plain `mb check` is the area run. [CLI commands](/docs/reference/cli/commands/) documents the modes and flags.

`mb fmt --check --json` checks formatting without changes. `mb check --all --json` runs the full checks, including schemas, naming, lint, types, tests and security scanners. A project may turn off a named check in `stack.yml`; the core turns none off. [Output](/docs/reference/cli/output/) explains refusals.
