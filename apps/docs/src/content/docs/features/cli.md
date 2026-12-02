---
title: CLI
description: mb asks the same governed metrics as the connector, from a terminal or a script. One JSON document per command, no prompts, exit 0, 1 or 2.
---

## Ask from a terminal

`mb query` goes through the same API, access check and audit log as the MCP connector and the app, so the same question gets the same number. Every command takes `--json`. Only `mb secrets set` with a terminal attached ever prompts.

## Build and check a project

- `mb init` starts a project, and `mb check` tests every change before it merges.
- A refusal carries a stable `code`, the `field`, the measured value, the rule and a `suggestion` that would pass.
- A script signs in as a service account from `access/service_accounts.yml`. The CLI trades its key for a 10-minute token.

## Learn more

- [The CLI on metricsbook.io](https://metricsbook.io/ask/cli/)
- [Commands](/docs/reference/cli/commands/)
- [Output](/docs/reference/cli/output/)
- [Refusal codes](/docs/reference/cli/refusal-codes/)
