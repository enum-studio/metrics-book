---
title: Early access warehouses
description: What exists for BigQuery and Snowflake, how it is configured, and what remains unproven.
---

BigQuery and Snowflake are in early access, not yet supported. The modules exist, and no run has passed against a real account.

Early access means we set up the first projects on each warehouse with you and check every number together.
To start one, [open an issue](https://github.com/enum-studio/metrics-book/issues/new/choose) with the warehouse and what you want to run on it.
Each stays in early access until a real-account end-to-end run has passed and is recorded.
See [the changelog](/docs/changelog/) for what exists today.
Offline compilation and stand-ins do not prove a login, correct answers or grants.

## Settings and secrets

Choose `warehouse.type: bigquery` or `warehouse.type: snowflake` in `stack.yml`.
Put the following public settings under `warehouse.settings`.

| Warehouse | Required settings | Optional settings |
|---|---|---|
| BigQuery | `project`, `location`, `reader_service_account`, `max_bytes_billed_per_query`, `max_chain_runs_per_day` | `job_timeout_seconds` (600 by default), `threads`, `extra_outbound_hosts` |
| Snowflake | `account`, `database`, `warehouse`, `owner_user`, `owner_role`, `reader_user`, `reader_role`, `statement_timeout_seconds`, `max_chain_runs_per_day` | `threads`, `extra_outbound_hosts` |

[Warehouse settings](/docs/reference/warehouse-settings/) explains limits and publication history.
Snowflake requires a dedicated compute warehouse with a positive warehouse statement timeout within `statement_timeout_seconds`, and a resource monitor.
The runner refuses missing guards or reader grants on build schemas.

The core secrets manifest reserves these names. Do not repeat them in the project's `secrets.yml`.
A person supplies values through the secrets provider. Never put a value in settings or git.

| Warehouse | Jobs owner credential | Jobs and anfra reader credential |
|---|---|---|
| BigQuery | `WAREHOUSE_BIGQUERY_CREDENTIALS_JSON` | `WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON` |
| Snowflake | `WAREHOUSE_SNOWFLAKE_PRIVATE_KEY` | `WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY` |

BigQuery uses two distinct service accounts. The reader email must match `reader_service_account`.
Snowflake uses separate users, roles and keys. Keys are unencrypted PKCS#8 PEM because anfra has no passphrase setting.
The reader may read served marts only. Jobs uses the owner for loading, transformation and publication.

Secrets reach dlt and dbt through the environment. Generated profiles contain environment references.
anfra's entrypoint renders its reader credential into a mode 0600 file on its private `/run/anfra_credentials` tmpfs.
It removes reader variables before starting anfra and its sidecars.
The shared config volume holds a template and credential names, never values.
Reading that tmpfs file reads the credential. Host swap can persist tmpfs pages.
Connection changes require anfra to restart.
Sops decrypts anfra's own secrets inside its container.
Cloud starts with `env` or `infisical` are refused today: the production launcher that injects anfra's reader value is not implemented.

## Images and outbound queries

The runner's optional extras are `bigquery` and `snowflake`.
`mb build` selects the extra from `warehouse.type` and builds the project's jobs image on that core image.
The default jobs image carries neither extra.
Release images are `ghcr.io/enum-studio/metrics-book-jobs:<core>`, `ghcr.io/enum-studio/metrics-book-jobs-bigquery:<core>` and `ghcr.io/enum-studio/metrics-book-jobs-snowflake:<core>`.
The measured `linux/arm64` image sizes on 3 November 2026 were:

| Jobs image | Bytes |
|---|---:|
| Plain | 1,057,000,935 |
| BigQuery extra | 1,756,691,065 |
| Snowflake extra | 1,135,587,168 |

For deployment, use the image values and `COMPOSE_FILE=compose.yml:compose.warehouse_gateway.yml` printed by `mb build`.
`mb dev` adds the overlay automatically.
The implemented overlay replaces the proposed `warehouse_gateway` profile and `MB_WAREHOUSE_PROXY` setting; neither is used.
It sets canal-query's proxy to `http://warehouse_relay_internal:3128`.
The fixed relay reaches the allowlist gateway on a second internal network.
Only the gateway joins `egress`; anfra has no direct route out.
Only CONNECT to listed public hosts on port 443 passes. Review any `extra_outbound_hosts` before adding it.
Complete queries, storage gRPC, stage downloads and the full host list remain unproven.

## Spend and publication limits

Each query bills. These guards reduce exposure; they are not an account spending limit.
BigQuery applies `max_bytes_billed_per_query` to wrapper and dbt queries, and `job_timeout_seconds` to requested deadlines.
dlt queries are outside the byte cap. Actual server enforcement remains unproven.
Snowflake applies `statement_timeout_seconds` and checks its compute and resource-monitor guards.
`max_chain_runs_per_day` bounds scheduled billable jobs on the busiest UTC day.
Runs a person starts with `mb ops refresh` get what that day leaves free, and at most `manual_runs_per_day`. With a limit of 4 and 3 scheduled runs, one is allowed.
`mbr run` on the host is never refused by this limit. A chain started there by hand uses up the day's manual runs. Bench is refused with `benchmark_warehouse_bills`.

Use a dedicated BigQuery project or Snowflake database.
Publish owns `marts`, `serving` and `marts__*`, and refuses a foreign `marts`.
Do not create `marts` by hand. Each run builds in its own dataset or schema before publishing.
Rollback chooses the newest retained non-empty run other than the served run, using recorded publication evidence.
Snowflake stages views and swaps the served schema; real SWAP atomicity and grants remain unproven.
BigQuery replaces views separately. A query during publish or rollback can see two runs.
After a failed switch, mixed views can remain until another publish or rollback.
Retention keeps the last three runs plus the newest non-empty run, the served run and the run just published. On DuckDB the run that serves a saved target takes the place of the run it was built on, so a rollback goes to the chain before, however many targets were saved.
Postgres holds the publication history; restore it before the next switch after recovery.

Prune sees dependents only in the configured project or database. Dependents elsewhere are invisible.
Drops are not transactional. A failure can leave some objects removed and others waiting.
No backup covers cloud warehouse data. Reload only recovers rows the source still holds.
