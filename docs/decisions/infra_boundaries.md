# Keep infrastructure exceptions narrow

Decided 10 November 2026, for the single-VM stack.

Rule 10 permits two shared stores. Jobs writes encrypted archives to BACKUP_PATH; restore mounts it read-only. Both use uid 1001; project steps use uid 1000
and cannot read it. serve_init writes secret-free data_sources.yml into
anfra_config; anfra mounts it read-only and takes its password from its own
environment. The API mounts neither store. These exceptions stop being right
across hosts, with plaintext backups, step access to backups or secrets in
serving config. Use authenticated delivery APIs before crossing those limits.

Rule 10 permits a third shared store, the `restore_pgdata` volume. `restore_sandbox`
writes it as its Postgres data directory; `restore` mounts it at `/sandbox`
read-only (`stack/compose.yml`). `restore` measures the bytes and file count
the sandbox allocates on disk (`disk_breach` in
`stack/runner/src/metrics_book_runner/restore.py`) and refuses to restore
when the sandbox is over its cap, the disk is under its free-space floor or
the sandbox cannot be measured. SQL cannot supply this:
it does not see WAL, temporary files or files a stuck server leaves behind,
and it needs the very server being capped. The volume holds the sandbox's
own restored copy, never live data. `restore` cannot write it. Its group 999
lets it read the files, including the sandbox's `pg_authid` password hashes
for `postgres` and `restore_owner`; `restore` already holds both passwords,
so that adds no access. Measuring needs only to list directories and read
file metadata, and the walk never follows a link when it reads metadata.
`stack/runner/tests/jobs/restore_test_security_test.py`
pins both mounts: the sandbox writes, `restore` is `read_only: true`, and no
other service mounts it. This stops being right if the sandbox ever holds a
copy of live data other than a restored archive, if `restore` needs to write
the volume, or if the two containers run on different hosts.

Accept Gatus's unauthenticated read-only UI: no published port, only monitoring and monitoring_ingest, fixed health and job outcomes without rows or credentials.
jobs, which runs project steps, is a member of monitoring_ingest and can reach Gatus.
Endpoint writes require GATUS_TOKEN. Add authentication before publishing the
UI, admitting untrusted network members or reporting sensitive status details.

The anonymous check requires warehouse: {type: duckdb} for generated local samples.
Checking project format does not execute warehouse code outside warehouses/ or breach rule 11; private projects still test both types. This stops being
right when another warehouse proves equivalent sample isolation. Extend the
check and both end-to-end runs before accepting it.

Martin approved KILL for Postgres only on 18 November 2026. Its root init reaps
orphaned exec children and needs KILL to forward signals after the postmaster
changes uid. It can signal only processes in that container's PID namespace.
The other five capabilities support startup. Init stays uid 0 for the container's life.
Init, the health check and default docker exec processes hold all six capabilities.
The postgres user holds none.
Revisit this exception if Postgres no longer needs root init or PID isolation changes.

## Open deploy decision: api egress

Martin must choose the api's egress control; neither option is built here.
The current api can reach arbitrary internet hosts through non-internal
`edge` (`stack/compose.yml`, `services.api` and `networks.edge`).
Dokploy adds non-internal `dokploy-network` for Traefik, and the default route
may leave through it (`apps/docs/src/content/docs/deploy/dokploy-coolify.md`, step 5).
Default Dokploy services share that network, creating a possible control-plane
path from api. The host's peer membership and isolation have not been checked.
Any rule must cover every api non-internal network in the deployed Compose,
including Dokploy's Preview Compose; inspect its routes and peers first.

Both options use the Trust boundaries inventory in `docs/security/threat_model.md`;
B6 describes the transports. Allow destinations only for enabled features:

Allowed through a route out:

