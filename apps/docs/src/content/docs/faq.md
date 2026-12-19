---
title: FAQs
description: Short answers to what people ask most about Metrics Book, each linked to the page with the detail.
---

## Install and run it

### Can I install it today?

Yes. Install the CLI with `uv tool install metrics-book` and follow the [quickstart](/docs/quickstart/). The [live demo](https://demo.metricsbook.io/) runs the sample project on sample data, open to anyone.

### What do I need to run it?

A Linux VM with Docker Engine 28 or newer, and Caddy or another proxy for TLS. [What it costs](/docs/cost/) sizes the server from a measurement.

### Do you host it for me?

No. It is open-source software you run on your own server. Enum Studio can set it up on your data, as an engagement: see [pricing](https://metricsbook.io/pricing/).

### Which warehouses does it run on?

DuckDB by default, on your server, and Postgres. BigQuery and Snowflake are early access: built, and not yet run against a real account. [Early access warehouses](/docs/deploy/warehouses/) has the detail.

### Does it run anywhere else?

The docs cover a plain VM first, and also Dokploy or Coolify, Kubernetes and Railway. Start with [the VM guide](/docs/deploy/vm/).

### Do I fork Metrics Book?

No. Your project is its own repository, and the core is a version that `stack.yml` pins. You never merge the core's code into yours.

### How do I move to a new version?

`mb upgrade VERSION` refreshes the managed files and runs `mb check --all`. It never commits, and `--dry-run` shows the diff and the changelog first. See [Upgrading versions](/docs/guides/upgrading/).

## Work with an agent

### Do I need an agent?

No. Every part is a plain file and every command runs in a terminal, with `--json` for scripts. An agent is the fast way to write them.

### Which agents does it set up?

Claude Code, Codex and Cursor each get their settings, and `.mcp.json` points them at the MCP connector. Any agent that reads `AGENTS.md` follows the same rules.

### Does my agent see everything?

No. Each tool runs with the signed-in person's current roles, and Cerbos decides every request before the engine runs. A hidden dataset and a missing one give the same answer.

### Can my agent change a metric?

Not through the connector. No tool writes or deletes a metric, term, report, policy or pipeline. To change one, your agent edits the project's files and you review the pull request.

### Can it run raw SQL?

No. A query is AQL against a named dataset, and raw SQL is refused. That keeps every answer on the governed definitions.

### What happens when a test fails?

If it is an error-level test, nothing publishes: the run stops before publish, and the team keeps reading the last good tables. A warn-level test is shown and does not stop it.

## Control access

### Who can change who sees what?

Admins, in Access or with `mb access`, signed in as themselves. From the CLI a change needs its own `access:write` grant, for at most one hour with no refresh. A read login, a service account, an API key or an MCP token cannot change access. See [Access policies](/docs/guides/access-policies/).

### Do I redeploy when someone joins?

No. People's roles are kept in the app database and looked up on every request, so a new assignment counts on their next request. Policies change in git and ship with the next deploy.

### Can an admin check what someone else sees?

Yes, with **Impersonate** beside their name in Access. It works only in the browser, is read only, never targets another admin and ends after 15 minutes. Both people are on record. See [Impersonate a person](/docs/guides/access-policies/#impersonate-a-person).

### Who can read the audit log?

A person with the admin role, through the admin screen, `mb ops audit` or `GET /api/v1/admin/audit`. Reading it is a permission of its own, `read_audit`, decided by Cerbos like any other. See [Audit log](/docs/features/audit-log/).

### Is anything masked in the browser?

No. Every mask is computed by the API before a result is kept, sent or stored. The real value never reaches a reader who may not see it. See [Masking](/docs/features/masking/).

## Plan and explain the numbers

### Who can set a target?

The target owners its team tag or its folder names, and admins. See [Budgets](/docs/features/budgets/).

### Does a note change the number?

No. A note sits beside the number and explains it. The metric's definition changes only in git. See [Notes](/docs/features/notes/).

### Can tables sync back to another tool?

Once a pinned adapter for that tool is added. A sync is declared in `syncs.yml`; core ships no adapter yet. See [Syncs](/docs/features/syncs/).
