---
title: Syncs
description: A sync sends rows from a published mart to one tool's API, reviewed in git and capped per run. The core ships no adapter yet, so a sync can preview its counts but not deliver.
---

## Declare a sync in git

A sync is declared in `syncs.yml` and changes through review, like any definition. A dry run counts what it would send and sends nothing. Tagged columns go out masked unless the sync names the tag to unmask and an access policy allows it.

## Know what ships today

- The core ships no adapter, so `mb check` refuses an enabled sync with `sync.adapter_unregistered`. Declaring one and previewing its counts work today.
- Syncs run on DuckDB and Postgres.
- A person with permission to operate the stack runs a sync. A failed delivery resumes with `--resume`, and a recipient must accept the same upsert twice.

## Learn more

- [Syncs on metricsbook.io](https://metricsbook.io/ask/syncs/)
- [Sync published marts](/docs/reference/cli/sync/)