| Destination | Code that calls it |
|---|---|
| Google token `oauth2.googleapis.com/token` | `apps/api/src/auth/providers.ts`, `socialProvidersFor`, through the pinned Better Auth Google provider |
| Microsoft token `login.microsoftonline.com/<tenant>/oauth2/v2.0/token` | `apps/api/src/auth/providers.ts`, `socialProvidersFor`, through the pinned Better Auth Microsoft provider |
| Configured OIDC discovery and its reviewed redirect targets, `token_endpoint` and `jwks_uri`; hosts may differ; only destinations requiring a route out | `apps/api/src/auth/providers.ts`, `oidcProviderFor`; `apps/api/src/auth/oidc-discovery.ts`, `checkOidcDiscovery` |
| `api.github.com` for sync review | `apps/api/src/services/sync-review.ts`, `inspectSyncReview` |
| Configured Infisical domain, only with the Infisical provider | `stack/secrets/with_secrets.sh`, `infisical` branch's login and export |
| Configured upstream DNS resolver, including Docker's DNS forwarding path | `apps/api/src/http/guarded-fetch.ts`, `resolveAll` uses Node's `Resolver` |
| Operator-configured public monitoring origin, only if used and accepted by B6's host-name checks | `apps/api/src/config.ts`, `readVictoriaMetricsUrl`; `apps/api/src/ops/monitoring-client.ts`, `createMonitoringClient` |
| Selected embeddings host: `api.openai.com` or `generativelanguage.googleapis.com` | `apps/api/src/embedding/embedder.ts`, `createQueryEmbedder` |
| Selected Ask AI host, only where `ask_in_search` is on: `api.anthropic.com`, `api.openai.com` or `generativelanguage.googleapis.com` | `apps/api/src/ask/claude.ts`, `openai.ts` and `gemini.ts` |
| Replies on established connections from the trusted reverse proxy, including Traefik on a shared network | `stack/compose.yml`, `services.api.ports`; `apps/docs/src/content/docs/deploy/dokploy-coolify.md`, step 5 |

Google and Microsoft key endpoints are excluded because `socialProvidersFor`
sets `disableIdTokenSignIn: true`. With Better Auth 1.7.16, `getUserInfo`
only decodes their ID tokens; `verifyProviderIdToken` is not reached.
Do not allow `www.googleapis.com`: it also serves Cloud Storage uploads.

CIMD: the proposed allowlist breaks fetching caller-chosen public metadata
and key URLs. No arbitrary-host exception is proposed
(`apps/api/src/auth/oauth.ts`, `clientMetadataFetch`).

Internal only, never on the outbound allowlist:

| Destination | Internal path |
|---|---|
| Postgres and Cerbos | `app`; `apps/api/src/config.ts`, `readDatabaseUrl` and `readCerbosUrl` |
| anfra | `query`; `apps/api/src/semantic/engine.ts`, `createSemanticEngine` |
| Default VictoriaMetrics | `monitoring`; `stack/compose.yml`, `services.api.environment.VICTORIAMETRICS_URL` |
| Replies to the jobs-side report renderer | `report_preview`; `stack/runner/src/metrics_book_runner/jobs/report_previews.py`, `run` |

Option 1 is a host IP rule on all api non-internal networks, preserving the
trusted proxy's established replies, whether loopback or shared-network Traefik.
It narrows egress; it does not confine host names. OpenAI's Cloudflare addresses
and Google's shared front ends can serve other hosts, and the allowed resolver
permits DNS tunnelling. Cover IPv6 and keep the targeted network identity stable.

Option 2 removes the direct route: a proxy takes the publishing role on `edge`,
api retains internal networks only, and a host-name allowlisting gateway carries
outbound calls, following `stack/compose.warehouse_gateway.yml`'s gateway pattern.
Constrain DNS too. Dokploy's Traefik then targets the proxy on `dokploy-network`;
api must leave that shared network. Allowed hosts can still receive stolen data.
Under Option 2, Traefik must share no network with api, including `monitoring`;
scrape it through a network api does not join.
Revisit the allowlist whenever an api outbound feature or deployment network changes.

## Portable dbt macros dispatch per warehouse

Decided 5 December 2026. Rule 11 keeps warehouse knowledge inside
`stack/runner/warehouses/`. The core's portable dbt macros in
`apps/cli/src/metrics_book/assets/project/json_values.sql` are the one other
place that holds a SQL body per warehouse, chosen by dbt's `adapter.dispatch`
(`duckdb__`, `postgres__`, `bigquery__`, `snowflake__` and a `default__` that
refuses). It is accepted because dbt resolves the version from the adapter it
is running, so no code reads which warehouse is in use, and a project's models
call one portable name. JSON functions have no spelling every warehouse
shares, so one body per warehouse is the only form.

`stack/tests/warehouse_names_security_test.py` still enforces the rest. The
file is in `DISPATCH_MACRO_FILES`, not the allowlist: the type-comparison scan
reads all of it, so no `target.type` or `adapter.type()` switch passes, and the
name search reads it with only the dispatch macro definitions removed, so no
warehouse name passes outside a dispatch macro name.

This stops being right if a macro needs a branch inside one body that depends
on another warehouse, if dbt stops resolving dispatch by adapter, or if a
second file needs the same exemption without being a macro file of the core.
